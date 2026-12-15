// lib/config.js —— 微信直转的可调项（配置页读写的就是它）
//
// 存放：`<DSH_HOME>/wxshare/config.json`，与清扫账本同目录。
// 为什么不用 profile 的 config：那是启动时读一次的快照，改完要重启；
// 这里的值每次清扫都现读，改完下一轮就生效。
//
// 契约：
//   readConfig(opts)            -> 完整配置（缺项补默认、非法值回落默认）
//   writeConfig(patch, opts)    -> 合并写入后的完整配置
//   resolveTtlMs(opts)          -> { extractTtlMs, zipTtlMs }
//
// 已知坑位：
//   1. 配置文件坏了不许抛：回落默认值，否则清扫和预览会一起挂。
//   2. 数值必须夹到合法区间。写成 0 或负数会让「到期」恒成立，等于把刚投递的东西立刻清掉。
//   3. 先写临时文件再改名，进程被杀不会留下半份 JSON。
//   4. 跨机中转（1.2.0）：relay* 五项默认关闭/空值。relayToken 是凭据——
//      **绝不写进任何日志与交付截图**，日志只记「是否配置」不记值。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  extractTtlHours: 48, // 解压目录：48 小时
  zipTtlDays: 7, // 原 ZIP：7 天
  myNickname: "", // 我在微信里的昵称（只用于预览时把我发的消息排到右侧）
  // ── 跨机中转（1.2.0 新增，默认全关/空，不改变现有同机行为）──
  relayEnabled: false, // 是否启动跨机接收服务
  relayHost: "0.0.0.0", // 绑定地址。0.0.0.0=所有网卡（含 Tailscale）；这是插件独立监听，不是 DSH web，不撞那条红线
  relayPort: 13091, // 接收端口（避开已知探针端口 13099/13100）
  relayToken: "", // Bearer token；空值=拒绝一切请求（安全默认）
});

const NICKNAME_MAX = 64;
const TOKEN_MAX = 256;

/** 昵称：只保留一个非空字符串，超长截断。空串表示"没设置"，此时全部消息靠左。 */
function normalizeNickname(value) {
  const s = String(value ?? "").trim();
  if (s === "") return "";
  return s.slice(0, NICKNAME_MAX);
}

// 合法区间：解压 1 小时到 30 天；ZIP 1 天到 365 天。
const EXTRACT_MIN_H = 1;
const EXTRACT_MAX_H = 24 * 30;
const ZIP_MIN_D = 1;
const ZIP_MAX_D = 365;

function stateDir(override) {
  if (typeof override === "string" && override !== "") return override;
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "wxshare");
}

function configPath(override) {
  return join(stateDir(override), "config.json");
}

function clampInt(value, min, max, fallback) {
  // null / undefined / 空串是「没给值」→ 用默认；
  // 而 0 是「显式给了个非法值」→ 夹到下限。两者必须分开：
  // Number(null) === 0，不区分的话「没给」会被当成「设成 0」，再被夹成下限。
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

/** 开关值：只认明确的 true / "true" / 1 / "1"，其余一律 false（安全默认）。 */
function normalizeBool(value) {
  if (value === true) return true;
  if (value === 1 || value === "1") return true;
  if (typeof value === "string" && value.trim().toLowerCase() === "true") return true;
  return false;
}

/** 绑定地址：只保留非空字符串，超长截断。0.0.0.0 表示所有网卡。 */
function normalizeHost(value) {
  const s = String(value ?? "").trim();
  if (s === "") return DEFAULT_CONFIG.relayHost;
  return s.slice(0, 128);
}

/** token：非空字符串、超长截断。值本身不在这里记录到任何地方。 */
function normalizeToken(value) {
  const s = String(value ?? "").trim();
  return s.slice(0, TOKEN_MAX);
}

/** 归一：缺项补默认，越界夹到区间，非数字回落默认。 */
export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    extractTtlHours: clampInt(src.extractTtlHours, EXTRACT_MIN_H, EXTRACT_MAX_H, DEFAULT_CONFIG.extractTtlHours),
    zipTtlDays: clampInt(src.zipTtlDays, ZIP_MIN_D, ZIP_MAX_D, DEFAULT_CONFIG.zipTtlDays),
    myNickname: normalizeNickname(src.myNickname),
    // 跨机中转配置（默认关闭/空值）
    relayEnabled: normalizeBool(src.relayEnabled),
    relayHost: normalizeHost(src.relayHost),
    relayPort: clampInt(src.relayPort, 1, 65535, DEFAULT_CONFIG.relayPort),
    relayToken: normalizeToken(src.relayToken),
  };
}

export function readConfig(opts = {}) {
  try {
    const raw = JSON.parse(readFileSync(configPath(opts.stateDir), "utf8"));
    return normalizeConfig(raw);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function writeConfig(patch, opts = {}) {
  const merged = normalizeConfig({ ...readConfig(opts), ...(patch && typeof patch === "object" ? patch : {}) });
  const dir = stateDir(opts.stateDir);
  mkdirSync(dir, { recursive: true });
  const p = configPath(opts.stateDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
  renameSync(tmp, p);
  return merged;
}

export function resolveTtlMs(opts = {}) {
  const cfg = readConfig(opts);
  return {
    extractTtlMs: cfg.extractTtlHours * 3600_000,
    zipTtlMs: cfg.zipTtlDays * 86400_000,
  };
}

export const CONFIG_LIMITS = Object.freeze({
  extractTtlHours: { min: EXTRACT_MIN_H, max: EXTRACT_MAX_H },
  zipTtlDays: { min: ZIP_MIN_D, max: ZIP_MAX_D },
  relayPort: { min: 1, max: 65535 },
});

/**
 * 配置页回显用的安全视图：token 只回「是否已配置」，绝不回明文。
 * 前端拿到 relayTokenSet=true 就知道已设，不需要（也不应该）看到值。
 */
export function publicConfig(cfg = readConfig()) {
  const { relayToken, ...rest } = cfg;
  return { ...rest, relayTokenSet: relayToken !== "" };
}
