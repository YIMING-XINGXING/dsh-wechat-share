// T-expand: 微信转发 ZIP → 模型侧附件块（findPendingZips）+ 结构化消息解析。
// Run: node --test test/expand.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseWechatMessages } from "../lib/transcript.js";
import { findPendingZips, findZipMentions } from "../lib/expand.js";

const TEST_TMP = path.join(import.meta.dirname, "..", ".test-tmp");

/** 造最小合法 ZIP（stored），只为喂给解析器。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const CHAT = [
  "·张三",
  "2026年11月19日 18:16",
  "[图片] 示例图片_1.jpg",
  "",
  "·张三",
  "2026年11月19日 18:18",
  "示例消息正文",
  "",
  "·李四",
  "2026年11月19日 18:21",
  "好的",
  "",
].join("\n");

function zipBuf(chat = CHAT, media = true) {
  const entries = [{ name: "聊天记录.txt", data: chat }];
  if (media) {
    entries.push({ name: "聊天记录内的图片、视频和文件/示例图片_1.jpg", data: Buffer.alloc(64, 7) });
  }
  return makeZip(entries);
}

// ── 结构化解析 ──────────────────────────────────────────────────────

test("parseWechatMessages：分出文本与图片，sender/at 正确", () => {
  const msgs = parseWechatMessages(CHAT);
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].kind, "image");
  assert.equal(msgs[0].mediaName, "示例图片_1.jpg");
  assert.equal(msgs[0].sender, "·张三");
  assert.equal(msgs[1].kind, "text");
  assert.equal(msgs[1].text, "示例消息正文");
  assert.equal(msgs[2].sender, "·李四");
});

test("parseWechatMessages：多行内容不被截断", () => {
  const msgs = parseWechatMessages("·A\n2026年11月19日 10:00\n第一行\n第二行\n第三行\n");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, "第一行\n第二行\n第三行");
});

test("parseWechatMessages：非 [图片] 的方括号标为 media 而不是 image", () => {
  const msgs = parseWechatMessages("·A\n2026年11月19日 10:00\n[视频] a.mp4\n");
  assert.equal(msgs[0].kind, "media");
  assert.equal(msgs[0].mediaName, "a.mp4");
});

// ── 引用识别 ────────────────────────────────────────────────────────

test("findZipMentions：带引号与不带引号两种写法都认得", () => {
  assert.deepEqual(findZipMentions("@_微信转发/a.zip 看看"), ["_微信转发/a.zip"]);
  assert.deepEqual(findZipMentions('@"_微信转发/b b.zip" 看看'), ["_微信转发/b b.zip"]);
});

test("findZipMentions：同一路径只算一次", () => {
  assert.equal(findZipMentions("@x/a.zip @x/a.zip").length, 1);
});

// ── 展开 ────────────────────────────────────────────────────────────

async function withRoot(fn) {
  await mkdir(TEST_TMP, { recursive: true });
  const root = await mkdtemp(path.join(TEST_TMP, "wxshare-expand-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("findPendingZips：正常展开，产出 system-reminder 块并带上消息条数", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "聊天记录_1.zip"), zipBuf());

    const messages = [
      { id: "u1", role: "user", content: [{ type: "text", text: "@_微信转发/聊天记录_1.zip 看看" }] },
    ];
    const { blocks, reports } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 1);
    assert.equal(reports[0].ok, true);
    assert.ok(blocks[0].startsWith('<system-reminder data-role="additional-data">'));
    assert.ok(blocks[0].includes('messages="3"'));
    assert.ok(blocks[0].includes("<media_files>"));
    assert.ok(blocks[0].trimEnd().endsWith("</system-reminder>"));
  });
});

test("findPendingZips：同一条消息已展开过则跳过（按消息判，不扫整批历史）", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "聊天记录_1.zip"), zipBuf());

    // 这一条消息自己被展开过 → 跳过
    const expanded = {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: '@_微信转发/聊天记录_1.zip\n\n<wechat_chat_history>\n<transcript file="聊天记录_1.zip">\n' }],
    };
    const r1 = findPendingZips([expanded], { cwd: root });
    assert.equal(r1.blocks.length, 0, "已展开过的消息不该再展开");

    // 另一条消息引用同一个 ZIP → 必须重新展开
    // （2026-11-19 实测：原来扫整批历史里的 file="同名zip"，导致同一文件第二次投递
    //   被静默跳过，界面卡片照常出现、模型却什么都没收到）
    const fresh = { id: "u2", role: "user", content: [{ type: "text", text: "@_微信转发/聊天记录_1.zip 再看看" }] };
    const r2 = findPendingZips([expanded, fresh], { cwd: root });
    assert.equal(r2.blocks.length, 1, "换一条消息再次投递同一文件，必须重新展开");
    assert.equal(r2.reports[0].ok, true);
  });
});

test("findPendingZips：不含 _微信转发 的 zip 引用完全不处理（粗筛跳过，不产生报告）", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "别的地方");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "x.zip"), zipBuf());

    const messages = [{ id: "u1", role: "user", content: [{ type: "text", text: "@别的地方/x.zip" }] }];
    const { blocks, reports } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 0);
    assert.equal(reports.length, 0);
  });
});

test("findPendingZips：文件不存在时报 missing，不抛", async () => {
  await withRoot(async (root) => {
    await mkdir(path.join(root, "_微信转发"), { recursive: true });
    const messages = [{ id: "u1", role: "user", content: [{ type: "text", text: "@_微信转发/nope.zip" }] }];
    const { blocks, reports } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 0);
    assert.equal(reports[0].reason, "missing");
  });
});

test("findPendingZips：ZIP 里没有 聊天记录.txt 时报 no-transcript", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "empty.zip"), makeZip([{ name: "别的.txt", data: "x" }]));

    const messages = [{ id: "u1", role: "user", content: [{ type: "text", text: "@_微信转发/empty.zip" }] }];
    const { blocks, reports } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 0);
    assert.equal(reports[0].reason, "no-transcript");
  });
});

test("findPendingZips：坏 ZIP 报 expand-error，不把整批消息搞崩", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "bad.zip"), Buffer.alloc(128, 0));

    const messages = [{ id: "u1", role: "user", content: [{ type: "text", text: "@_微信转发/bad.zip" }] }];
    const { blocks, reports } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 0);
    assert.match(reports[0].reason, /^expand-error:/u);
  });
});

test("findPendingZips：助理消息里的引用不展开（只认 user）", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "a.zip"), zipBuf());

    const messages = [{ id: "a1", role: "assistant", content: [{ type: "text", text: "@_微信转发/a.zip" }] }];
    const { blocks } = findPendingZips(messages, { cwd: root });
    assert.equal(blocks.length, 0);
  });
});

test("findPendingZips：超长正文按 maxChars 截断并补指路", async () => {
  await withRoot(async (root) => {
    const dir = path.join(root, "_微信转发");
    await mkdir(dir, { recursive: true });
    const longChat = ["·A", "2026年11月19日 10:00", "长".repeat(500), ""].join("\n");
    await writeFile(path.join(dir, "long.zip"), zipBuf(longChat, false));

    const messages = [{ id: "u1", role: "user", content: [{ type: "text", text: "@_微信转发/long.zip" }] }];
    const { blocks } = findPendingZips(messages, { cwd: root, maxChars: 100 });
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0].includes("truncated"));
  });
});
