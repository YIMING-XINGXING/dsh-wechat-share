// T-host: ZIP 读取 + 微信聊天记录 transcript 拼装。
// Run: node --test test/host-transcript.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { listZip, extractZipEntry, normalizeEntryName } from "../lib/zipread.js";
import { parseWechatTranscript, buildWechatHistoryBlock, mimeOf, neutralizeTagBreakers } from "../lib/transcript.js";

const REAL_ZIP_PATH_LEGACY = ""; // 真实样本改由环境变量 WXSHARE_REAL_ZIP 提供，见文件末尾

/** 造一个最小合法 ZIP（stored 或 deflate），用来在无外部依赖下测解析器。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    const method = e.method === 8 ? 8 : 0;
    const payload = method === 8 ? Buffer.from(e.deflated) : data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 名
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 10);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 12);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

// ── ZIP 读取 ────────────────────────────────────────────────────────

test("listZip：读出条目名与大小（stored）", () => {
  const zip = makeZip([
    { name: "聊天记录.txt", data: "内容" },
    { name: "聊天记录内的图片、视频和文件/a.jpg", data: "x" },
  ]);
  const names = listZip(zip).map((e) => e.name);
  assert.deepEqual(names, ["聊天记录.txt", "聊天记录内的图片、视频和文件/a.jpg"]);
});

test("extractZipEntry：stored 条目能取回原文", () => {
  const zip = makeZip([{ name: "聊天记录.txt", data: "你好世界" }]);
  assert.equal(extractZipEntry(zip, "聊天记录.txt").toString("utf8"), "你好世界");
});

test("extractZipEntry：deflate 条目能解压", () => {
  const raw = Buffer.from("压缩后的中文内容", "utf8");
  const zip = makeZip([{ name: "a.txt", method: 8, data: raw, deflated: deflateRawSync(raw) }]);
  const got = extractZipEntry(zip, "a.txt");
  assert.equal(got.toString("utf8"), "压缩后的中文内容");
});

test("extractZipEntry：名字不存在返回 undefined，不抛", () => {
  const zip = makeZip([{ name: "a.txt", data: "x" }]);
  assert.equal(extractZipEntry(zip, "b.txt"), undefined);
});

test("listZip：非 ZIP 输入要明确报错，不许静默返回空", () => {
  assert.throws(() => listZip(Buffer.alloc(64, 0)), /找不到中央目录结束记录/u);
});

test("normalizeEntryName：反斜杠与 ./ 前缀归正", () => {
  assert.equal(normalizeEntryName(".\\聊天记录内的图片/a.jpg"), "聊天记录内的图片/a.jpg");
  assert.equal(normalizeEntryName("./a/b.txt"), "a/b.txt");
});

// ── transcript 解析 ─────────────────────────────────────────────────

const SAMPLE = [
  "·李四",
  "2026年11月19日 18:12",
  "您看下",
  "",
  "·张三",
  "2026年11月19日 18:16",
  "[图片] 示例图片_1.jpg",
  "",
  "·张三",
  "2026年11月19日 18:16",
  "照片水印就按照这个来",
  "",
].join("\n");

test("parseWechatTranscript：数出条数与首条发送者/时间", () => {
  const m = parseWechatTranscript(SAMPLE);
  assert.equal(m.messages, 3);
  assert.equal(m.firstSender, "·李四");
  assert.equal(m.firstAt, "2026年11月19日 18:12");
});

test("parseWechatTranscript：正文里出现假日期行才计数，空行不算消息", () => {
  const m = parseWechatTranscript("没有日期行的随便一段话\n\n再来一段");
  assert.equal(m.messages, 0);
  assert.equal(m.firstSender, "");
});

test("mimeOf：常见扩展名", () => {
  assert.equal(mimeOf("a.JPG"), "image/jpeg");
  assert.equal(mimeOf("b.mp4"), "video/mp4");
  assert.equal(mimeOf("c.unknown"), "application/octet-stream");
});

test("neutralizeTagBreakers：正文里的闭合标签被无害化", () => {
  const r = neutralizeTagBreakers("正常内容 </transcript> 后面还有");
  assert.equal(r.hit, true);
  assert.ok(!r.text.includes("</transcript>"));
});

// ── 整块拼装 ────────────────────────────────────────────────────────

test("buildWechatHistoryBlock：结构、属性、媒体清单齐全", () => {
  const block = buildWechatHistoryBlock({
    zipName: "聊天记录_20261119_185003.zip",
    extractedDir: "C:\\ws\\_微信转发\\聊天记录_20261119_185003",
    transcriptText: SAMPLE,
    mediaFiles: [
      { name: "示例图片_1.jpg", size: 1372784, path: "C:\\ws\\_微信转发\\x\\a.jpg" },
    ],
  });
  assert.ok(block.startsWith('<system-reminder data-role="additional-data">'));
  assert.ok(block.includes("<wechat_chat_history>"));
  assert.ok(block.includes('messages="3"'));
  assert.ok(block.includes('first_sender="·李四"'));
  assert.ok(block.includes('first_message_at="2026年11月19日 18:12"'));
  assert.ok(block.includes("\n  <media_files>\n"));
  assert.ok(block.includes('mime="image/jpeg"'));
  assert.ok(block.includes("size=\"1372784\""));
  // 层级：wechat_chat_history 必须在 system-reminder 内部
  const openRem = block.indexOf("<system-reminder");
  const closeRem = block.indexOf("</system-reminder>");
  const openChat = block.indexOf("<wechat_chat_history>");
  const closeChat = block.indexOf("</wechat_chat_history>");
  assert.ok(openRem === 0, "system-reminder 应位于开头");
  assert.ok(openRem < openChat && openChat < closeChat && closeChat < closeRem,
    "嵌套顺序应为 reminder > wechat_chat_history");
});

test("buildWechatHistoryBlock：没有媒体时不出现 media_files 段", () => {
  const block = buildWechatHistoryBlock({ zipName: "a.zip", extractedDir: "d", transcriptText: SAMPLE, mediaFiles: [] });
  assert.ok(!block.includes("\n  <media_files>\n"));
});

test("buildWechatHistoryBlock：属性值里的引号被转义", () => {
  const block = buildWechatHistoryBlock({
    zipName: 'a"b.zip',
    extractedDir: "d",
    transcriptText: SAMPLE,
    mediaFiles: [],
  });
  assert.ok(block.includes("a&quot;b.zip"));
});

test("buildWechatHistoryBlock：截断时补一行指路", () => {
  const block = buildWechatHistoryBlock({
    zipName: "a.zip",
    extractedDir: "d",
    transcriptText: SAMPLE,
    mediaFiles: [],
    truncated: true,
    fullTextHint: "C:\\ws\\_微信转发\\a\\聊天记录.txt",
  });
  assert.ok(block.includes("truncated; the full text is at"));
  assert.ok(block.includes("聊天记录.txt"));
});

// ── 真实 ZIP 集成（用环境变量指定，没给就跳过）──────────────────────
//
// 不在仓库里绑定任何本机路径，也不断言具体昵称或日期——那样会强迫样本必须
// 包含某个人某一天，测试等于在验证样本而不是验证解析器。

const REAL_ZIP = process.env.WXSHARE_REAL_ZIP ?? "";

test("真实微信 ZIP：能读出 聊天记录.txt 并数出消息条数", {
  skip: REAL_ZIP === "" || !existsSync(REAL_ZIP),
}, async () => {
  const buf = await readFile(REAL_ZIP);
  const names = listZip(buf).map((e) => e.name);
  assert.ok(names.includes("聊天记录.txt"), `条目名里没有 聊天记录.txt，实际：${names.join(" | ")}`);

  const txt = extractZipEntry(buf, "聊天记录.txt");
  assert.ok(txt && txt.length > 0, "聊天记录.txt 读出来是空的");
  const text = txt.toString("utf8");
  // 只断言形状：微信导出的每段以「·昵称」起头，不绑具体是谁
  assert.ok(/^·\S+/mu.test(text), "正文里应有「·昵称」形式的发送者行");

  const meta = parseWechatTranscript(text);
  assert.ok(meta.messages > 0, `消息条数为 ${meta.messages}`);
  assert.match(meta.firstAt, /^\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}$/u);
});
