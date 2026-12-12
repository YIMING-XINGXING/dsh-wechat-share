namespace WeChatShare.Stub;

public sealed class BatchCollisionException : Exception
{
    public Guid BatchId { get; }
    public BatchCollisionException(Guid batchId)
        : base($"Ready batch already exists: {batchId}") => BatchId = batchId;
}

public sealed record CommittedBatch(Guid BatchId, string BatchDirectory, InboxManifest Manifest);

/// <summary>
/// Atomic batch commit: stage under Staging\<guid>.staging, copy files,
/// write manifest.json last, then rename the whole directory to Ready\<guid>.
/// A batch is visible to consumers only once complete.
/// </summary>
public static class InboxWriter
{
    public static async Task<CommittedBatch> CommitAsync(
        InboxPaths paths,
        IReadOnlyList<(string SourcePath, string Name, string? ContentType)> sources,
        CancellationToken ct = default)
    {
        if (sources is null || sources.Count == 0)
            throw new ArgumentException("at least one source is required", nameof(sources));

        var batchId = Guid.NewGuid();
        Directory.CreateDirectory(paths.ReadyDir);
        Directory.CreateDirectory(paths.StagingDir);

        var staging = Path.Combine(paths.StagingDir, batchId + ".staging");
        var filesDir = Path.Combine(staging, "files");
        // 2026-11-18（体检 D3）：这两句原来在 try 之前。若 CreateDirectory(filesDir) 抛错
        // （Staging 下有同名占位、ACL 被改、磁盘满），异常直接逃出方法，下面的 catch
        // 根本进不去，已经建好的 <guid>.staging 空目录就永久残留（没人回收）。
        // 现在把它纳入 try，失败时由 catch 统一删掉。
        try
        {
            Directory.CreateDirectory(filesDir);
        }
        catch
        {
            try { if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true); } catch { }
            throw;
        }

        try
        {
            var usedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var items = new List<InboxManifest.Item>(sources.Count);

            foreach (var (sourcePath, name, contentType) in sources)
            {
                ct.ThrowIfCancellationRequested();
                var safeName = UniqueName(SanitizeFileName(name), usedNames);
                var dest = Path.Combine(filesDir, safeName);
                await using (var src = File.OpenRead(sourcePath))
                await using (var dst = File.Create(dest))
                {
                    await src.CopyToAsync(dst, 64 * 1024, ct);
                }
                items.Add(new InboxManifest.Item
                {
                    Name = safeName,
                    RelativePath = "files/" + safeName,
                    Size = new FileInfo(dest).Length,
                    ContentType = contentType,
                });
            }

            var manifest = new InboxManifest
            {
                SchemaVersion = 1,
                BatchId = batchId,
                CreatedAt = DateTimeOffset.UtcNow,
                Source = "wechat-share",
                Items = items,
            };
            File.WriteAllText(Path.Combine(staging, "manifest.json"), manifest.ToJson());

            var target = Path.Combine(paths.ReadyDir, batchId.ToString());
            if (Directory.Exists(target))
                throw new BatchCollisionException(batchId);
            Directory.Move(staging, target);

            Log(paths, $"committed batch {batchId} files={items.Count}");
            return new CommittedBatch(batchId, target, manifest);
        }
        catch
        {
            try { if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true); } catch { /* best effort */ }
            throw;
        }
    }

    /// <summary>Strip path separators and invalid filename characters; never yield "." / ".." / empty.</summary>
    internal static string SanitizeFileName(string name)
    {
        var cleaned = string.Concat((name ?? "").Select(c =>
            Path.GetInvalidFileNameChars().Contains(c) ? '_' : c));
        cleaned = cleaned.Trim().Trim('.');
        if (cleaned.Length == 0) cleaned = "file";

        // 2026-11-18（体检 D9）：Windows 保留设备名。Path.GetInvalidFileNameChars()
        // **不含** CON/PRN/AUX/NUL/COM1-9/LPT1-9，而 Win32 判定设备名时忽略扩展名，
        // 所以 "CON.zip" 也会被当成控制台设备：File.Create 抛 UnauthorizedAccessException，
        // 整个循环中断 → 同一批里的其它正常文件也全部收不到，用户只看到一句「分享处理失败」。
        // 处理：把主干命中设备名的，加下划线前缀（"CON.zip" → "_CON.zip"），保住扩展名与内容。
        var dot = cleaned.LastIndexOf('.');
        var stem = dot > 0 ? cleaned[..dot] : cleaned;
        if (IsReservedDeviceName(stem)) cleaned = "_" + cleaned;

        // 2026-11-18（体检 D8）：文件名长度上限。NTFS 单段名上限 255 字符，超长会让
        // File.Create 抛 PathTooLongException，同样是整批失败。这里截断主干、
        // 保留扩展名，让"一个坏名字毁掉整批"不会发生。
        const int MaxLen = 120;                 // 留足余量给 UniqueName 的 -N 后缀与目录前缀
        if (cleaned.Length > MaxLen)
        {
            var ext = Path.GetExtension(cleaned);
            if (ext.Length > 20) ext = "";      // 畸形超长"扩展名"直接丢弃
            var keep = Math.Max(1, MaxLen - ext.Length);
            var head = dot > 0 ? cleaned[..dot] : cleaned;
            cleaned = (head.Length > keep ? head[..keep] : head) + ext;
        }
        return cleaned;
    }

    /// <summary>Win32 保留设备名判定（不区分大小写，忽略扩展名）。</summary>
    private static bool IsReservedDeviceName(string stem)
    {
        if (string.IsNullOrEmpty(stem)) return false;
        switch (stem.ToUpperInvariant())
        {
            case "CON":
            case "PRN":
            case "AUX":
            case "NUL":
                return true;
        }
        // COM1-COM9 / LPT1-LPT9（COM0、LPT0 等不是保留名）
        if (stem.Length == 4)
        {
            var upper = stem.ToUpperInvariant();
            if (upper.StartsWith("COM", StringComparison.Ordinal) || upper.StartsWith("LPT", StringComparison.Ordinal))
            {
                var d = upper[3];
                return d >= '1' && d <= '9';
            }
        }
        return false;
    }

    internal static string UniqueName(string name, HashSet<string> used)
    {
        if (used.Add(name)) return name;
        var dot = name.LastIndexOf('.');
        var stem = dot > 0 ? name[..dot] : name;
        var ext = dot > 0 ? name[dot..] : "";
        for (var i = 1; ; i++)
        {
            var candidate = $"{stem}-{i}{ext}";
            if (used.Add(candidate)) return candidate;
        }
    }

    internal static void Log(InboxPaths paths, string line)
    {
        try
        {
            Directory.CreateDirectory(paths.LogsDir);
            File.AppendAllText(Path.Combine(paths.LogsDir, "stub.log"),
                $"{DateTimeOffset.UtcNow:O} {line}{Environment.NewLine}");
        }
        catch { /* logging must never break a share */ }
    }
}
