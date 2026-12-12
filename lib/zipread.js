// lib/zipread.js —— 最小 ZIP 读取器（只为微信合并转发 ZIP 服务）
//
// 为什么自己写：Node 内置只有 zlib，没有 ZIP 容器解析。引入三方包要给
// profile 增依赖，而这里只需要「读中央目录 + 取单个条目」，几十行就够。
//
// 契约：
//   listZip(buffer)               -> [{ name, method, compSize, uncompSize, lfhOffset }]
//   readZipEntry(buffer, entry)   -> Buffer（method 0=stored，8=deflate）
//   extractZipEntry(buffer, name) -> Buffer | undefined
//
// 已知坑位：
//   1. 文件名编码：flag bit 11（0x0800）置位才是 UTF-8。中文 Windows 导出的
//      ZIP 经常不置位，名字是 GBK —— 直接 toString('utf8') 会得到乱码且不报错。
//   2. 压缩后大小以中央目录为准：本地头里可能是 0（用了 data descriptor）。
//   3. EOCD 可能带注释，必须从尾部往前找签名，不能假定最后 22 字节。
//   4. 只支持 stored/deflate。碰到别的方法要明确报错，不许静默返回空 Buffer。

import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

function findEocd(buf) {
  const start = Math.max(0, buf.length - EOCD_MIN - MAX_COMMENT);
  for (let i = buf.length - EOCD_MIN; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

let gbkDecoder = null;
function decodeEntryName(raw, flags) {
  if ((flags & 0x0800) !== 0) return raw.toString("utf8");
  // 没有 UTF-8 标志：中文场景下几乎都是 GBK。解出替换字符说明猜错了，再回退 UTF-8。
  try {
    if (gbkDecoder === null) gbkDecoder = new TextDecoder("gbk");
    const decoded = gbkDecoder.decode(raw);
    if (!decoded.includes("\uFFFD")) return decoded;
  } catch {
    /* 环境没有 GBK 解码器，落到 UTF-8 */
  }
  return raw.toString("utf8");
}

/**
 * 读中央目录。
 * @param {Buffer} buf 整个 zip 文件
 * @returns {Array<{name:string, method:number, compSize:number, uncompSize:number, lfhOffset:number}>}
 */
export function listZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < EOCD_MIN) return [];
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error("不是有效的 ZIP：找不到中央目录结束记录");

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];

  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lfhOffset = buf.readUInt32LE(p + 42);
    const nameEnd = p + 46 + nameLen;
    if (nameEnd > buf.length) break;
    const name = decodeEntryName(buf.subarray(p + 46, nameEnd), flags);
    entries.push({ name, method, compSize, uncompSize, lfhOffset, flags });
    p = nameEnd + extraLen + commentLen;
  }
  return entries;
}

/** 从本地文件头定位数据起点并解压。 */
export function readZipEntry(buf, entry) {
  const p = entry.lfhOffset;
  if (p + 30 > buf.length) throw new Error(`ZIP 条目越界：${entry.name}`);
  if (buf.readUInt32LE(p) !== LFH_SIG) throw new Error(`ZIP 本地头签名不对：${entry.name}`);
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const dataStart = p + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > buf.length) throw new Error(`ZIP 数据越界：${entry.name}`);
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`不支持的 ZIP 压缩方法 ${entry.method}：${entry.name}`);
}

/** 按名称取一个条目（目录条目返回 undefined）。 */
export function extractZipEntry(buf, name) {
  const entry = listZip(buf).find((e) => e.name === name);
  if (entry === undefined) return undefined;
  if (entry.name.endsWith("/")) return undefined;
  return readZipEntry(buf, entry);
}

/** 中文路径在 ZIP 里可能是反斜杠，统一成正斜杠，去掉前导 ./ */
export function normalizeEntryName(name) {
  return String(name || "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}
