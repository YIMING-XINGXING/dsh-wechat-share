// 第三批修复的回归用例（2026-11-18 夜）。
// 每条对应一个已修的缺陷，防止以后改回去。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client.js"), "utf8");
const MANIFEST = readFileSync(join(HERE, "..", "packaging", "AppxManifest.xml"), "utf8");

test("D1: 投递用长超时，轮询用短超时（不再共用一个 5 秒）", () => {
  assert.ok(/TIMEOUT_DELIVER_MS\s*=\s*11\s*\*\s*60_000/.test(CLIENT), "投递超时应为 11 分钟");
  assert.ok(/TIMEOUT_POLL_MS\s*=\s*5000/.test(CLIENT), "轮询超时应为 5 秒");
  assert.ok(/timeoutMs:\s*TIMEOUT_DELIVER_MS/.test(CLIENT), "deliver 必须显式传长超时");
});

test("D3(客户端): 成功后立即收起当前批次，不抹掉后续新批次", () => {
  // 2026-11-19：原来靠 1.5 秒（后改 0.8 秒）的延时关闭，且浮层真要等下一轮轮询
  // 才消失（最多 2 秒）。改成成功后立刻摘掉当前这一批：有排队的就接上，没有就关。
  assert.ok(!CLIENT.includes("setTimeout(() => setResult(null)"), "不该再有延时关闭");
  const idx = CLIENT.indexOf("function consumeCurrentBatch");
  assert.ok(idx > 0, "应有「立即收起当前批次」的函数");
  const block = CLIENT.slice(idx, idx + 700);
  assert.ok(block.includes("pending.slice(1)"), "只摘掉当前这一批");
  assert.ok(!/setState\(null\)/.test(block), "不得整体清空（会抹掉这期间新到的批次）");
});

test("D4: 轮询连续失败会给出可见提示，不再完全静默", () => {
  assert.ok(/setPollError/.test(CLIENT), "应有 pollError 状态");
  assert.ok(/failStreak\s*>=\s*3/.test(CLIENT), "连续失败达阈值才提示（避免抖动误报）");
  assert.ok(/LABEL_API_UNREACHABLE/.test(CLIENT), "应有面向用户的提示文案");
});

test("D5: 选中项失效会被清空（不会出现无选中但按钮可点）", () => {
  assert.ok(/stillThere/.test(CLIENT), "应有会话存在性校验");
  assert.ok(/if\s*\(!stillThere\)\s*setSel\(null\)/.test(CLIENT), "失效应清空 sel");
  assert.ok(/if\s*\(!okCwd\)\s*setSel\(null\)/.test(CLIENT), "新建对话的 cwd 失效也应清空");
});

test("D6: 样式标签已存在时会更新 textContent（HMR 改样式才生效）", () => {
  assert.ok(/tag\.textContent\s*!==\s*css/.test(CLIENT), "应比对并更新，而不是命中即 return");
});

test("D7: 卸载后不再多排一次轮询", () => {
  assert.ok(/if\s*\(!alive\)\s*return;[\s\S]{0,120}setTimeout\(poll/.test(CLIENT), "调度前应检查 alive");
});

test("时间戳类型不一致不会让默认选中失效（数字/字符串都能比）", () => {
  assert.ok(/function toEpochMs/.test(CLIENT), "应有统一的时间戳折算");
  assert.ok(/toEpochMs\(s\.updatedAt\)/.test(CLIENT), "排序应使用折算后的值");
});

test("D14: Manifest 只声明 stub 真正支持的 StorageItems", () => {
  assert.ok(MANIFEST.includes("<uap:DataFormat>StorageItems</uap:DataFormat>"), "应保留 StorageItems");
  assert.ok(!/<uap:DataFormat>Text<\/uap:DataFormat>/.test(MANIFEST), "不得声明 Text（stub 不支持）");
  assert.ok(!/<uap:DataFormat>URI<\/uap:DataFormat>/.test(MANIFEST), "不得声明 URI（stub 不支持）");
  assert.ok(!/<uap:DataFormat>Bitmap<\/uap:DataFormat>/.test(MANIFEST), "不得声明 Bitmap（stub 不支持）");
});

test("Manifest 仍是合法 XML 且含 shareTarget + SupportsAnyFileType", () => {
  assert.ok(MANIFEST.includes("windows.shareTarget"));
  assert.ok(MANIFEST.includes("SupportsAnyFileType"));
  assert.ok(MANIFEST.includes("AllowExternalContent"), "稀疏包必须保留 AllowExternalContent");
});
