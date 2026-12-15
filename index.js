// wxshare plugin — host half entry (T7).
// ESM, zero deps. apply(ctx, config) wires:
//   - the Ready/Done inbox watcher (lib/inbox.js)
//   - three webServer routes (conditional inject — webServer is not ready
//     at apply time; the host enables it after webStartup resolves):
//       GET  /wxshare/api/state   → {ok, pending, workspaces, degraded?}
//       POST /wxshare/api/deliver → {ok, requestId} | {ok:false, code, message}
//       POST /wxshare/api/dismiss → {ok:true}
//   Delivery orchestration lives in lib/deliver.js (batch-preserving errors).

import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { stat, mkdir, copyFile } from "node:fs/promises";

import { createInboxWatcher, scanReady, moveToDone } from "./lib/inbox.js";
import { deliverBatch, DeliverError } from "./lib/deliver.js";
import { listZip, normalizeEntryName, readZipEntry } from "./lib/zipread.js";
import { parseWechatMessages, mimeOf } from "./lib/transcript.js";
import { findPendingZips } from "./lib/expand.js";
import { createVacuum, touchRead, EXTRACT_TTL_MS, ZIP_TTL_MS } from "./lib/vacuum.js";
import { readConfig, writeConfig, resolveTtlMs, CONFIG_LIMITS, publicConfig } from "./lib/config.js";
import { startRelay } from "./lib/relay.js";

export const name = "dsh-wechat-share";
export const inject = [];

// 投递落点目录名。展开（模型侧注入）、预览、媒体读取都只认它下面的 ZIP ——
// 这是「只处理自己投的东西」的边界，也是防止预览路由变成任意文件读取器的闸。
const ZIP_DIR_NAME = "_微信转发";
const TRANSCRIPT_TXT = "聊天记录.txt";
const MEDIA_DIR_PREFIX = "聊天记录内的图片、视频和文件/";

/**
 * 校验一个绝对路径是不是「投递落点下的 zip」。三个条件缺一不可：
 * 直接父目录名为 _微信转发、扩展名是 .zip、文件存在。
 * 任何一条不满足都拒绝，宁可预览不出来，也不放开任意路径。
 */
function checkZipPath(raw) {
  const abs = String(raw ?? "").trim();
  if (abs === "") return { ok: false, reason: "empty" };
  const resolved = path.resolve(abs);
  if (path.basename(path.dirname(resolved)) !== ZIP_DIR_NAME) return { ok: false, reason: "not-in-zip-dir" };
  if (path.extname(resolved).toLowerCase() !== ".zip") return { ok: false, reason: "not-zip" };
  if (!existsSync(resolved)) return { ok: false, reason: "missing" };
  return { ok: true, abs: resolved };
}

/** 预览缓存：按 zip 绝对路径 + 修改时间缓存结构化结果，避免每开一次就重解一遍。 */
const previewCache = new Map(); // abs -> { mtimeMs, data }
const PREVIEW_CACHE_MAX = 8;

function readZipForPreview(zipBuf, abs) {
  const entries = listZip(zipBuf);
  let text = "";
  const txtEntry = entries.find((e) => normalizeEntryName(e.name) === TRANSCRIPT_TXT);
  if (txtEntry !== undefined) {
    try {
      text = readZipEntry(zipBuf, txtEntry).toString("utf8");
    } catch {
      text = "";
    }
  }
  const messages = text === "" ? [] : parseWechatMessages(text);
  const media = entries
    .map((e) => normalizeEntryName(e.name))
    .filter((n) => n !== "" && !n.endsWith("/") && n.startsWith(MEDIA_DIR_PREFIX))
    .map((n) => path.basename(n));
  return {
    zipName: path.basename(abs),
    transcriptChars: text.length,
    hasTranscript: text !== "",
    messages,
    media,
  };
}

// 把「可能是数字、可能是 ISO 字符串、可能是 null/undefined」的时间戳折成 epoch 毫秒。
// 无法识别时返回 0（排最后），绝不让类型不一致把排序或比较变成恒 false。
function toEpochMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

// ── tiny http utilities (same shape as dsh-wechat; local, no import) ──────

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

// Y4 (review): the webserver is bound to 127.0.0.1 — any local process can
// POST. deliver/dismiss bodies are a few dozen bytes; cap at 1MB and reply
// 413 beyond that (no unbounded Buffer.concat).
const MAX_BODY_BYTES = 1024 * 1024;

async function readJsonBody(req, res) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > MAX_BODY_BYTES) {
      sendJson(res, 413, { ok: false, code: "body-too-large", message: "request body exceeds 1MB" });
      req.destroy?.();
      return null;
    }
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// The stub writes to <Root>\inbox\{Ready,Staging,Done} (InboxPaths.cs:
// InboxRoot = Path.Combine(Root, "inbox")); the watcher root must be the
// INBOX directory, not the wxshare root.
//
// 2026-11-18 修：原来这里把路径写死，**完全不读 WXSHARE_ROOT**。
// 而 stub 侧（stub/InboxPaths.cs）是读 WXSHARE_ROOT 覆盖的 —— 两边口径不一致：
//   · 谁用 WXSHARE_ROOT 把收件箱挪走，stub 会写到新位置，插件却还在读老位置，
//     症状是「微信用了转发、DSH 侧永远不弹」，且两边日志都正常；
//   · 想隔离验证插件时也没法把收件箱指到临时目录（会直接读到真实收件箱）。
// 现在两端口径一致：WXSHARE_ROOT 指向 wxshare 根目录（其下才是 inbox），与 stub 相同。
export function defaultInboxRoot() {
  const override = process.env.WXSHARE_ROOT;
  if (typeof override === "string" && override.trim() !== "") {
    // 与 stub 的 InboxPaths.Default() 对齐：WXSHARE_ROOT 是 wxshare 根，inbox 在其下
    return path.join(path.resolve(override), "inbox");
  }
  const appdata = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appdata, "dsh-desktop", "harness", "wxshare", "inbox");
}

// ── apply ─────────────────────────────────────────────────────────────────

// Module-level wiring state: HMR may re-run apply() without disposing the
// previous wiring (a failed bundle prepare mid-apply leaks routes/watchers).
// apply() is idempotent: re-entry tears down the previous wiring first.
let liveWiring = null;

export function apply(ctx, config = {}) {
  if (liveWiring) {
    const prev = liveWiring;
    liveWiring = null;
    try {
      prev.disposeAll();
    } catch {
      /* best effort */
    }
  }

  const onLog = (msg) => ctx.logger?.info?.(`[dsh-wechat-share] ${msg}`);
  const inboxRoot = config.inboxRoot ?? defaultInboxRoot();

  // pending cache: watcher increments + deliver/dismiss remove; state falls
  // back to an immediate scan when the cache is empty (cold start race).
  const pending = new Map(); // batchId → BatchInfo

  // 工作区 `_微信转发/` 的过期清扫（2026-11-19 定：解压目录 48 小时、原 ZIP 7 天）。
  // 收件箱那套 TTL 在 lib/inbox.js，只管收件箱，够不到工作区里的落点。
  const vacuum = createVacuum({
    log: (m) => onLog(m),
    extractTtlMs: config.extractTtlMs,
    zipTtlMs: config.zipTtlMs,
    // 每轮现读配置文件：配置页改完，下一轮清扫就按新值走，不用重启
    ttlProvider: () => resolveTtlMs(),
  });

  // 清扫以账本为准（不扫盘，插件不知道有哪些工作区）。所以投递那一刻就要登记，
  // 否则这份落点永远不会被扫到、永远不清理。
  function registerStaged(staged, workspacePath) {
    for (const f of Array.isArray(staged) ? staged : []) {
      const rel = f?.relPath ?? f?.path ?? "";
      if (typeof rel !== "string" || rel === "") continue;
      const abs = path.isAbsolute(rel) ? rel : path.resolve(workspacePath, rel);
      touchRead(abs);
    }
  }

  const watcher = createInboxWatcher({
    root: inboxRoot,
    onLog: (msg) => onLog(msg),
    onBatch: (b) => {
      pending.set(b.batchId, b);
      onLog(`batch ready: ${b.batchId} (${b.items.length} file(s), ${b.totalBytes} B)`);
    },
  });

  // ── 跨机中转接收服务（1.2.0，默认关）──────────────────────────────────
  // 启动期读一次配置：relayEnabled=false 时完全不碰、行为与旧版一致。
  // 接收服务把 ZIP 原子落进同一个 inboxRoot\Ready，watcher 会发现并交给浮层，
  // 所以跨机批次走的是与本机转发完全相同的后半程。
  // 改开关/地址/端口/token 后需重启插件才生效（与 inboxRoot 同属启动期配置）；
  // UI 会提示这一点。启动失败只记日志，绝不影响本机转发主链路（降级但显式留痕）。
  let relayHandle = null;
  let relayStopping = false; // dispose 先于 startRelay 完成时，阻止迟到的监听启动
  {
    const cfg = readConfig();
    if (cfg.relayEnabled) {
      if (!cfg.relayToken) {
        onLog("relay: enabled but token empty — not starting (safety default)");
      } else {
        startRelay({
          host: cfg.relayHost,
          port: cfg.relayPort,
          token: cfg.relayToken,
          inboxRoot,
          onLog: (m) => onLog(m),
        }).then((h) => {
          if (relayStopping) {
            // dispose 已先发生：立刻关掉，不留悬空监听
            h.dispose();
          } else {
            relayHandle = h;
          }
        }).catch((err) => {
          onLog(`relay: failed to start (${err.message}); local share still works`);
        });
      }
    }
  }

  // serial delivery slot (one prompt chain at a time — concurrency guard)
  let deliverChain = Promise.resolve();

  function findBatch(batchId) {
    return pending.get(batchId) ?? null;
  }

  // Session detail enrichment: the sessions snapshot store (host service
  // `ctx.get("sessions")`, asar-verified: list.getSnapshot().byId[sessionId]
  // → {sessionId, updatedAt, running, blank, cwd?, title?, ...}). Synchronous
  // and cheap — safe to call per state request. Falls back to the session id
  // suffix when a summary is missing or has no title.
  function sessionSummaries() {
    try {
      const svc = ctx.get("sessions");
      // 2026-11-18 修 D9：宿主 `sessions` 服务的真实形状是
      //   list() { return [...this.store.values()].map((entry) => entry.session); }
      // —— 一个返回**数组**的普通方法，**没有** getSnapshot()。
      // 原来写 `svc?.list?.getSnapshot?.()?.byId ?? {}`：list 是函数，
      // `list.getSnapshot` 恒为 undefined，可选链静默回落 {}，
      // 于是 s.title / s.cwd / s.running / s.blank 全部失效：
      //   · 没有 projcache 的新建空白会话不再被隐藏（带 12 位 id 后缀露在列表里）
      //   · 实时标题取不到（只能靠 projcache）
      //   · running 恒为 false
      // 单测里的假 ctx 恰好提供了 getSnapshot，所以一直没暴露。
      // 现在按真实形状读数组，并保留 getSnapshot 作兼容回退。
      const snap = svc?.list?.getSnapshot?.();
      if (snap?.byId) return snap.byId;
      const arr = typeof svc?.list === "function" ? svc.list() : [];
      const byId = {};
      if (Array.isArray(arr)) {
        for (const s of arr) {
          const id = s?.sessionId ?? s?.id;
          if (typeof id === "string" && id !== "") byId[id] = s;
        }
      }
      return byId;
    } catch {
      return {};
    }
  }

  // Persistent session metadata from the projection cache
  // (<dshHome>\storages\session_projcache\sessions\<id>.json — real shape:
  // record.rows.title.val, record.rows.sessionListMetadata.val.lastPromptAt).
  // The live summary store carries no titles, so the friendly labels (and
  // recency ordering) come from here. Read lazily and cached per session id
  // (the state route is polled every 2s — no re-reads).
  // ── DSH 数据根目录（2026-11-18 修正：标题全退化成 ID 的根因）──────────
  //
  // 原实现：config.dshHome ?? DSH_HOME ?? <APPDATA>\dsh-desktop\harness
  // 最后那个回退是**桌面版 DSH** 的目录。本机 3080 跑的是 CLI 版，数据根是
  // ~/.dsh（<USERPROFILE>\.dsh）。DSH_HOME 只由宿主注入给子进程（Agent 工具里能
  // 看到），DSH 主服务自身启动时往往没有这个变量 —— 于是回退命中桌面版目录，
  // 而那个目录下根本没有 storages\session_projcache，每个会话都读不到标题，
  // 全部退化成 id.slice(-12)（界面上就是一串数字/十六进制）。
  // 实测证据：无 DSH_HOME 启动时 80 个会话 0 个有标题；设了则全部正常。
  //
  // 修法：不猜，按「哪个目录里真有 session_projcache\sessions」来判定。
  // 候选顺序 = 显式配置 → DSH_HOME → 各版本的真实数据根。都不存在时保留
  // 第一个候选（行为与旧版一致，只是不再是唯一选择）。
  function resolveDshHome() {
    if (config.dshHome) return config.dshHome;
    const cands = [];
    if (process.env.DSH_HOME) cands.push(process.env.DSH_HOME);
    // CLI 版数据根（本机 3080 用这个）
    cands.push(path.join(os.homedir(), ".dsh"));
    // 桌面版数据根（别的机器可能是这个）
    if (process.env.APPDATA) cands.push(path.join(process.env.APPDATA, "dsh-desktop", "harness"));
    for (const c of cands) {
      try {
        if (existsSync(path.join(c, "storages", "session_projcache", "sessions"))) return c;
      } catch { /* 候选不可读就跳过 */ }
    }
    return cands[0];
  }
  const dshHome = resolveDshHome();
  const projCache = new Map(); // sessionId → {meta, at, missing?}
  // Y7 (review): a MISSING entry is time-sensitive — sessions created while
  // DSH runs get their projcache file shortly after (GUI projection), so a
  // negative cache must expire (default 60s) or new sessions show id suffixes
  // for the whole process lifetime. Positive entries are stable (the title
  // rarely changes) and cache long.
  const projCacheTtlMs = config.projCacheTtlMs ?? 60_000;
  // 正缓存（已读到标题）的过期时间。比负缓存长得多：磁盘读不贵（每会话一个
  // 小 JSON），但没必要每次 2 秒轮询都读；10 秒足以让「刚发过消息的会话」
  // 在浮层打开时排到前面，又不至于把 IO 打满。
  const projCacheOkTtlMs = config.projCacheOkTtlMs ?? 10_000;

  function sessionProjMeta(sessionId) {
    const hit = projCache.get(sessionId);
    // 2026-11-18 修 D8：原来只要读到过文件（meta 里没有 missing 字段）就永久命中，
    // Date.now() 根本不参与判断 —— 浮层第一次打开那一刻的标题与「最近活动时间」
    // 被冻结到进程重启为止。后果不只是显示旧名：会话列表按 updatedAt 排序、
    // 默认单选「最近活跃的那个」，冻结后默认会停在旧会话，习惯性直接点投递
    // 就会把聊天记录发进错的会话。现在正/负两类缓存都有过期时间（正缓存给更长窗口）。
    if (hit && (hit.meta.missing ? Date.now() - hit.at < projCacheTtlMs : Date.now() - hit.at < projCacheOkTtlMs)) {
      return hit.meta;
    }
    let meta = { missing: true };
    try {
      const raw = readFileSync(path.join(dshHome, "storages", "session_projcache", "sessions", sessionId + ".json"), "utf8");
      const doc = JSON.parse(raw);
      const rows = doc?.record?.rows ?? {};
      meta = {
        title: typeof rows.title?.val === "string" && rows.title.val.length > 0 ? rows.title.val : undefined,
        lastPromptAt: rows.sessionListMetadata?.val?.lastPromptAt ?? undefined,
        blank: rows.sessionListMetadata?.val?.blank === true ? true : undefined,
      };
    } catch {
      meta = { missing: true };
    }
    projCache.set(sessionId, { meta, at: Date.now() });
    return meta;
  }

  async function projectWorkspaces() {
    const reg = ctx.get("workspaceRegistry");
    if (!reg?.list) return { workspaces: [], degraded: "workspaceRegistry" };
    try {
      const list = await reg.list();
      const byId = sessionSummaries();
      // 2026-11-19（需求约定）：已归档的会话不显示。
      // 归档是**会话级**（workspaceRegistry 的 getter `archivedSessionIds`），
      // 不是工作区级 —— 工作区本身没有归档概念。所以这里过滤的是会话，
      // 不是整块工作区（同一工作区里未归档的会话照常出现）。
      // getter 可能抛（requireState 在某些相位会抛），失败就当作「没有归档」，
      // 宁可多显示也不要把列表整块清空。
      let archived = new Set();
      try {
        const ids = reg.archivedSessionIds;
        if (Array.isArray(ids)) archived = new Set(ids);
      } catch (err) {
        onLog(`archivedSessionIds unavailable: ${err.message}`);
      }
      const workspaces = (Array.isArray(list) ? list : []).map((ws) => {
        // REAL host shape: sessionIds (string[]). Duck-typing fallback for
        // object-array shapes (test harnesses).
        let ids = [];
        if (Array.isArray(ws.sessionIds)) ids = ws.sessionIds;
        else if (Array.isArray(ws.sessions)) ids = ws.sessions.map((s) => (typeof s === "string" ? s : s.id ?? s.sessionId ?? ""));
        const sessions = ids
          .filter(Boolean)
          .filter((id) => !archived.has(id))   // 归档会话不显示
          .map((id) => {
            const s = byId[id] ?? {};
            const pm = sessionProjMeta(id);
            const liveTitle = typeof s.title === "string" && s.title.length > 0 ? s.title : undefined;
            const title = liveTitle || pm.title;
            return {
              id,
              // blank sessions without any title are hidden (GUI sidebar
              // parity — cold empty sessions have no conversation to deliver
              // into and no label to show); a titled session is always kept.
              hidden: !title && (s.blank === true || pm.blank === true),
              title: title || id.slice(-12),
              cwd: s.cwd ?? "",
              // projcache lastPromptAt is the GUI sidebar's recency source
              // (the "N 小时前" labels); prefer it over the live snapshot.
              updatedAt: pm.lastPromptAt ?? s.updatedAt ?? s.lastPromptAt ?? null,
              running: !!s.running,
            };
          })
          .filter((s) => !s.hidden)
          .map(({ hidden, ...rest }) => rest);
        // most recently active session first (updatedAt desc, nulls last)
        sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        // 2026-11-19（需求约定「排序按活跃顺序」）：
        // 用**工作区自己**的 updatedAt（宿主如实提供，语义是 last-mutation），
        // 而不是「该工作区里第一个会话的 updatedAt」—— 后者在会话被归档后会失真，
        // 而且空工作区会排到最前面（sessions[0] 为 undefined 时按 0 处理）。
        // 把区间折成数字再比，避免 ISO 字符串与数字比较恒为 false 的坑。
        const wsUpdated = toEpochMs(ws.updatedAt);
        return {
          path: ws.path ?? ws.root ?? "",
          title: ws.title ?? ws.name ?? path.basename(ws.path ?? ws.root ?? ""),
          sessions,
          _t: wsUpdated,
        };
      });
      // 只保留至少有一个可见会话的工作区：没有可投会话的条目选了也用不了，
      // 反而把真正能用的工作区挤到后面。
      const usable = workspaces.filter((w) => w.sessions.length > 0);
      usable.sort((a, b) => b._t - a._t);   // 最近活跃的在前
      // 新建对话用的工作区清单：不受「有无会话」限制（空工作区正是新建的好去处），
      // 但要去重、按同一个活跃顺序排。
      const allWs = workspaces
        .filter((w) => w.path)
        .sort((a, b) => b._t - a._t)
        .map(({ path: p, title: t }) => ({ path: p, title: t }));
      for (const w of workspaces) delete w._t;
      return { workspaces: usable, allWorkspaces: allWs, degraded: undefined };
    } catch (err) {
      onLog(`workspaceRegistry.list failed: ${err.message}`);
      return { workspaces: [], degraded: "workspaceRegistry" };
    }
  }

  // ── 暂存到工作区（2026-11-19 新增：卡片预填用）────────────────────────
  //
  // 预期效果：点「投递」后不直接发送，而是在输入框里出现一张引用卡片，
  // 可以继续打字、连续投多个。DSH 的引用卡片只认 `dsh-resource://file/session/<会话>/<路径>`
  // —— 文件必须落在**该会话的工作区里**（工作区外的绝对路径形式需要会话授权，
  // 而 absolute 形式官方明确说会 workspace-file/unknown-workspace 失败）。
  //
  // 所以这里把 ZIP 复制到 <工作区>\_微信转发\ 下，返回工作区相对路径给前端，
  // 前端据此拼出 dsh-resource 地址插卡片。
  const STAGE_SUBDIR = "_微信转发";
  async function stageBatchToWorkspace(batch, workspacePath) {
    if (!workspacePath || typeof workspacePath !== "string") {
      throw new Error("workspacePath required");
    }
    const wsRoot = path.resolve(workspacePath);
    // 安全检查：目标必须是已存在的目录，避免把文件写到随意路径
    let wsStat;
    try {
      wsStat = await stat(wsRoot);
    } catch {
      throw new Error(`workspace not found: ${wsRoot}`);
    }
    if (!wsStat.isDirectory()) throw new Error(`workspace is not a directory: ${wsRoot}`);

    const destDir = path.join(wsRoot, STAGE_SUBDIR);
    await mkdir(destDir, { recursive: true });

    const staged = [];
    for (const it of batch.items) {
      const name = String(it.name ?? "").toLowerCase().endsWith(".zip") ? it.name : it.name;
      // 只搬 zip（与投递路径同口径；非 zip 不进卡片）
      if (!String(it.name).toLowerCase().endsWith(".zip")) continue;
      const src = path.resolve(batch.directory, it.relativePath);
      // 防越界：源必须在本批次目录内
      const dirResolved = path.resolve(batch.directory);
      if (src !== dirResolved && !src.startsWith(dirResolved + path.sep)) {
        throw new Error(`item path escapes batch dir: ${it.relativePath}`);
      }
      // 重名保护：同名文件已存在时加时间戳后缀，绝不覆盖用户已有文件
      let destName = name;
      let dest = path.join(destDir, destName);
      if (existsSync(dest)) {
        const ext = path.extname(name);
        const stem = name.slice(0, name.length - ext.length);
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        destName = `${stem}_${stamp}${ext}`;
        dest = path.join(destDir, destName);
      }
      await copyFile(src, dest);
      staged.push({
        name: destName,
        // 相对工作区根的路径，用 / 分隔（DSH 的地址语法要求）
        relPath: `${STAGE_SUBDIR}/${destName}`,
        absPath: dest,
        bytes: it.size,
      });
    }
    onLog(`staged ${staged.length} file(s) of batch ${batch.batchId} -> ${destDir}`);
    return staged;
  }

  // ── routes (conditional inject: webServer may be undefined at apply) ────
  // webServer.register(route) returns an UNREGISTER function (host-webserver
  // source: `return () => table.delete(route.path)`) — capture all three so
  // the wiring teardown detaches them (idempotent apply on HMR re-runs).
  const unregisters = [];
  // state 路由的全量扫描节流状态（修 D15）
  const SCAN_THROTTLE_MS = 5000;
  let lastScanAt = 0;
  const seenScanWarnings = new Set();
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (httpCtx) => {
      const webServer = httpCtx.get("webServer");
      if (!webServer) {
        onLog("webServer unavailable — routes not mounted; inbox keeps accumulating (degraded mode)");
        return;
      }

      const unregState = webServer.register({
        kind: "exact",
        path: "/wxshare/api/state",
        handler: async (_req, res) => {
          // 2026-11-18 修 D15：原来只要 pending 为空就全量 scanReady。
          // 而 client.js 每 2 秒轮询一次 state —— 收件箱空着（绝大多数时间）时，
          // 就是每 2 秒一次 readdir + 对每个坏批次 readFile/stat，且坏批次永远不会
          // 自愈（scanReady 只 onLog 不清理），持续磁盘 IO 与日志刷屏。
          // 现在：扫描结果按 5 秒节流，并给坏批次记一次就不再重复刷日志。
          const nowMs = Date.now();
          if (pending.size === 0 && nowMs - lastScanAt >= SCAN_THROTTLE_MS) {
            lastScanAt = nowMs;
            try {
              const scanned = await scanReady(inboxRoot, (m) => {
                // 同一个跳过原因只记一次，避免每 2 秒一行
                if (!seenScanWarnings.has(m)) {
                  seenScanWarnings.add(m);
                  onLog(m);
                }
              });
              for (const b of scanned) if (!pending.has(b.batchId)) pending.set(b.batchId, b);
            } catch (err) {
              onLog(`state fallback scan failed: ${err.message}`);
            }
          }
          // 幽灵批次自愈（2026-11-18 加）：pending 是内存缓存，磁盘可能被外部因素
          // 抢先清掉（手工清收件箱、别的实例处理过、清理脚本）。缓存里留着一条
          // 磁盘已不存在的批次，会让浮层反复弹出且「忽略」无效。
          // 这里在每次返回前核对一遍目录是否存在，不存在就摘掉。
          for (const [id, b] of pending) {
            try {
              if (!existsSync(b.directory)) {
                pending.delete(id);
                onLog(`state: dropped stale pending ${id} (directory gone)`);
              }
            } catch { /* existsSync 失败按存在处理，不误删 */ }
          }
          const { workspaces, allWorkspaces, degraded } = await projectWorkspaces();
          sendJson(res, 200, {
            ok: true,
            pending: [...pending.values()],
            workspaces,
            // 新建对话的工作区下拉用这份（含没有活跃会话的工作区）。
            // 2026-11-19：projectWorkspaces 早就算好了它，但这里漏了解构，
            // 导致前端永远拿不到、只能回退到「有会话的工作区」。
            ...(Array.isArray(allWorkspaces) ? { allWorkspaces } : {}),
            ...(degraded ? { degraded } : {}),
          });
        },
      });
      if (typeof unregState === "function") unregisters.push(unregState);

      const unregDeliver = webServer.register({
        kind: "exact",
        path: "/wxshare/api/deliver",
        handler: async (req, res) => {
          const body = await readJsonBody(req, res);
          if (body === null) return; // 413 already sent
          const { batchId, sessionId, newSession, cwd } = body ?? {};
          // 「新建对话」投递（2026-11-18 加）：newSession=true 时用 cwd 现建一个会话，
          // 再把本批投进去。sessionId 此时可省。
          if (!batchId || (!sessionId && !newSession)) {
            sendJson(res, 400, { ok: false, code: "bad-request", message: "batchId and (sessionId or newSession+cwd) required" });
            return;
          }
          const batch = findBatch(batchId);
          if (!batch) {
            sendJson(res, 400, { ok: false, code: "batch-not-found", message: `unknown batch ${batchId}` });
            return;
          }
          const services = {
            fileUploads: ctx.get("fileUploads"),
            sessionController: ctx.get("sessionController"),
          };

          // 「新建对话」：投递前先用宿主 sessionController.create 建一个会话。
          //
          // 2026-11-18 实测修正：可用的服务方法是 `create(request)`，
          // 不是 `createSession`（后者是内部 commands 层的方法，不在服务面上，
          // 调它会得到 "createSession unavailable"）。服务面 create 的注释原话：
          // 「Create one ordinary Session for a new conversation」，返回 { sessionId, agentPreset? }。
          // request 接受 { cwd } 或 { workspaceId }；浮层传工作区路径 cwd。
          async function ensureSession() {
            if (sessionId) return sessionId;
            const sc = services.sessionController;
            if (typeof sc?.create !== "function") {
              throw new DeliverError("gateway/internal", "sessionController.create unavailable; cannot create a new session");
            }
            const created = await sc.create({ cwd });
            const id =
              created?.sessionId ??
              created?.session?.id ??
              created?.agent?.session?.id ??
              null;
            if (!id) throw new DeliverError("gateway/internal", "create returned no sessionId");
            onLog(`created new session ${id} (cwd=${cwd ?? ""}) for wxshare delivery`);
            return id;
          }

          deliverChain = deliverChain
            .then(async () => {
              try {
                // Y6 (review): a hung host service must not wedge the whole
                // serial chain — overall 10min timeout, then the chain frees.
                const DELIVER_TIMEOUT_MS = 10 * 60_000;
                const targetSessionId = await ensureSession();
                const result = await Promise.race([
                  deliverBatch({ batch, sessionId: targetSessionId, services, onLog: (m) => onLog(m) }),
                  new Promise((_, reject) =>
                    setTimeout(() => reject(new DeliverError("gateway/timeout", `delivery timed out after ${DELIVER_TIMEOUT_MS / 60000}min`)), DELIVER_TIMEOUT_MS).unref?.()
                  ),
                ]);
                // 2026-11-18 修 D2：投递本身已经成功（ZIP 入库、prompt 已 accepted），
                // 归档 moveToDone 若失败，绝不能把整体判成「投递失败」——那会让用户
                // 再点一次、把同一批记录投第二遍（会话里出现重复附件）。
                // 归档失败只降级成一条日志 + note，投递结果照实回成功；
                // 内存缓存仍要摘掉，避免批次继续挂在浮层上诱导重复投递。
                try {
                  await moveToDone(inboxRoot, batchId, "delivered");
                } catch (archErr) {
                  onLog(`deliver ${batchId} succeeded but archive failed: ${archErr.message} (batch left in Ready intentionally)`);
                }
                pending.delete(batchId);
                // 把新会话 id 带回前端，好让界面切过去 / 提示投到了哪
                return { ...result, sessionId: targetSessionId };
              } catch (err) {
                if (err instanceof DeliverError) {
                  onLog(`deliver ${batchId} failed (${err.code}); batch preserved in Ready`);
                  return { ok: false, code: err.code, message: err.message };
                }
                onLog(`deliver ${batchId} failed: ${err.message}`);
                return { ok: false, code: "gateway/internal", message: err.message };
              }
            })
            .catch((err) => ({ ok: false, code: "gateway/internal", message: err.message }));
          const result = await deliverChain;
          sendJson(res, 200, result);
        },
      });
      if (typeof unregDeliver === "function") unregisters.push(unregDeliver);

      // ── /wxshare/api/stage ─────────────────────────────────────────────
      // 把批次搬到指定工作区，返回相对路径；前端据此拼 dsh-resource 地址插卡片。
      // 语义与 deliver 不同：**不发送**，只准备。
      const unregStage = webServer.register({
        kind: "exact",
        path: "/wxshare/api/stage",
        handler: async (req, res) => {
          const body = await readJsonBody(req, res);
          if (body === null) return; // 413 already sent
          const { batchId, workspacePath, newSessionCwd, newSession } = body ?? {};
          if (!batchId) {
            sendJson(res, 400, { ok: false, code: "bad-request", message: "batchId required" });
            return;
          }
          const batch = findBatch(batchId);
          if (!batch) {
            sendJson(res, 400, { ok: false, code: "batch-not-found", message: `unknown batch ${batchId}` });
            return;
          }
          // 新建对话：先建会话（拿到 sessionId 与 cwd），再往那个 cwd 暂存。
          // 卡片必须绑会话，所以「建会话」必须发生在「插卡片」之前。
          if (newSession === true && !workspacePath) {
            const sc = ctx.get("sessionController");
            if (typeof sc?.create !== "function") {
              sendJson(res, 500, { ok: false, code: "gateway/internal", message: "sessionController.create unavailable" });
              return;
            }
            try {
              const created = await sc.create({ cwd: newSessionCwd });
              const sid = created?.sessionId ?? created?.session?.id ?? null;
              if (!sid) {
                sendJson(res, 500, { ok: false, code: "gateway/internal", message: "create returned no sessionId" });
                return;
              }
              const staged = await stageBatchToWorkspace(batch, newSessionCwd);
              if (staged.length === 0) {
                sendJson(res, 400, { ok: false, code: "no-zip", message: "批次里没有可供引用的 zip" });
                return;
              }
              // 投递即登记：没过期清扫账本的落点永远不会被扫到（sweep 以账本为准）。
              registerStaged(staged, newSessionCwd);
              try { await moveToDone(inboxRoot, batchId, "staged"); } catch (e) { onLog(`stage ${batchId}: archive failed: ${e.message}`); }
              pending.delete(batchId);
              sendJson(res, 200, {
                ok: true,
                newSession: true,
                sessionId: sid,
                workspacePath: path.resolve(newSessionCwd),
                files: staged,
              });
            } catch (err) {
              onLog(`stage+newSession ${batchId} failed: ${err.message}`);
              sendJson(res, 500, { ok: false, code: "gateway/internal", message: err.message });
            }
            return;
          }
          const targetWs = workspacePath ?? newSessionCwd;
          if (!targetWs) {
            sendJson(res, 400, { ok: false, code: "bad-request", message: "workspacePath required" });
            return;
          }
          try {
            const staged = await stageBatchToWorkspace(batch, targetWs);
            if (staged.length === 0) {
              sendJson(res, 400, { ok: false, code: "no-zip", message: "批次里没有可供引用的 zip" });
              return;
            }
            // 投递即登记：没过期清扫账本的落点永远不会被扫到（sweep 以账本为准）。
            registerStaged(staged, targetWs);
            // 搬完即归档：这批已经被「消费」成工作区文件了。
            // 不删原 ZIP（归档到 Done，7 天后 TTL 清），保留一点追溯余地。
            try {
              await moveToDone(inboxRoot, batchId, "staged");
            } catch (archErr) {
              onLog(`stage ${batchId}: archive failed (${archErr.message}); batch left in Ready`);
            }
            pending.delete(batchId);
            sendJson(res, 200, { ok: true, workspacePath: path.resolve(targetWs), files: staged });
          } catch (err) {
            onLog(`stage ${batchId} failed: ${err.message}`);
            sendJson(res, 500, { ok: false, code: "gateway/internal", message: err.message });
          }
        },
      });
      if (typeof unregStage === "function") unregisters.push(unregStage);

      const unregDismiss = webServer.register({
        kind: "exact",
        path: "/wxshare/api/dismiss",
        handler: async (req, res) => {
          const body = await readJsonBody(req, res);
          if (body === null) return; // 413 already sent
          const { batchId } = body ?? {};
          if (!batchId) {
            sendJson(res, 400, { ok: false, code: "bad-request", message: "batchId required" });
            return;
          }
          if (!findBatch(batchId)) {
            sendJson(res, 400, { ok: false, code: "batch-not-found", message: `unknown batch ${batchId}` });
            return;
          }
          try {
            await moveToDone(inboxRoot, batchId, "dismissed");
            pending.delete(batchId);
            sendJson(res, 200, { ok: true });
          } catch (err) {
            // 2026-11-18 修的坑（实测：浮层点「忽略」后无限弹回）：
            // 原先任何 moveToDone 失败都返回 500 且不清 pending。若批次目录在磁盘上
            // 已经不存在（例如收件箱被手工清理、外部进程删除、或 Done 里已有同名），
            // rename/scandir 会抛 ENOENT/EACCES，于是 pending 永远清不掉 ——
            // 前端 2 秒一轮询又读回同一个批次，形成关不掉的无限弹窗。
            // 正确语义：磁盘上已经没有这个批次 ⇒ 它对用户已经不存在，必须从内存里摘掉。
            const code = err && typeof err.code === "string" ? err.code : "";
            const gone = code === "ENOENT" || code === "ENOTDIR";
            if (gone) {
              pending.delete(batchId);
              onLog(`dismiss ${batchId}: batch vanished from disk (${code}); dropped from pending`);
              sendJson(res, 200, { ok: true, note: "batch was already gone; dropped" });
              return;
            }
            // 其余失败（权限、占用）保留批次，如实报错
            onLog(`dismiss ${batchId} failed: ${err.message}`);
            sendJson(res, 500, { ok: false, code: "gateway/internal", message: err.message });
          }
        },
      });
      if (typeof unregDismiss === "function") unregisters.push(unregDismiss);

      // ── /wxshare/api/preview ───────────────────────────────────────────
      // 右栏「这种文件没法预览」的位置拿去画聊天气泡时，用它取结构化消息。
      // 只认投递落点下的 zip（checkZipPath），别处的路径一律拒绝。
      const unregPreview = webServer.register({
        kind: "exact",
        path: "/wxshare/api/preview",
        handler: async (req, res) => {
          let url;
          try {
            url = new URL(req.url ?? "", "http://127.0.0.1");
          } catch {
            sendJson(res, 400, { ok: false, code: "bad-request", message: "bad url" });
            return;
          }
          const checked = checkZipPath(url.searchParams.get("zip"));
          if (!checked.ok) {
            sendJson(res, 400, { ok: false, code: checked.reason, message: `拒绝：${checked.reason}` });
            return;
          }
          try {
            const mtimeMs = statSync(checked.abs).mtimeMs;
            const hit = previewCache.get(checked.abs);
            if (hit !== undefined && hit.mtimeMs === mtimeMs) {
              sendJson(res, 200, { ok: true, ...hit.data });
              return;
            }
            const data = readZipForPreview(readFileSync(checked.abs), checked.abs);
            // 打开预览也算读过，避免刚看完就被清掉
            touchRead(checked.abs);
            if (previewCache.size >= PREVIEW_CACHE_MAX) {
              const oldest = previewCache.keys().next().value;
              if (oldest !== undefined) previewCache.delete(oldest);
            }
            previewCache.set(checked.abs, { mtimeMs, data });
            // myNickname 一起返回：预览面板据此把「我发的」排到右侧。
            // 不放缓存里（它是配置项，随时可能改，缓存的是 ZIP 内容）。
            sendJson(res, 200, { ok: true, ...data, myNickname: readConfig().myNickname });
          } catch (err) {
            onLog(`preview ${checked.abs} failed: ${err.message}`);
            sendJson(res, 500, { ok: false, code: "gateway/internal", message: err.message });
          }
        },
      });
      if (typeof unregPreview === "function") unregisters.push(unregPreview);

      // ── /wxshare/api/media ─────────────────────────────────────────────
      // 气泡里的图片缩略图走这里。只从 zip 内部取条目，不读磁盘上任何别的文件。
      const unregMedia = webServer.register({
        kind: "exact",
        path: "/wxshare/api/media",
        handler: async (req, res) => {
          const plain = (status, msg) => {
            res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
            res.end(msg);
          };
          let url;
          try {
            url = new URL(req.url ?? "", "http://127.0.0.1");
          } catch {
            plain(400, "bad url");
            return;
          }
          const checked = checkZipPath(url.searchParams.get("zip"));
          if (!checked.ok) {
            plain(400, `rejected: ${checked.reason}`);
            return;
          }
          const want = path.basename(String(url.searchParams.get("name") ?? ""));
          if (want === "") {
            plain(400, "name required");
            return;
          }
          try {
            const buf = readFileSync(checked.abs);
            const entry = listZip(buf).find((e) => {
              const n = normalizeEntryName(e.name);
              return !n.endsWith("/") && n.startsWith(MEDIA_DIR_PREFIX) && path.basename(n) === want;
            });
            if (entry === undefined) {
              plain(404, "not found in zip");
              return;
            }
            const data = readZipEntry(buf, entry);
            res.writeHead(200, {
              "content-type": mimeOf(want),
              "content-length": String(data.length),
              "cache-control": "private, max-age=60",
            });
            res.end(data);
          } catch (err) {
            onLog(`media ${want} failed: ${err.message}`);
            plain(500, "read failed");
          }
        },
      });
      if (typeof unregMedia === "function") unregisters.push(unregMedia);

      // ── /wxshare/api/config ────────────────────────────────────────────
      // 插件设置页读写的两项：解压目录保留小时数、原 ZIP 保留天数。
      // 写在这些插件自己的文件里（不是 profile config），改完下一轮清扫即生效。
      const unregConfig = webServer.register({
        kind: "exact",
        path: "/wxshare/api/config",
        handler: async (req, res) => {
          if (req.method === "GET") {
            sendJson(res, 200, { ok: true, config: publicConfig(readConfig()), limits: CONFIG_LIMITS });
            return;
          }
          const body = await readJsonBody(req, res);
          if (body === null) return; // 413 already sent
          try {
            // token 留空字符串表示「保持原值」——前端不回显 token，提交时该字段为空，
            // 若直接写入会把已配置的 token 清空。这里剔除空 token 字段再合并。
            const patch = { ...(body ?? {}) };
            if (patch.relayToken === "" || patch.relayToken === undefined || patch.relayToken === null) {
              delete patch.relayToken;
            }
            const saved = writeConfig(patch);
            // 日志只记开关与「token 是否已配置」，绝不记 token 值
            onLog(`config saved: extractTtlHours=${saved.extractTtlHours} zipTtlDays=${saved.zipTtlDays} relayEnabled=${saved.relayEnabled} relayTokenSet=${saved.relayToken !== ""}`);
            sendJson(res, 200, { ok: true, config: publicConfig(saved), limits: CONFIG_LIMITS });
          } catch (e) {
            onLog(`config save failed: ${e.message}`);
            sendJson(res, 500, { ok: false, code: "gateway/internal", message: e.message });
          }
        },
      });
      if (typeof unregConfig === "function") unregisters.push(unregConfig);

      onLog("routes mounted: /wxshare/api/state|deliver|stage|dismiss|preview|media|config");
    });
  } else {
    onLog("ctx.inject unavailable — routes not mounted (degraded mode)");
  }

  // ── 模型侧注入：把消息里的 @_微信转发/*.zip 展开成附件数据块 ─────────
  //
  // 界面照旧是文件卡片，模型收到的是内联正文（与 WorkBuddy 的形态一致）。
  // 挂 agent/pre-step —— 那是每一步模型请求前唯一能改「这一批进入模型的消息」的位置。
  //
  // 坑位（照 dsh-session-inject 的实测清单，同一条口子）：
  //   1. 我们自己的监听器绝不能 reject：那批消息在进入瀑布前已被 claim 摘走，
  //      reject 会让它们直接丢掉。任何异常都吞掉并原样返回 decision。
  //   2. 注入的消息必须自带 id，缺 id 的消息会让会话下次加载整篇被拒。
  //   3. 必须先 await next()，不拥有决策时把链交给下游。
  if (typeof ctx.on === "function") {
    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      try {
        if (!decision || decision.kind === "reject") return decision;
        if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision;

        const cwd = payload?.agent?.session?.header?.cwd ?? process.cwd();
        const { blocks, reports } = findPendingZips(decision.messages, { cwd, zipDirName: ZIP_DIR_NAME });
        for (const r of reports) {
          if (r.ok) {
            // 展开即算「读过」：这决定解压目录 48 小时、ZIP 7 天从什么时候起算
            if (r.absPath) touchRead(r.absPath);
            onLog(
              `pre-step: 展开 ${r.zipName}（${r.chars} 字，${r.media} 个媒体${r.truncated ? "，已截断" : ""}）`,
            );
          } else if (r.reason !== "already-expanded" && r.reason !== "not-in-zip-dir") {
            onLog(`pre-step: 跳过 ${r.ref}（${r.reason}）`);
          }
        }
        if (blocks.length === 0) return decision;

        const injected = blocks.map((text) => ({
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text }],
          source: { kind: "dsh-wechat-share/transcript" },
        }));

        // 插在最后一条 user 消息之前：附件数据块先于用户问题出现
        const msgs = decision.messages.slice();
        let at = msgs.length;
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i] && msgs[i].role === "user") {
            at = i;
            break;
          }
        }
        msgs.splice(at, 0, ...injected);
        return { ...decision, messages: msgs };
      } catch (e) {
        onLog(`pre-step: 展开失败，已放行原批次（${String((e && e.message) || e)}）`);
        return decision;
      }
    });
  } else {
    onLog("ctx.on unavailable — transcript expansion not wired");
  }

  // disposer
  const disposeAll = async () => {
    relayStopping = true;
    for (const unreg of unregisters.splice(0)) {
      try {
        unreg();
      } catch {
        /* best effort */
      }
    }
    if (relayHandle) {
      try { await relayHandle.dispose(); } catch { /* best effort */ }
      relayHandle = null;
    }
    await watcher.dispose();
    vacuum.dispose();
    onLog("wiring disposed");
  };
  liveWiring = { disposeAll };
  return async function dispose() {
    if (liveWiring) liveWiring = null;
    await disposeAll();
    onLog("disposed");
  };
}
