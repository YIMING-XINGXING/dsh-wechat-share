// 回归测试：2026-11-18 这批修复的固化用例。
// 每条对应一个真机踩到或盲审挖出的缺陷，防止以后改回去。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync, utimesSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { scanReady, createInboxWatcher } from "../lib/inbox.js";
import { buildPromptText } from "../lib/deliver.js";

function tmpRoot() {
  const p = join(tmpdir(), "wxshare-fix-" + randomUUID());
  mkdirSync(p, { recursive: true });
  return p;
}

test("D11: items 为空数组的批次必须被拒（否则永久占位、投递必失败）", async () => {
  const root = tmpRoot();
  try {
    const b = join(root, "Ready", "empty-items");
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, "manifest.json"), JSON.stringify({
      schemaVersion: 1, batchId: "empty-items", createdAt: new Date().toISOString(), items: [],
    }));
    const logs = [];
    const got = await scanReady(root, (m) => logs.push(m));
    assert.equal(got.length, 0, "空 items 批次不得进 Ready 列表");
    assert.ok(logs.some((l) => l.includes("items empty")), "应当记录跳过原因");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D12: 文案按实际投递项计数，不把被跳过的项算进去", () => {
  const batch = {
    items: [
      { name: "a.zip", size: 1024 * 1024 },
      { name: "b.png", size: 1024 * 1024 },
    ],
    totalBytes: 2 * 1024 * 1024,
  };
  // 只投 zip 那一项
  const text = buildPromptText(batch, [batch.items[0]]);
  assert.ok(text.includes("1 个文件"), `应只报 1 个文件，实际: ${text}`);
  assert.ok(text.includes("1.0 MB"), `应只报 1.0 MB，实际: ${text}`);
});

test("D12 兼容: 不传 deliveredItems 时按全部项计数", () => {
  const batch = { items: [{ name: "a.zip", size: 1024 * 1024 }], totalBytes: 1024 * 1024 };
  const text = buildPromptText(batch);
  assert.ok(text.includes("1 个文件"));
  assert.ok(text.includes("1.0 MB"));
});

test("D3: 定期清扫会自行触发，不依赖有新分享进来", async () => {
  const root = tmpRoot();
  try {
    const logs = [];
    const w = createInboxWatcher({
      root,
      onBatch: () => {},
      onLog: (m) => logs.push(m),
      sweepMs: 150,                       // 测试提速
      readyTtlMs: 30 * 86400_000,
      doneTtlMs: 7 * 86400_000,
    });
    // 等 start() 建目录
    await new Promise((r) => setTimeout(r, 120));

    const old40 = (Date.now() - 40 * 86400_000) / 1000;
    const old10 = (Date.now() - 10 * 86400_000) / 1000;

    const rb = join(root, "Ready", "old-ready");
    mkdirSync(join(rb, "files"), { recursive: true });
    writeFileSync(join(rb, "manifest.json"), JSON.stringify({
      schemaVersion: 1, batchId: "old-ready", createdAt: new Date().toISOString(),
      items: [{ name: "x.zip", relativePath: "files/x.zip", size: 3 }],
    }));
    writeFileSync(join(rb, "files", "x.zip"), "zip");
    utimesSync(rb, old40, old40);

    const db = join(root, "Done", "20250101", "old-done");
    mkdirSync(join(db, "files"), { recursive: true });
    writeFileSync(join(db, "files", "y.zip"), "zip");
    utimesSync(db, old10, old10);

    assert.ok(existsSync(rb) && existsSync(db), "前置：两个超期批次都在");

    // 只等定时器自己跑，不调 sweepNow
    await new Promise((r) => setTimeout(r, 700));

    assert.equal(existsSync(rb), false, "超期 Ready 批次应被定期清扫删除");
    assert.equal(existsSync(db), false, "超期 Done 批次应被定期清扫删除");
    assert.ok(logs.some((l) => l.includes("pruned stale Ready")), "应记录 Ready 清理");
    assert.ok(logs.some((l) => l.includes("pruned stale Done")), "应记录 Done 清理");

    await w.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D3: dispose 后定期清扫不得再跑（不留定时器）", async () => {
  const root = tmpRoot();
  try {
    const logs = [];
    const w = createInboxWatcher({
      root, onBatch: () => {}, onLog: (m) => logs.push(m),
      sweepMs: 100, readyTtlMs: 30 * 86400_000,
    });
    await new Promise((r) => setTimeout(r, 300));
    await w.dispose();
    const countAtDispose = logs.length;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(logs.length, countAtDispose, "dispose 之后不应再有清扫日志");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
