namespace WeChatShare.Stub;

/// <summary>
/// 收件箱工作区的残留清理器。
///
/// 存在理由（2026-11-18，代码体检 D2/D3）：原实现只在**成功路径**删 `.wxnorm` 临时副本，
/// `InboxWriter` 的 Staging 目录也只在 try 块内的 catch 里删。于是这些情况会永久残留：
///   · CommitAsync 抛错（磁盘满、文件被占用、超长文件名）—— Staging 里留一份完整 ZIP
///   · 进程在 commit 之后被杀（微信关闭、任务管理器、断电）—— .wxnorm 留一份完整 ZIP
///   · Directory.Delete 自身失败 —— 静默吞掉，目录还在
/// 而这些路径不在插件侧 scanReady / pruneReady / pruneDone 的范围内（它们只看 Ready/Done），
/// 所以没人回收，磁盘占用随失败次数线性增长。
///
/// 策略：
///   1. 每次分享结束（成功或失败）都在 finally 里清理本次产生的临时件；
///   2. 每次启动先做一次「历史残留清扫」，把上次崩溃留下的东西收掉；
///   3. 清扫只删 .wxnorm 下的文件和 Staging 下的 *.staging 目录，**绝不碰 Ready/Done**
///      —— 那里面是还没投递/已归档的真实批次，归插件管。
/// </summary>
public static class InboxJanitor
{
    /// <summary>超过这个时长的残留才清扫（避免误删正在进行的另一次分享）。</summary>
    private static readonly TimeSpan StaleAfter = TimeSpan.FromHours(1);

    /// <summary>
    /// 清扫历史残留：.wxnorm 下的过期文件 + Staging 下的过期 *.staging 目录。
    /// 永不删除 Ready / Done。返回删除条数，仅用于日志。
    /// </summary>
    public static int SweepStale(InboxPaths paths)
    {
        var removed = 0;
        var cutoff = DateTime.UtcNow - StaleAfter;

        // 1) .wxnorm 临时副本（微信占位目录不可写时的回退产物）
        var normDir = Path.Combine(paths.InboxRoot, ".wxnorm");
        removed += SweepDir(normDir, cutoff, filesOnly: true);

        // 2) Staging 里的半成品（原子提交的中转站）
        removed += SweepDir(paths.StagingDir, cutoff, filesOnly: false, suffix: ".staging");

        if (removed > 0)
            InboxWriter.Log(paths, $"janitor: swept {removed} stale item(s) left by previous runs");
        return removed;
    }

    private static int SweepDir(string dir, DateTime cutoffUtc, bool filesOnly, string? suffix = null)
    {
        var removed = 0;
        try
        {
            if (!Directory.Exists(dir)) return 0;
            foreach (var entry in Directory.EnumerateFileSystemEntries(dir))
            {
                try
                {
                    var info = new FileInfo(entry);
                    var isDir = Directory.Exists(entry);
                    if (isDir && filesOnly) continue;                       // 只清文件的目录，跳过子目录
                    if (!isDir && !filesOnly) continue;                     // 只清目录的目录，跳过文件
                    if (suffix is not null && !(isDir && entry.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)))
                        continue;                                           // 只清指定后缀的目录
                    var mtime = isDir ? Directory.GetLastWriteTimeUtc(entry) : info.LastWriteTimeUtc;
                    if (mtime > cutoffUtc) continue;                        // 可能是正在进行的分享
                    if (isDir) Directory.Delete(entry, recursive: true);
                    else File.Delete(entry);
                    removed++;
                }
                catch
                {
                    // 单个条目删不掉不影响其它，也不能让清理拖垮分享流程
                }
            }
        }
        catch
        {
            // 目录不存在/不可读：忽略
        }
        return removed;
    }

    /// <summary>尽力删除一组具体文件（本次分享产生的临时件）。永不抛。</summary>
    public static void TryDelete(IEnumerable<string> files)
    {
        foreach (var f in files)
        {
            try { if (File.Exists(f)) File.Delete(f); } catch { /* best effort */ }
        }
    }
}
