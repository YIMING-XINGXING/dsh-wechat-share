// lib/transcript.js —— 把微信合并转发的聊天记录 TXT 拼成模型侧的结构化文本
//
// 目标形态对齐 WorkBuddy。完整格式示意、层级关系与属性含义见
// `文档/dsh-wechat-share设计文档.md` 的「模型侧注入格式」一节。
// 这里不重复那份示意图：它讲的是外部约定，改这个文件的人不需要通读。
//
// 契约：
//   parseWechatMessages(text) -> 逐条消息 { sender, at, kind, text, mediaName? }
//   parseWechatTranscript(text) -> { messages, firstSender, firstAt }
//   buildWechatHistoryBlock({...}) -> string
//   mimeOf(fileName) -> string
//
// 已知坑位：
//   1. 层级是嵌套的 —— wechat_chat_history 在 system-reminder **里面**。
//      上一版把两者写成兄弟标签，等于把附件甩出了附加数据块，模型会当成两条独立信息。
//   2. 正文里若出现 </transcript> / </wechat_chat_history> 会提前闭合标签，
//      必须无害化后再拼。
//   3. XML 属性值要转义 & < > " —— Windows 路径不含这些，但文件名可能有。
//   4. 消息计数只认「昵称行 + 日期时间行」成对出现，不能数空行。
//   5. 说明文字是英文固定模板，逐字取自 WorkBuddy 实测输出，不随内容变化。
//      改动它等于和 WorkBuddy 产生分叉，没有实际需要就别碰。

const DATE_LINE = /^\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}$/u;

/**
 * 英文固定说明。逐字对齐 WorkBuddy 的注入原文（2026-11-19 采集）：
 * 反引号包住的是字段名，不是代码，照抄。
 */
export const REMINDER_TEXT =
  "The user has attached a WeChat chat-history zip via the WeChat share entry. " +
  "The transcript text is inlined below; files from the zip were pre-extracted to " +
  "`extracted_dir_path`. When the user asks about people, time, references, or media " +
  "in the chat, use the inlined transcript as the primary source. If the transcript is " +
  "truncated, read the pre-extracted `聊天记录.txt` from `extracted_dir_path` instead of " +
  "extracting the zip yourself. For images/videos/docs referenced in the transcript, use " +
  "the `path` attributes in `<media_files>` if provided; otherwise use Glob within " +
  "`extracted_dir_path` to locate the file. Do not use Bash unzip on the original zip. " +
  "Never assume content of media you have not read.";

const MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  amr: "audio/amr",
  wav: "audio/wav",
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
};

export function mimeOf(fileName) {
  const m = /\.([A-Za-z0-9]+)$/u.exec(String(fileName || ""));
  if (m === null) return "application/octet-stream";
  return MIME_BY_EXT[m[1].toLowerCase()] ?? "application/octet-stream";
}

const IMAGE_LINE = /^\[图片\]\s*(.+)$/u;
const OTHER_MEDIA_LINE = /^\[([^\]]{1,8})\]\s*(.*)$/u;

/**
 * 把微信导出的正文拆成结构化消息列表（预览面板画气泡要用）。
 *
 * 格式是「昵称行 / 时间行 / 内容」三段，消息之间空行分隔。
 * 内容可能跨多行，所以终点取下一条消息的昵称行。
 *
 * @param {string} text
 * @returns {Array<{sender:string, at:string, kind:'text'|'image'|'media', text:string, mediaName?:string}>}
 */
export function parseWechatMessages(text) {
  const lines = String(text ?? "").split(/\r?\n/u);
  const marks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!DATE_LINE.test(lines[i].trim())) continue;
    let s = i - 1;
    while (s >= 0 && lines[s].trim() === "") s -= 1;
    if (s < 0) continue;
    marks.push({ senderIdx: s, atIdx: i });
  }

  const out = [];
  for (let k = 0; k < marks.length; k += 1) {
    const cur = marks[k];
    const end = k + 1 < marks.length ? marks[k + 1].senderIdx : lines.length;
    const bodyLines = lines.slice(cur.atIdx + 1, end);
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") bodyLines.pop();
    const body = bodyLines.join("\n").replace(/^\s*\n/u, "");
    const first = body.split(/\r?\n/u)[0]?.trim() ?? "";

    const img = IMAGE_LINE.exec(first);
    if (img !== null) {
      out.push({
        sender: lines[cur.senderIdx].trim(),
        at: lines[cur.atIdx].trim(),
        kind: "image",
        text: body,
        mediaName: img[1].trim(),
      });
      continue;
    }
    const other = OTHER_MEDIA_LINE.exec(first);
    if (other !== null) {
      out.push({
        sender: lines[cur.senderIdx].trim(),
        at: lines[cur.atIdx].trim(),
        kind: "media",
        text: body,
        mediaName: other[2].trim(),
        mediaLabel: other[1],
      });
      continue;
    }
    out.push({
      sender: lines[cur.senderIdx].trim(),
      at: lines[cur.atIdx].trim(),
      kind: "text",
      text: body,
    });
  }
  return out;
}

/**
 * 从微信导出的聊天记录正文里认出每条消息的「谁 + 何时」。
 * 微信格式固定为两行头：昵称行、日期时间行。
 * @param {string} text
 */
export function parseWechatTranscript(text) {
  const lines = String(text ?? "").split(/\r?\n/u);
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!DATE_LINE.test(lines[i].trim())) continue;
    let sender = "";
    for (let j = i - 1; j >= 0; j -= 1) {
      const t = lines[j].trim();
      if (t !== "") {
        sender = t;
        break;
      }
    }
    found.push({ sender, at: lines[i].trim() });
  }
  return {
    messages: found.length,
    firstSender: found.length > 0 ? found[0].sender : "",
    firstAt: found.length > 0 ? found[0].at : "",
  };
}

function xmlAttr(value) {
  return String(value ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

/** 正文可能含闭合标签；命中就替换成不会闭合标签的写法，由调用方记日志。 */
export function neutralizeTagBreakers(text) {
  let hit = false;
  const out = String(text ?? "").replace(
    /<\/(?:transcript|media_files|wechat_chat_history|system-reminder)>/giu,
    (m) => {
      hit = true;
      return `[${m.slice(2, -1)}]`;
    },
  );
  return { text: out, hit };
}

/**
 * 拼出完整的模型侧文本（一个 system-reminder 块，内含 transcript 与 media_files）。
 * @param {object} p
 * @param {string} p.zipName          原始 ZIP 文件名
 * @param {string} p.extractedDir     解压后目录（绝对路径）
 * @param {string} p.transcriptText   聊天记录正文原文
 * @param {Array<{name:string,size:number,mime?:string,path:string}>} p.mediaFiles
 * @param {boolean} [p.truncated]     正文是否被截断
 * @param {string} [p.fullTextHint]   截断时给模型的指路（通常是 txt 的绝对路径）
 */
export function buildWechatHistoryBlock(p) {
  const raw = String(p?.transcriptText ?? "");
  const meta = parseWechatTranscript(raw);
  const { text: safeText } = neutralizeTagBreakers(raw);

  const attrs = [
    `file="${xmlAttr(p?.zipName ?? "")}"`,
    `extracted_dir_path="${xmlAttr(p?.extractedDir ?? "")}"`,
    `messages="${meta.messages}"`,
  ];
  if (meta.firstSender !== "") attrs.push(`first_sender="${xmlAttr(meta.firstSender)}"`);
  if (meta.firstAt !== "") attrs.push(`first_message_at="${xmlAttr(meta.firstAt)}"`);

  const media = Array.isArray(p?.mediaFiles) ? p.mediaFiles : [];
  const mediaLines = media.map(
    (m) =>
      `    <media name="${xmlAttr(m.name)}" size="${Number(m.size) || 0}"` +
      ` mime="${xmlAttr(m.mime ?? mimeOf(m.name))}" path="${xmlAttr(m.path)}" />`,
  );

  const parts = [
    '<system-reminder data-role="additional-data">',
    REMINDER_TEXT,
  ];
  if (p?.truncated) {
    parts.push(
      `(Note: this transcript was truncated; the full text is at ${p?.fullTextHint ?? "extracted_dir_path/聊天记录.txt"}.)`,
    );
  }
  parts.push(
    "<wechat_chat_history>",
    `  <transcript ${attrs.join(" ")}>`,
    safeText.replace(/\s+$/u, ""),
    "  </transcript>",
  );
  if (mediaLines.length > 0) {
    parts.push("  <media_files>", ...mediaLines, "  </media_files>");
  }
  parts.push("</wechat_chat_history>", "</system-reminder>");
  return parts.join("\n");
}
