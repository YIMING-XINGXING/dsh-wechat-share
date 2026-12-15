using System.Text.Json;

namespace WeChatShare.Stub;

/// <summary>
/// 跨机中转的客户端配置（1.2.0）。放在 stub.exe 同目录的 relay.json：
///   { "enabled": true, "endpoint": "http://<接收端IP>:13091/wxrelay/inbox", "token": "xxx" }
/// 缺文件、缺字段、解析失败一律当作关闭——不改变现有本机转发行为。
/// token 是凭据：只读进内存，绝不写日志。
/// </summary>
public sealed record RelayConfig(bool Enabled, string Endpoint, string Token)
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNameCaseInsensitive = true };

    private sealed class Raw
    {
        public bool Enabled { get; set; }
        public string? Endpoint { get; set; }
        public string? Token { get; set; }
    }

    /// <summary>从 exe 同目录读 relay.json；任何异常都返回 Disabled（安全默认）。</summary>
    public static RelayConfig Load()
    {
        try
        {
            var dir = AppContext.BaseDirectory;
            var path = Path.Combine(dir, "relay.json");
            if (!File.Exists(path)) return Disabled;
            var raw = JsonSerializer.Deserialize<Raw>(File.ReadAllText(path, System.Text.Encoding.UTF8), JsonOpts);
            if (raw is null || !raw.Enabled) return Disabled;
            var endpoint = (raw.Endpoint ?? "").Trim();
            var token = (raw.Token ?? "").Trim();
            // endpoint 与 token 都必须有值，否则不开（安全默认）
            if (endpoint.Length == 0 || token.Length == 0) return Disabled;
            if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) ||
                (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
                return Disabled;
            return new RelayConfig(true, endpoint, token);
        }
        catch
        {
            return Disabled;
        }
    }

    public static readonly RelayConfig Disabled = new(false, "", "");
}
