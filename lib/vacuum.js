// lib/vacuum.js —— 微信转发落点的过期清扫
//
// 只管工作区里的 `_微信转发/`：ZIP 与解压目录都是我们写进去的，收件箱那套 TTL
// （lib/inbox.js）碰不到它们，不扫就会一直堆。
//
// 两档到期（2026-11-19 定）：
//   · 解压目录 —— 48 小时没被读过就清。它是 ZIP 的派生物，删了可从 ZIP 重建，
//     丢了不损失信息。
//   · 原 ZIP  —— 7 天没被读过才清。它是唯一原始件，删了只能让用户重新转发。
//
// 契约：
//   touchRead(zipAbsPath, opts)          记一次「读了这个 ZIP」（解压或预览时调）
//   createVacuum(opts)  -> { sweepOnce, dispose, readLedger }
//
// 已知坑位：
//   1. **不拿文件系统 atime 当判据**：NTFS 默认延迟更新甚至不更新最后访问时间，
//      拿它判断「多久没读」会得到恒真或恒假，两种都错。改自己记账。
//   2. **清理一律移到工作区 `回收站/`，绝不硬删**（本机规矩）。rename 失败只记日志跳过，
//      不许退化成 rm。
//   3. 回收站落点取 `_微信转发` 的父目录 —— 那才是工作区根。放错了会散落到别处。
//   4. ledger 里可能留着已被手工删掉的路径：条目消失就顺手把它从 ledger 摘掉，
//      否则文件会无限增长。
//   5. 清扫必须幂等、可重复跑：中途失败下次照样能收掉。

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const EXTRACT_TTL_MS = 48 * 3600_000; // 解压目录
export const ZIP_TTL_MS = 7 * 86400_000; // 原 ZIP
export const DEFAULT_SWEEP_MS = 6 * 3600_000;

const TRASH_DIR_NAME = "回收站";

function stateDir(override) {
  if (typeof override === "string" && override !== "") return override;
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "wxshare");
}

function ledgerPath(override) {
  return join(stateDir(override), "read-ledger.json");
}

function readLedger(override) {
  try {
    const o = JSON.parse(readFileSync(ledgerPath(override), "utf8"));
    if (!o || typeof o.zips !== "object" || o.zips === null) return { zips: {} };
    return o;
  } catch {
    return { zips: {} };
  }
}

function writeLedger(ledger, override) {
  const dir = stateDir(override);
  mkdirSync(dir, { recursive: true });
  const tmp = ledgerPath(override) + ".tmp";
  writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
  // 先写临时文件再改名：进程被杀不会留下半份 JSON
  renameSync(tmp, ledgerPath(override));
}

/** 记一次读取。key 是 ZIP 的绝对路径。 */
export function touchRead(zipAbsPath, { now = Date.now(), stateDir: sd } = {}) {
  const abs = String(zipAbsPath ?? "").trim();
  if (abs === "") return false;
  try {
    const ledger = readLedger(sd);
    ledger.zips[abs] = { lastReadAt: now };
    writeLedger(ledger, sd);
    return true;
  } catch {
    // 记账失败不该影响读文件本身
    return false;
  }
}

/** 把目标移进工作区回收站；成功返回新路径，失败返回 null（不抛、不硬删）。 */
function moveToTrash(targetPath, log) {
  const workspaceRoot = dirname(dirname(targetPath)); // <工作区>/_微信转发/<名> → <工作区>
  const trashRoot = join(workspaceRoot, TRASH_DIR_NAME);
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  let dest = join(trashRoot, `${basename(targetPath)}-${stamp}`);
  try {
    mkdirSync(trashRoot, { recursive: true });
    let n = 1;
    while (existsSync(dest)) {
      dest = join(trashRoot, `${basename(targetPath)}-${stamp}-${n}`);
      n += 1;
    }
    renameSync(targetPath, dest);
    log?.(`vacuum: 移入回收站 ${basename(targetPath)}`);
    return dest;
  } catch (e) {
    log?.(`vacuum: 移入回收站失败（已跳过）${basename(targetPath)}: ${String((e && e.message) || e)}`);
    return null;
  }
}

function ageOf(stat) {
  return Date.now() - stat.mtimeMs;
}

/**
 * @param {object} opts
 * @param {(msg:string)=>void} [opts.log]
 * @param {number} [opts.sweepMs]
 * @param {number} [opts.extractTtlMs]
 * @param {number} [opts.zipTtlMs]
 * @param {() => number} [opts.now]
 */
export function createVacuum(opts = {}) {
  const log = opts.log ?? (() => {});
  const sweepMs = opts.sweepMs ?? DEFAULT_SWEEP_MS;
  const clock = opts.now ?? Date.now;
  const sd = opts.stateDir;

  let timer = null;
  let chain = Promise.resolve();
  let disposed = false;

  async function sweepOnce() {
    const now = clock();
    // TTL 每轮现取：配置页改完，下一轮就生效，不用重启进程。
    let extractTtlMs = opts.extractTtlMs ?? EXTRACT_TTL_MS;
    let zipTtlMs = opts.zipTtlMs ?? ZIP_TTL_MS;
    if (typeof opts.ttlProvider === "function") {
      try {
        const t = opts.ttlProvider();
        if (Number.isFinite(t?.extractTtlMs) && t.extractTtlMs > 0) extractTtlMs = t.extractTtlMs;
        if (Number.isFinite(t?.zipTtlMs) && t.zipTtlMs > 0) zipTtlMs = t.zipTtlMs;
      } catch (e) {
        log(`vacuum: 读配置失败，本轮用默认 TTL（${String((e && e.message) || e)}）`);
      }
    }
    const ledger = readLedger(sd);
    const keep = {};
    let removedExtract = 0;
    let removedZip = 0;
    let seen = 0;

    for (const [zipAbs, rec] of Object.entries(ledger.zips)) {
      seen += 1;
      const zipExists = existsSync(zipAbs);
      // 解压目录：ZIP 同名、去扩展名，与 ZIP 同级
      const extractDir = zipExists
        ? join(dirname(zipAbs), basename(zipAbs, ".zip"))
        : join(dirname(zipAbs), basename(zipAbs, ".zip"));
      const extractExists = existsSync(extractDir);

      // 没有读取记录时退回文件自身的修改时间：宁可多留，不误删
      let lastReadAt = Number(rec && rec.lastReadAt);
      if (!Number.isFinite(lastReadAt) || lastReadAt <= 0) {
        try {
          lastReadAt = statSync(zipExists ? zipAbs : extractDir).mtimeMs;
        } catch {
          lastReadAt = 0;
        }
      }

      const idle = lastReadAt > 0 ? now - lastReadAt : Number.POSITIVE_INFINITY;

      if (zipExists && idle > zipTtlMs) {
        if (moveToTrash(zipAbs, log) !== null) removedZip += 1;
      }
      if (extractExists && idle > extractTtlMs) {
        if (moveToTrash(extractDir, log) !== null) removedExtract += 1;
      }

      // 还剩什么就把账留到什么程度
      if (existsSync(zipAbs) || existsSync(extractDir)) {
        keep[zipAbs] = { lastReadAt };
      }
    }

    if (seen !== Object.keys(keep).length) {
      try {
        writeLedger({ zips: keep }, sd);
      } catch (e) {
        log(`vacuum: 账本回写失败（不影响本次清理）: ${String((e && e.message) || e)}`);
      }
    }

    if (removedExtract > 0 || removedZip > 0) {
      log(`vacuum: 本轮清理 解压目录 ${removedExtract} 个、ZIP ${removedZip} 个`);
    }
    return { removedExtract, removedZip, tracked: seen };
  }

  function schedule() {
    if (disposed) return;
    timer = setTimeout(() => {
      chain = chain
        .then(() => sweepOnce())
        .catch((e) => log(`vacuum: 清扫异常: ${String((e && e.message) || e)}`))
        .finally(schedule);
    }, sweepMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  // 启动先跑一次：进程可能停了很多天才起来（测试里用 autoStart:false 关掉）
  if (opts.autoStart !== false) chain = chain
    .then(() => sweepOnce())
    .catch((e) => log(`vacuum: 首轮清扫异常: ${String((e && e.message) || e)}`))
    .finally(schedule);

  return {
    sweepOnce,
    readLedger: () => readLedger(sd),
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
