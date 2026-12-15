// T-config: 可调项（解压目录保留小时数、原 ZIP 保留天数）的读写与夹取。
// Run: node --test test/config.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { readConfig, writeConfig, resolveTtlMs, normalizeConfig, DEFAULT_CONFIG, CONFIG_LIMITS } from "../lib/config.js";

const TEST_TMP = path.join(import.meta.dirname, "..", ".test-tmp");

async function withDir(fn) {
  await mkdir(TEST_TMP, { recursive: true });
  const dir = await mkdtemp(path.join(TEST_TMP, "wxshare-cfg-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("没有配置文件时返回默认值（48 小时 / 7 天）", async () => {
  await withDir(async (dir) => {
    const cfg = readConfig({ stateDir: dir });
    assert.equal(cfg.extractTtlHours, 48);
    assert.equal(cfg.zipTtlDays, 7);
  });
});

test("写入后能读回", async () => {
  await withDir(async (dir) => {
    const saved = writeConfig({ extractTtlHours: 24, zipTtlDays: 3 }, { stateDir: dir });
    assert.equal(saved.extractTtlHours, 24);
    assert.equal(saved.zipTtlDays, 3);
    assert.deepEqual(readConfig({ stateDir: dir }), { ...DEFAULT_CONFIG, extractTtlHours: 24, zipTtlDays: 3, myNickname: "" });
  });
});

test("越界值被夹到区间，不是照单全收", async () => {
  await withDir(async (dir) => {
    const saved = writeConfig({ extractTtlHours: 0, zipTtlDays: 9999 }, { stateDir: dir });
    assert.equal(saved.extractTtlHours, CONFIG_LIMITS.extractTtlHours.min);
    assert.equal(saved.zipTtlDays, CONFIG_LIMITS.zipTtlDays.max);
  });
});

test("非数字回落默认，不变成 NaN", async () => {
  await withDir(async (dir) => {
    const saved = writeConfig({ extractTtlHours: "abc", zipTtlDays: null }, { stateDir: dir });
    assert.equal(saved.extractTtlHours, DEFAULT_CONFIG.extractTtlHours);
    assert.equal(saved.zipTtlDays, DEFAULT_CONFIG.zipTtlDays);
    assert.ok(Number.isFinite(saved.extractTtlHours));
  });
});

test("配置文件坏了回落默认，不抛", async () => {
  await withDir(async (dir) => {
    await writeFile(path.join(dir, "config.json"), "{ 这不是 json", "utf8");
    const cfg = readConfig({ stateDir: dir });
    assert.deepEqual(cfg, { ...DEFAULT_CONFIG });
  });
});

test("只改一项时另一项保持原样", async () => {
  await withDir(async (dir) => {
    writeConfig({ extractTtlHours: 12 }, { stateDir: dir });
    const saved = writeConfig({ zipTtlDays: 30 }, { stateDir: dir });
    assert.equal(saved.extractTtlHours, 12, "没动的那项不该被重置");
    assert.equal(saved.zipTtlDays, 30);
  });
});

test("resolveTtlMs 把小时/天换算成毫秒", async () => {
  await withDir(async (dir) => {
    writeConfig({ extractTtlHours: 48, zipTtlDays: 7 }, { stateDir: dir });
    const ttl = resolveTtlMs({ stateDir: dir });
    assert.equal(ttl.extractTtlMs, 48 * 3600_000);
    assert.equal(ttl.zipTtlMs, 7 * 86400_000);
  });
});

test("normalizeConfig 对空输入给默认", () => {
  assert.deepEqual(normalizeConfig(undefined), { ...DEFAULT_CONFIG });
  assert.deepEqual(normalizeConfig(null), { ...DEFAULT_CONFIG });
});
