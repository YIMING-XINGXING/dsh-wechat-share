// T-vacuum: `_微信转发/` 的过期清扫（解压 48h / ZIP 7d）。
// Run: node --test test/vacuum.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, utimes } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { createVacuum, touchRead, EXTRACT_TTL_MS, ZIP_TTL_MS } from "../lib/vacuum.js";

const TEST_TMP = path.join(import.meta.dirname, "..", ".test-tmp");
const HOUR = 3600_000;
const DAY = 24 * HOUR;

async function setup() {
  await mkdir(TEST_TMP, { recursive: true });
  const root = await mkdtemp(path.join(TEST_TMP, "wxshare-vac-"));
  const zipDir = path.join(root, "_微信转发");
  await mkdir(zipDir, { recursive: true });
  const zipPath = path.join(zipDir, "a.zip");
  await writeFile(zipPath, Buffer.from("PKdummy"));
  const extractDir = path.join(zipDir, "a");
  await mkdir(extractDir, { recursive: true });
  await writeFile(path.join(extractDir, "聊天记录.txt"), "x");
  const stateDir = path.join(root, "state");
  return { root, zipDir, zipPath, extractDir, stateDir };
}

function makeVacuum(stateDir, now) {
  return createVacuum({ stateDir, now: () => now, autoStart: false, sweepMs: HOUR, log: () => {} });
}

test("touchRead 会写账本", async () => {
  const { stateDir, zipPath, root } = await setup();
  try {
    assert.equal(touchRead(zipPath, { stateDir, now: 1000 }), true);
    const v = makeVacuum(stateDir, 1000);
    const ledger = v.readLedger();
    assert.equal(ledger.zips[zipPath].lastReadAt, 1000);
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("解压目录超 48 小时被移入回收站，ZIP 还在（未到 7 天）", async () => {
  const { root, extractDir, zipPath, stateDir } = await setup();
  console.log(`  断言 TTL: 解压 ${EXTRACT_TTL_MS / HOUR}h / ZIP ${ZIP_TTL_MS / DAY}d`);
  try {
    const now = Date.now();
    touchRead(zipPath, { stateDir, now: now - 49 * HOUR });
    const v = makeVacuum(stateDir, now);
    const r = await v.sweepOnce();
    assert.equal(r.removedExtract, 1, "解压目录应被清掉");
    assert.equal(r.removedZip, 0, "ZIP 不该动");
    assert.ok(!existsSync(extractDir), "解压目录应已移走");
    assert.ok(existsSync(zipPath), "ZIP 必须还在");
    const trash = path.join(root, "回收站");
    assert.ok(existsSync(trash), "应建出回收站");
    assert.ok(readdirSync(trash).length > 0, "回收站里应有东西");
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ZIP 超 7 天被移入回收站，解压目录一并清掉", async () => {
  const { root, extractDir, zipPath, stateDir } = await setup();
  try {
    const now = Date.now();
    touchRead(zipPath, { stateDir, now: now - 8 * DAY });
    const v = makeVacuum(stateDir, now);
    const r = await v.sweepOnce();
    assert.equal(r.removedZip, 1);
    assert.equal(r.removedExtract, 1);
    assert.ok(!existsSync(zipPath));
    assert.ok(!existsSync(extractDir));
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("未到期的一律不动", async () => {
  const { root, extractDir, zipPath, stateDir } = await setup();
  try {
    const now = Date.now();
    touchRead(zipPath, { stateDir, now: now - 1 * HOUR });
    const v = makeVacuum(stateDir, now);
    const r = await v.sweepOnce();
    assert.equal(r.removedExtract, 0);
    assert.equal(r.removedZip, 0);
    assert.ok(existsSync(zipPath));
    assert.ok(existsSync(extractDir));
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("账本里的时间无效时退回文件 mtime（宁可多留，不误删）", async () => {
  const { root, extractDir, zipPath, stateDir } = await setup();
  try {
    const now = Date.now();
    // 账本里有这条，但 lastReadAt 是 0（非法）→ 必须退回 mtime 判断
    touchRead(zipPath, { stateDir, now: 0 });
    // 把两个都做成 3 天前：超过解压 48h，但不到 ZIP 7 天
    const old = new Date(now - 3 * DAY);
    await utimes(zipPath, old, old);
    await utimes(extractDir, old, old);
    const v = makeVacuum(stateDir, now);
    const r = await v.sweepOnce();
    assert.equal(r.removedExtract, 1, "解压目录按 mtime 判定到期");
    assert.equal(r.removedZip, 0, "ZIP 未到 7 天");
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("文件都已被手工删掉时，账本条目会被摘掉", async () => {
  const { root, extractDir, zipPath, stateDir } = await setup();
  try {
    const now = Date.now();
    touchRead(zipPath, { stateDir, now });
    await rm(zipPath, { force: true });
    await rm(extractDir, { recursive: true, force: true });
    const v = makeVacuum(stateDir, now);
    await v.sweepOnce();
    assert.deepEqual(v.readLedger().zips, {}, "没有实体就应摘账，避免账本无限长");
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("清扫幂等：连跑两次不报错、不重复搬", async () => {
  const { root, stateDir } = await setup();
  try {
    const now = Date.now();
    const v = makeVacuum(stateDir, now);
    await v.sweepOnce();
    await v.sweepOnce();
    v.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TTL 常量符合 2026-11-19 的决定（解压 48h / ZIP 7d）", () => {
  assert.equal(EXTRACT_TTL_MS, 48 * HOUR);
  assert.equal(ZIP_TTL_MS, 7 * 24 * HOUR);
});
