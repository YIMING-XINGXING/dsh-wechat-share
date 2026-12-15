using System.Net.Http.Headers;

namespace WeChatShare.Stub;

/// <summary>
/// 跨机中转上传（1.2.0）：把已 commit 的批次 ZIP 也发一份到中转服务。
/// 设计要点：
///   - 上传是「额外的第二份」，本地收件箱 commit 已成功；上传失败不影响本机直转，只记日志。
///   - 分享进程短命：这里同步 await，保证上传在进程退出前完成（含重试）。
///   - token 与聊天内容绝不写日志；只记批次 id、字节数、成功/失败。
///   - 3 次重试、线性间隔；单次超时 30 秒（20MB 文件在局域网/Tailscale 上足够）。
/// </summary>
public static class RelayUploader
{
    private const int MaxAttempts = 3;
    private static readonly TimeSpan PerAttemptTimeout = TimeSpan.FromSeconds(30);

    /// <summary>把 committed 批次里所有 zip 逐个上传。返回是否有任一上传成功。</summary>
    public static async Task<bool> UploadAsync(
        RelayConfig cfg,
        CommittedBatch batch,
        Action<string> log)
    {
        if (!cfg.Enabled) return false;
        var anyOk = false;
        using var http = new HttpClient { Timeout = PerAttemptTimeout };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", cfg.Token);

        var endpoint = cfg.Endpoint;
        foreach (var item in batch.Manifest.Items)
        {
            var filePath = Path.Combine(batch.BatchDirectory, item.RelativePath.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(filePath)) { log($"relay: item missing, skip: {item.Name}"); continue; }
            byte[] bytes;
            try { bytes = await File.ReadAllBytesAsync(filePath); }
            catch (Exception ex) { log($"relay: read failed for {item.Name}: {ex.Message}"); continue; }

            var ok = await PostWithRetry(http, endpoint, item.Name, bytes, log, batch.BatchId);
            if (ok) anyOk = true;
        }
        return anyOk;
    }

    private static async Task<bool> PostWithRetry(
        HttpClient http, string endpoint, string name, byte[] bytes,
        Action<string> log, Guid batchId)
    {
        for (var attempt = 1; attempt <= MaxAttempts; attempt++)
        {
            try
            {
                using var content = new ByteArrayContent(bytes);
                content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                var uri = endpoint + (endpoint.Contains('?') ? "&" : "?") + "name=" + Uri.EscapeDataString(name);
                var resp = await http.PostAsync(uri, content);
                if ((int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300)
                {
                    log($"relay: uploaded batch {batchId} item {name} ({bytes.Length} B) on attempt {attempt}");
                    return true;
                }
                log($"relay: upload attempt {attempt} HTTP {(int)resp.StatusCode} for batch {batchId}");
            }
            catch (Exception ex)
            {
                log($"relay: upload attempt {attempt} failed for batch {batchId}: {ex.GetType().Name}: {ex.Message}");
            }
            if (attempt < MaxAttempts) await Task.Delay(500 * attempt);
        }
        log($"relay: upload gave up after {MaxAttempts} attempts for batch {batchId} (local inbox intact)");
        return false;
    }
}
