// T-relay: 跨机中转接收服务（1.2.0）的配置与端到端验收。
// Run: node --test test/relay.test.js
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { normalizeConfig, publicConfig, DEFAULT_CONFIG } from "../lib/config.js";
import { startRelay } from "../lib/relay.js";
import { scanReady } from "../lib/inbox.js";

const TEST_TMP = path.join(import.meta.dirname, "..", ".test-tmp");

async function withDir(fn) {
  await mkdir(TEST_TMP, { recursive: true });
  const dir = await mkdtemp(path.join(TEST_TMP, "wxshare-relay-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

// ── 配置归一（R21 覆盖 R30 安全基线：开关安全默认、token 不回显）──
test("relay 配置默认全关/空，不改变既有行为", () => {
  const c = normalizeConfig({});
  assert.equal(c.relayEnabled, false);
  assert.equal(c.relayHost, "0.0.0.0");
  assert.equal(c.relayPort, DEFAULT_CONFIG.relayPort);
  assert.equal(c.relayToken, "");
});

test("relayEnabled 只认真值，其它一律 false（安全默认）", () => {
  assert.equal(normalizeConfig({ relayEnabled: true }).relayEnabled, true);
  assert.equal(normalizeConfig({ relayEnabled: "true" }).relayEnabled, true);
  assert.equal(normalizeConfig({ relayEnabled: "yes" }).relayEnabled, false);
  assert.equal(normalizeConfig({ relayEnabled: 1 }).relayEnabled, true);
  assert.equal(normalizeConfig({ relayEnabled: false }).relayEnabled, false);
});

test("relayPort 越界被夹到 1-65535", () => {
  assert.equal(normalizeConfig({ relayPort: 0 }).relayPort, 1);
  assert.equal(normalizeConfig({ relayPort: 99999 }).relayPort, 65535);
  assert.equal(normalizeConfig({ relayPort: 14000 }).relayPort, 14000);
});

test("publicConfig 绝不回显 token 明文，只回是否已配置", () => {
  const c = normalizeConfig({ relayToken: "super-secret-token-123" });
  const pub = publicConfig(c);
  assert.equal(pub.relayTokenSet, true);
  assert.equal("relayToken" in pub, false, "token 字段不得出现在回显里");
  assert.equal(JSON.stringify(pub).includes("super-secret-token-123"), false);
});

// ── 端到端：起服务 → 发请求 → 落 Ready → scanReady 能读到 ──
async function postTo(port, { token, name, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port,
      path: "/wxrelay/inbox?name=" + encodeURIComponent(name),
      method: "POST",
      headers: {
        "authorization": "Bearer " + token,
        "content-type": "application/octet-stream",
        "content-length": body.length,
      },
    }, (res) => {
      let d = "";
      res.on("data", (c) => d += c);
      res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("端到端：正确 token 上传 → 原子落 Ready → scanReady 读到完整批次", async () => {
  await withDir(async (dir) => {
    const inboxRoot = path.join(dir, "inbox");
    const token = "test-token-abc";
    const relay = await startRelay({ host: "127.0.0.1", port: 0, token, inboxRoot, onLog: () => {} });
    // port:0 由系统分配，取实际端口
    const port = relay.server.address().port;
    try {
      const zip = Buffer.from("PK\x03\x04fake-zip-content-for-e2e");
      const r = await postTo(port, { token, name: "聊天记录.zip", body: zip });
      assert.equal(r.status, 200, JSON.stringify(r));
      const reply = JSON.parse(r.body);
      assert.equal(reply.ok, true);
      assert.equal(reply.bytes, zip.length);

      // 生产落点：inbox/Ready/<batchId>/files/聊天记录.zip
      const saved = path.join(inboxRoot, "Ready", reply.batchId, "files", "聊天记录.zip");
      assert.equal((await readFile(saved)).equals(zip), true, "落盘字节须与上传一致");

      // 关键：现有 watcher 的 scanReady 能直接认出这个批次（证明复用后半程）
      const batches = await scanReady(inboxRoot);
      const hit = batches.find((b) => b.batchId === reply.batchId);
      assert.ok(hit, "scanReady 应识别出 relay 落下的批次");
      assert.equal(hit.totalBytes, zip.length);
      assert.equal(hit.items.length, 1);
    } finally {
      await relay.dispose();
    }
  });
});

test("端到端：错误 token 被拒、不落盘", async () => {
  await withDir(async (dir) => {
    const inboxRoot = path.join(dir, "inbox");
    const relay = await startRelay({ host: "127.0.0.1", port: 0, token: "right-token", inboxRoot, onLog: () => {} });
    const port = relay.server.address().port;
    try {
      const r = await postTo(port, { token: "wrong-token", name: "x.zip", body: Buffer.from("PKdata") });
      assert.equal(r.status, 401);
      const batches = await scanReady(inboxRoot);
      assert.equal(batches.length, 0, "被拒请求不得落盘");
    } finally {
      await relay.dispose();
    }
  });
});

test("端到端：token 为空时拒绝一切请求（安全默认）", async () => {
  assert.throws(() => startRelay({ host: "127.0.0.1", port: 0, token: "", inboxRoot: path.join(TEST_TMP, "x") }), /token required/);
});
