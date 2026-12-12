// T-insert: 投递后往目标会话输入框插引用卡片（2026-11-19 修复的回归用例）。
//
// 背景：第一版用「注册 conversation.input.dock 桥、从 props 取 inputActions」
// 拿输入框，而宿主根本不从该槽位提供 inputActions —— 桥永远登记不上，投递
// 必然报「输入框没就绪」，ZIP 却已经进了工作区。本文件锁住正确路径：
//   sessions.scope(sessionId) → actx.get('conversation')
//   → conversation.input.for(actx) → shell.addFiles(refs, [])
// 以及 ref 必须是 mention 文本（`@相对路径` / `@"含空格路径"`），
// 不是 dsh-resource 地址。
//
// Run: node --test test/client-insert.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";

const CLIENT = path.join(import.meta.dirname, "..", "client.js");
const SRC = await readFile(CLIENT, "utf8");

/** 在假的 window/document 里执行 client.js，拿回它注册的模块对象。 */
function loadClient() {
  let def = null;
  const fakeWindow = { __ModuleLoader__: { load: (d) => { def = d; } } };
  const noopEl = { dataset: {}, setAttribute() {}, appendChild() {}, textContent: "" };
  const fakeDocument = {
    querySelector: () => null,
    createElement: () => noopEl,
    head: { appendChild() {} },
    visibilityState: "visible",
  };
  const fakeReact = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  };

  new Function("window", "document", SRC)(fakeWindow, fakeDocument);
  assert.ok(def, "client.js 没有调用 window.__ModuleLoader__.load");

  return def.factory((name) => {
    if (name === "react") return fakeReact;
    throw new Error("client.js 不应 require 其它模块，却请求了 " + name);
  });
}

// ── 声明与形状 ──────────────────────────────────────────────────────

test("inject 必须声明 sessions 与 conversation（少了就 ctx.get() 拿到 undefined）", () => {
  const m = loadClient();
  assert.deepEqual(m.inject, ["slots", "sessions", "conversation"]);
});

test("不再往 conversation.input.dock 注册桥（那条路拿不到输入框能力）", () => {
  assert.ok(!SRC.includes('"conversation.input.dock"'), "源码里不该再出现该槽位");
  assert.ok(!SRC.includes("WxShareComposerBridge"), "不该再有桥组件");
});

test("不再拼 dsh-resource 地址（ref 是 mention 文本）", () => {
  assert.ok(!SRC.includes("dsh-resource://"), "不该再拼 dsh-resource 地址");
});

// ── mention 文本规则（与宿主 formatFileMention 对齐）─────────────────

test("formatFileMention: 无空白写 @路径", () => {
  const { formatFileMention } = loadClient().__test;
  assert.equal(formatFileMention("_微信转发/聊天记录.zip"), "@_微信转发/聊天记录.zip");
});

test("formatFileMention: 含空白写 @\"路径\"", () => {
  const { formatFileMention } = loadClient().__test;
  assert.equal(formatFileMention("_微信转发/聊天 记录.zip"), '@"_微信转发/聊天 记录.zip"');
});

test("formatFileMention: 反斜杠归一成正斜杠", () => {
  const { formatFileMention } = loadClient().__test;
  assert.equal(formatFileMention("_微信转发\\聊天记录.zip"), "@_微信转发/聊天记录.zip");
});

test("formatFileMention: 控制字符或双引号无法表达，返回 null", () => {
  const { formatFileMention } = loadClient().__test;
  assert.equal(formatFileMention('bad"name.zip'), null);
  assert.equal(formatFileMention("bad\nname.zip"), null);
  assert.equal(formatFileMention("bad\x01name.zip"), null);
});

test("预览组件不残留旧变量名（改名漏改只会在运行时抛 ReferenceError，单测抓不到）", () => {
  assert.ok(!SRC.includes("myNickRaw"), "不该还有 myNickRaw");
  assert.ok(SRC.includes("const myNick = normNick("), "应有 myNick 定义");
  assert.ok(SRC.includes("normNick(m.sender) === myNick"), "匹配必须使用归一后的 myNick");
});

test("昵称前的「·」在显示时被去掉，但模型侧 first_sender 保留原点", () => {
  // 显示侧：渲染 meta 时走 normNick
  assert.ok(SRC.includes("`${normNick(m.sender)} · ${shortAt(m.at)}`"), "显示行应去掉前导点");
  // 模型侧：transcript 属性仍用原始 sender（对齐 WorkBuddy 的 ·张三）
  const transcript = readFileSync(path.join(import.meta.dirname, "..", "lib", "transcript.js"), "utf8");
  assert.ok(transcript.includes("first_sender="), "模型侧仍输出 first_sender");
  assert.ok(!transcript.includes("normNick"), "模型侧不做归一，保持与 WorkBuddy 一致");
});

// ── 插入路径 ────────────────────────────────────────────────────────

function makeCtx(overrides = {}) {
  const calls = [];
  const shell = {
    addFiles: (refs, ids) => {
      calls.push({ refs, ids });
      return overrides.addFilesReturns === undefined ? true : overrides.addFilesReturns;
    },
  };
  const conversation = {
    input: {
      for: (actx) => {
        if (overrides.forThrows) throw new Error(overrides.forThrows);
        if (overrides.noShell) return {};
        return shell;
      },
    },
  };
  const actx = {
    get: (svc) => (svc === "conversation" ? (overrides.noConversation ? undefined : conversation) : undefined),
  };
  const ctx = {
    sessions: {
      scope: (id) => {
        if (overrides.scopeThrows) throw new Error(overrides.scopeThrows);
        if (overrides.noScope) return undefined;
        return actx;
      },
    },
  };
  return { ctx, calls };
}

test("正常路径：scope → get('conversation') → input.for → addFiles，ref 是 mention 文本", () => {
  const m = loadClient();
  const { ctx, calls } = makeCtx();
  m.__test.setPluginCtx(ctx);

  const out = m.__test.insertFileChips("sid-1", [
    { relPath: "_微信转发/聊天记录.zip", name: "聊天记录.zip" },
  ]);

  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].refs, [{
    source: "reference",
    ref: "@_微信转发/聊天记录.zip",
    label: "聊天记录.zip",
    appearance: "file",
    clipboardText: "@_微信转发/聊天记录.zip",
  }]);
  assert.deepEqual(calls[0].ids, [], "纯引用不占附件槽，ids 传空数组");
});

test("含空格的路径在 ref 里加引号", () => {
  const m = loadClient();
  const { ctx, calls } = makeCtx();
  m.__test.setPluginCtx(ctx);

  m.__test.insertFileChips("sid-1", [{ relPath: "_微信转发/聊天 记录.zip", name: "x.zip" }]);
  assert.equal(calls[0].refs[0].ref, '@"_微信转发/聊天 记录.zip"');
});

test("拿不到 scope → no-composer（浮层据此提示「输入框没就绪」）", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ noScope: true });
  m.__test.setPluginCtx(ctx);
  assert.deepEqual(m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]),
    { ok: false, reason: "no-composer" });
});

test("scope 抛错 → scope-error（不吞异常，带原文）", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ scopeThrows: "boom" });
  m.__test.setPluginCtx(ctx);
  const out = m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]);
  assert.equal(out.ok, false);
  assert.match(out.reason, /^scope-error:boom$/);
});

test("conversation 服务缺失 → no-composer", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ noConversation: true });
  m.__test.setPluginCtx(ctx);
  assert.deepEqual(m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]),
    { ok: false, reason: "no-composer" });
});

test("shell 没有 addFiles → no-insert-api", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ noShell: true });
  m.__test.setPluginCtx(ctx);
  assert.deepEqual(m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]),
    { ok: false, reason: "no-insert-api" });
});

test("input.for 抛错 → input-error", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ forThrows: "nope" });
  m.__test.setPluginCtx(ctx);
  const out = m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]);
  assert.match(out.reason, /^input-error:nope$/);
});

test("addFiles 返回 false（会话忙/被锁）→ insert-rejected", () => {
  const m = loadClient();
  const { ctx } = makeCtx({ addFilesReturns: false });
  m.__test.setPluginCtx(ctx);
  assert.deepEqual(m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]),
    { ok: false, reason: "insert-rejected" });
});

test("文件清单为空 → no-files，不去调 addFiles", () => {
  const m = loadClient();
  const { ctx, calls } = makeCtx();
  m.__test.setPluginCtx(ctx);
  assert.deepEqual(m.__test.insertFileChips("sid-1", []), { ok: false, reason: "no-files" });
  assert.equal(calls.length, 0);
});

test("没有 pluginCtx → no-plugin-ctx（apply 没跑过的兜底）", () => {
  const m = loadClient();
  assert.deepEqual(m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]),
    { ok: false, reason: "no-plugin-ctx" });
});

test("apply() 会把 ctx 存进 pluginCtx，供浮层投递时取用", () => {
  const m = loadClient();
  const { ctx, calls } = makeCtx();
  const registered = [];
  const fakeCtx = {
    ...ctx,
    slots: {
      inject: (slot, fn) => fn(),
      register: (def, comp) => { registered.push({ def, comp }); },
    },
  };
  m.apply(fakeCtx);
  const names = registered.map((r) => r.def.name).sort();
  assert.deepEqual(
    names,
    ["plugins.row.config", "shell.overlay", "sidebar.right.tab.document.unpreviewable"],
    "三个槽位：插件设置页 + 投递浮层 + 右栏预览，不再注册 dock 桥",
  );

  // apply 之后插入链路应当已经可用（不需要任何额外挂载）
  const out = m.__test.insertFileChips("sid-1", [{ relPath: "a.zip", name: "a.zip" }]);
  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 1);
});

test("配置页 key 第一段是自己的包名（本 fork 是独立 bundle，不挂聚合包）", () => {
  // 宿主规则：rowConfigKey(bundle, rowId) = `${bundle}#${rowId}`。
  // 本 fork 作为独立 bundle 安装，bundle 就是自己的包名 dsh-wechat-share。
  assert.ok(
    SRC.includes('key: "dsh-wechat-share#dsh-wechat-share"'),
    "配置 key 应为 dsh-wechat-share#dsh-wechat-share",
  );
  assert.ok(
    !SRC.includes('key: "dsh-plugins-all#dsh-wechat-share"'),
    "不应再用聚合包名当 bundle（那是收编到 dsh-plugins 时的旧写法）",
  );
});
