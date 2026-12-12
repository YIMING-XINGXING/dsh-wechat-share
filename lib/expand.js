// lib/expand.js —— 把消息里引用的「微信转发 ZIP」展开成独立的附件数据块
//
// 用途：用户投递后，输入框里是一张卡片，模型看到的是 `@_微信转发/xxx.zip`。
// 本模块在模型请求前找出这类引用，把 ZIP 解成 `<system-reminder>` 附件块，
// 由调用方作为**独立消息**插进这一批（用户原文一个字不动）。
//
// 契约：
//   findPendingZips(messages, opts) -> { blocks, reports }
//     blocks  —— 每个未展开过的 ZIP 一条完整 `<system-reminder>` 文本
//     reports —— 每个引用的处理结果（成功/跳过/失败原因），供调用方写日志
//   extractZip(zipBuf, zipAbsPath) -> { dir, txt, media }
//   findZipMentions(text) -> string[]
//
// 已知坑位：
//   1. 绝不能改传入的消息：历史快照可能被别处引用。
//   2. 这个函数每步都会跑，必须便宜：先用 includes 粗筛，命中才碰磁盘。
//   3. 幂等：历史里已经出现 file="<同名 zip>" 的 transcript 块时跳过，
//      否则每步都会再插一条，上下文被同一份记录灌满。
//   4. 只认 _微信转发 目录下的 ZIP —— 那是插件投递的落点，别处的 @zip 一律不碰。
//   5. 解压失败不抛：单个 ZIP 坏掉不该让整轮对话发不出去。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { listZip, normalizeEntryName, readZipEntry } from "./zipread.js";
import { buildWechatHistoryBlock, mimeOf } from "./transcript.js";

const TRANSCRIPT_TXT = "聊天记录.txt";
const MEDIA_DIR_PREFIX = "聊天记录内的图片、视频和文件/";
const DEFAULT_MAX_CHARS = 8000;

/** 认 `@"含 空格.zip"` 与 `@无空格.zip` 两种写法。 */
const MENTION_RE = /@(?:"([^"]+?\.zip)"|(\S+?\.zip))/giu;

/**
 * @param {string} text
 * @returns {string[]} 命中的 zip 路径（去重，保持出现顺序）
 */
export function findZipMentions(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? "").matchAll(MENTION_RE)) {
    const p = m[1] ?? m[2];
    if (typeof p !== "string" || p === "" || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function isUnderZipDir(absPath, zipDirName) {
  return absPath.replace(/\\/g, "/").includes(`/${zipDirName}/`);
}

function resolveRefPath(ref, cwd) {
  if (/^[A-Za-z]:[/\\]/u.test(ref) || ref.startsWith("/")) return ref.replace(/\//g, "\\");
  return resolve(cwd, ref);
}

/** 解压 ZIP 到同级同名目录；单个媒体写失败只跳过它，不影响正文。 */
export function extractZip(zipBuf, zipAbsPath) {
  const entries = listZip(zipBuf);
  const dir = join(dirname(zipAbsPath), basename(zipAbsPath, ".zip"));

  const media = [];
  for (const e of entries) {
    const name = normalizeEntryName(e.name);
    if (name === "" || name.endsWith("/")) continue;
    if (name.startsWith("__MACOSX/")) continue;
    if (!name.startsWith(MEDIA_DIR_PREFIX)) continue;
    const outPath = join(dir, name);
    try {
      const data = readZipEntry(zipBuf, e);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, data);
      media.push({ name: basename(name), size: data.length, mime: mimeOf(name), path: outPath });
    } catch {
      /* 媒体落盘失败不毁掉整条记录 */
    }
  }

  let txt = null;
  const txtEntry = entries.find((e) => normalizeEntryName(e.name) === TRANSCRIPT_TXT);
  if (txtEntry !== undefined) {
    try {
      txt = readZipEntry(zipBuf, txtEntry).toString("utf8");
    } catch {
      txt = null;
    }
  }
  return { dir, txt, media };
}

function messageTexts(msg) {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/**
 * 找出这一批里还没展开过的微信转发 ZIP，产出对应的附件块。
 * @param {Array<object>} messages
 * @param {object} opts
 * @param {string} opts.cwd            会话工作目录
 * @param {string} [opts.zipDirName]   只展开这个目录下的 zip（默认 _微信转发）
 * @param {number} [opts.maxChars]     正文内联上限
 * @returns {{blocks:string[], reports:Array<object>}}
 */
export function findPendingZips(messages, opts) {
  const cwd = String(opts?.cwd ?? "");
  const zipDirName = String(opts?.zipDirName ?? "_微信转发");
  const maxChars = Number(opts?.maxChars) > 0 ? Number(opts.maxChars) : DEFAULT_MAX_CHARS;
  const reports = [];
  const blocks = [];

  if (!Array.isArray(messages)) return { blocks, reports };

  const seen = new Set();
  for (const msg of messages) {
    const text = messageTexts(msg);
    if (!text.includes(".zip") || !text.includes(zipDirName)) continue;
    // 幂等判据：只看**这一条消息自己**有没有被展开过，不看整批历史。
    // 2026-11-19 实测教训：原来扫整批历史里的 file="同名zip"，导致同一个 ZIP
    // 第二次投递时被静默跳过——界面上卡片照常进输入框，模型却什么都没收到，
    // 是"假成功"里最难发现的一种。同一步里同一条消息不会被处理两遍，
    // 所以按消息判足矣。
    if (text.includes("<wechat_chat_history>")) continue;
    for (const ref of findZipMentions(text)) {
      if (seen.has(ref)) continue;
      seen.add(ref);

      const abs = resolveRefPath(ref, cwd);
      if (!isUnderZipDir(abs, zipDirName)) {
        reports.push({ ref, ok: false, reason: "not-in-zip-dir" });
        continue;
      }
      const zipName = basename(abs);
      if (!existsSync(abs)) {
        reports.push({ ref, ok: false, reason: "missing", zipName });
        continue;
      }

      try {
        const zipBuf = readFileSync(abs);
        const extracted = extractZip(zipBuf, abs);
        if (extracted.txt === null) {
          reports.push({ ref, ok: false, reason: "no-transcript", zipName });
          continue;
        }
        const truncated = extracted.txt.length > maxChars;
        const body = truncated ? extracted.txt.slice(0, maxChars) : extracted.txt;
        blocks.push(
          buildWechatHistoryBlock({
            zipName,
            extractedDir: extracted.dir,
            transcriptText: body,
            mediaFiles: extracted.media,
            truncated,
            fullTextHint: join(extracted.dir, TRANSCRIPT_TXT),
          }),
        );
        reports.push({
          ref,
          ok: true,
          zipName,
          absPath: abs,
          chars: extracted.txt.length,
          truncated,
          media: extracted.media.length,
        });
      } catch (e) {
        reports.push({ ref, ok: false, reason: `expand-error: ${String((e && e.message) || e)}`, zipName });
      }
    }
  }
  return { blocks, reports };
}
