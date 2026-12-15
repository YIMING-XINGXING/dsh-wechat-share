// lib/relay.js —— 跨机中转接收服务（1.2.0 新增）
//
// 作用：在插件进程内另起一个独立 http.Server，绑在可配置地址（通常是 Tailscale
// IP 或 0.0.0.0），接收另一台机器的微信分享程序上传的聊天记录 ZIP，原子落进现有
// 收件箱 Ready 目录——之后完全复用 watcher → 浮层 → 投递链路，等于把「笔记本转发」
// 伪装成一次本机转发。
//
// 为什么不碰 DSH 自己的 web：DSH web 只绑 127.0.0.1 且官方禁 0.0.0.0。本服务是
// 插件自带的独立监听，端口、地址、生命周期都自己管，不撞那条红线。
//
// 安全契约（安全基线 R30）：
//   1. Bearer token 校验：token 空 = 拒绝一切；比较用 timingSafeEqual 防时序侧信道。
//   2. token 与聊天内容绝不写日志。日志只记批次 id、字节数、结果。
//   3. 只收 application/octet-stream；单请求体上限 25MB（微信文件上限 20MB + 余量）。
//   4. 落盘原子：先写 Staging\<batchId>.relay，写完整（含 manifest）再 rename 到 Ready。
//      manifest 结构与 stub/InboxWriter.cs 逐字对齐，readBatch 能直接读。
//   5. batchId 用 UUID，文件名沿用上传的（经同一套清洗规则），directory traversal 一律拒。

import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** 安全比较 token：长度不同直接 false，避免 timingSafeEqual 抛错。 */
function tokenMatches(provided, expected) {
  if (typeof expected !== "string" || expected === "") return false;
  if (typeof provided !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 提取 Bearer token：只认 `Authorization: Bearer xxx`。 */
function bearerOf(req) {
  const h = req.headers?.authorization;
  if (typeof h !== "string") return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

/** 文件名清洗：只取 basename、去非法字符、限长、避开 Windows 保留设备名。与 stub 同口径。 */
function safeFileName(name) {
  let cleaned = String(name ?? "")
    .split(/[\\/]/).pop()
    .replace(/[<>:"|?*\x00-\x1f]/g, "_")
    .trim().replace(/^\.+|\.+$/g, "");
  if (cleaned === "") cleaned = "chat.zip";
  const stem = cleaned.slice(0, cleaned.lastIndexOf(".") > 0 ? cleaned.lastIndexOf(".") : cleaned.length);
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) cleaned = "_" + cleaned;
  if (cleaned.length > 120) {
    const ext = path.extname(cleaned);
    cleaned = cleaned.slice(0, 120 - ext.length) + ext;
  }
  return cleaned.toLowerCase().endsWith(".zip") ? cleaned : cleaned + ".zip";
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(obj));
}

/**
 * 读取请求体，超限返回 null 并发 413；客户端中断（aborted/error）也返回 null，
 * 绝不让它变成未处理的 Promise rejection——那会杀死整个 DSH 进程。
 * 用显式事件监听而非 `new Promise(async ...)`：后者的 async executor 抛错时
 * 既不 resolve 也不 reject，异常逃逸成 unhandledRejection（审查实测会崩进程）。
 */
function readBody(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (c) => {
      if (settled) return;
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        finish(null);
        sendJson(res, 413, { ok: false, code: "body-too-large" });
        req.destroy?.();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      finish(Buffer.concat(chunks));
    });
    // 跨机传大 ZIP 时网络抖动/用户取消很常见：中断时静默收尾，不再往已断的 res 写。
    req.on("aborted", () => finish(null));
    req.on("error", () => finish(null));
  });
}

/**
 * 启动跨机接收服务。
 * @param opts { host, port, token, inboxRoot, onLog }
 * @returns Promise<{ server, dispose }>；启动失败抛错（由调用方决定降级，默认关时不调用本函数）
 */
export function startRelay({ host, port, token, inboxRoot, onLog = () => {} }) {
  if (!token) throw new Error("relay token required");
  if (!inboxRoot) throw new Error("inboxRoot required");

  const server = http.createServer((req, res) => {
    // 兜底：任何异步异常都不得冒泡成 unhandledRejection（那会杀掉整个 DSH 进程）。
    handleRequest(req, res, token, inboxRoot, onLog).catch((err) => {
      onLog(`relay: handler unexpected error: ${err.message}`);
      try { if (!res.headersSent) sendJson(res, 500, { ok: false, code: "internal" }); } catch { /* 已断开 */ }
    });
  });

  async function handleRequest(req, res, token, inboxRoot, onLog) {
    // 只认 POST /wxrelay/inbox
    let url;
    try { url = new URL(req.url ?? "", "http://127.0.0.1"); } catch { return sendJson(res, 400, { ok: false, code: "bad-url" }); }
    if (req.method !== "POST" || url.pathname !== "/wxrelay/inbox") {
      return sendJson(res, 404, { ok: false, code: "not-found" });
    }
    // Bearer 校验（token 绝不入日志）
    if (!tokenMatches(bearerOf(req), token)) {
      onLog("relay: rejected request (bad token)");
      return sendJson(res, 401, { ok: false, code: "unauthorized" });
    }
    // 文档与安全契约承诺「只收 application/octet-stream」——这里真正落实，
    // 避免入口被无谓放宽（审查发现此前只写在文档里、代码没校验）。
    const mediaType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/octet-stream") {
      return sendJson(res, 415, { ok: false, code: "unsupported-media-type" });
    }
    const fileName = safeFileName(url.searchParams.get("name"));
    const body = await readBody(req, res);
    if (body === null) return;
    if (body.length === 0) return sendJson(res, 400, { ok: false, code: "empty-body" });

    const batchId = randomUUID();
    const staging = path.join(inboxRoot, "Staging", batchId + ".relay");
    const filesDir = path.join(staging, "files");
    const target = path.join(inboxRoot, "Ready", batchId);
    try {
      // Ready/Staging 根目录由 watcher 启动时创建，但接收服务可能先于 watcher 就绪，
      // 或独立用于测试——这里自己保证两个根目录存在，rename 才不会 ENOENT。
      await mkdir(path.join(inboxRoot, "Ready"), { recursive: true });
      await mkdir(filesDir, { recursive: true });
      const savedName = fileName;
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(filesDir, savedName), body);
      const manifest = {
        schemaVersion: 1,
        batchId,
        createdAt: new Date().toISOString(), // yyyy-MM-ddTHH:mm:ss.fffZ，与 stub/UtcZDateTimeConverter 逐字同格式
        source: "wechat-share-relay",
        items: [{ name: savedName, relativePath: "files/" + savedName, size: body.length }],
      };
      await wf(path.join(staging, "manifest.json"), JSON.stringify(manifest));
      await rename(staging, target);
      onLog(`relay: batch ready ${batchId} (${body.length} B)`);
      sendJson(res, 200, { ok: true, batchId, bytes: body.length });
    } catch (err) {
      // 失败清掉半成品，不留垃圾（对齐 InboxWriter 的失败语义）
      try { await rm(staging, { recursive: true, force: true }); } catch { /* best effort */ }
      onLog(`relay: commit failed: ${err.message}`);
      sendJson(res, 500, { ok: false, code: "commit-failed", message: err.message });
    }
  }

  // HMR 重入时旧 apply 的 disposeAll() 是 fire-and-forget（未 await），
  // 新 apply 可能在同一端口 listen 时旧 socket 尚未释放 → EADDRINUSE。
  // 对这一个可恢复错误做有限退避重试；其它错误照常 reject（由调用方降级）。
  const MAX_BIND_RETRIES = 5;
  let bindRetries = 0;
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      if (e && e.code === "EADDRINUSE" && bindRetries < MAX_BIND_RETRIES) {
        bindRetries += 1;
        // server 在 EADDRINUSE 后需先 close 再 listen，否则状态不对
        try { server.close(); } catch { /* 尚未 listen 成功，忽略 */ }
        setTimeout(() => {
          server.once("error", onError);
          server.listen(port, host, onListening);
        }, 100 * bindRetries);
        return;
      }
      reject(e);
    };
    const onListening = () => {
      onLog(`relay: listening on ${host}:${port}`);
      resolve({
        server,
        dispose: () => new Promise((done) => server.close(() => done())),
      });
    };
    server.once("error", onError);
    server.listen(port, host, onListening);
  });
}
