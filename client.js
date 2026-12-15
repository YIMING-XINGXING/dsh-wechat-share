/**
 * dsh-wechat-share client half — shell.overlay delivery picker.
 *
 * Authored directly in the DSH client module format (window.__ModuleLoader__),
 * the same delivery shape as dsh-wechat's prebuilt client bundle: the host-side
 * client-modules service serves this file at /plugins/dsh-wechat-share/client.js
 * and the browser kernel loads it. Communicates with the host through the
 * plugin's own HTTP API (/wxshare/api/*) registered on the GUI webserver —
 * no @deepseek-ai imports at runtime.
 *
 * Behavior: 2s polling of GET /wxshare/api/state (paused while the document
 * is hidden); when a Ready batch is pending a full-screen mask card appears:
 * batch summary, workspace→session two-level radio list (default = most
 * recently active session), 投递/忽略 actions. Success auto-closes after 1.5s;
 * failure shows code+message and keeps the batch for retry.
 */
window.__ModuleLoader__.load({
	id: "dsh-wechat-share",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		const createElement = react.createElement;
		const { useState, useEffect, useRef } = react;

		// sessions / conversation 两个服务是「投递后在输入框插引用卡片」要用的：
		//   pluginCtx.sessions.scope(sessionId) → actx
		//   actx.get('conversation').input.for(actx) → InputShell（含 addFiles）
		// 少声明任何一个，运行时 ctx.get() 都会拿到 undefined，卡片插不进去。
		const inject = ["slots", "sessions", "conversation"];

		// apply(ctx) 存下来的插件上下文，供浮层在投递时按 sessionId 现取输入框。
		// 浮层挂在 shell.overlay（root 作用域），拿不到自己会话的 actx，
		// 只能靠这个模块级引用 + 运行时 sessions.scope() 解析。
		let pluginCtx = null;

		/**
		 * 生成本机文件 mention 文本。
		 * 与宿主 @deepseek-ai/dsh-file-reference 的 formatFileMention 同规则：
		 * 无空白 → `@路径`；含空白 → `@"路径"`（引号不成对是宿主原样行为）。
		 * 路径里出现控制字符或双引号时无法表达，返回 null 由调用方拒绝。
		 */
		function formatFileMention(relPath) {
			const path = String(relPath || "").replace(/\\/g, "/");
			if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return null;
			if (!/\s/u.test(path)) return `@${path}`;
			return `@"${path}"`;
		}

		// Component-local styles. Theme via --dsw-alias-* tokens (fallbacks
		// inline); class names wxshare- prefixed.
		const css = `
.wxshare-mask{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);backdrop-filter:blur(2px)}
.wxshare-card{width:min(520px,92vw);max-height:84vh;overflow:auto;border:1px solid var(--dsw-alias-border,#444);border-radius:14px;background:var(--dsw-alias-surface,#1e1e1e);color:var(--dsw-alias-text,#eee);padding:18px 20px;display:flex;flex-direction:column;gap:12px;box-shadow:0 12px 40px rgba(0,0,0,.5)}
.wxshare-title{font-weight:600;font-size:15px}
.wxshare-batch{display:flex;flex-direction:column;gap:4px;border:1px solid var(--dsw-alias-border,#444);border-radius:10px;padding:10px 12px}
.wxshare-item{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wxshare-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#999);margin-top:4px}
.wxshare-list{display:flex;flex-direction:column;gap:8px;max-height:34vh;overflow:auto;padding:2px}
.wxshare-ws{display:flex;flex-direction:column;gap:4px}
.wxshare-ws-head{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#999);text-transform:uppercase;letter-spacing:.04em}
.wxshare-sess{display:flex;align-items:center;gap:8px;font-size:13px;padding:4px 8px;border-radius:8px;cursor:pointer}
.wxshare-sess:hover{background:rgba(128,128,128,.12)}
.wxshare-sess input{margin:0}
.wxshare-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:4px}
.wxshare-btn{cursor:pointer;font-size:13px;padding:7px 16px;border-radius:9px;border:1px solid var(--dsw-alias-border,#555);background:transparent;color:inherit}
.wxshare-btn:hover{background:rgba(128,128,128,.14)}
.wxshare-btn:disabled{opacity:.5;cursor:default}
.wxshare-btn.primary{border-color:transparent;background:var(--dsw-alias-accent,#1f6feb);color:#fff}
.wxshare-btn.primary:hover{filter:brightness(1.1)}
.wxshare-ok{color:var(--dsw-alias-success,#2e7d32);font-size:13px}
.wxshare-err{color:var(--dsw-alias-danger,#c62828);font-size:13px;word-break:break-all}
.wxshare-spin{width:14px;height:14px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;display:inline-block;animation:wxshare-rot .8s linear infinite;vertical-align:-2px;margin-right:6px}
.wxshare-newws{display:flex;align-items:center;gap:8px;padding:4px 8px 8px 30px}
.wxshare-sel{font-size:13px;padding:4px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border,#555);background:var(--dsw-alias-surface,#1e1e1e);color:inherit;max-width:100%}
.wxshare-prev{display:flex;flex-direction:column;gap:10px;padding:12px 14px;box-sizing:border-box;width:100%;height:100%;overflow:auto;text-align:left}
/* 官方「无法预览」空态带 text-align:center（那行提示是居中的），会向下继承；
   上面显式改回左对齐，否则气泡里的文字是居中的（2026-11-19 实测）。 */
.wxshare-prev-head{display:flex;align-items:baseline;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border,#3a3a3a);flex:none}
.wxshare-prev-title{font-weight:600;font-size:14px}
.wxshare-prev-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#999)}
.wxshare-prev-body{display:flex;flex-direction:column;gap:14px;align-items:flex-start}
.wxshare-msg{display:flex;flex-direction:column;gap:5px;align-items:flex-start;width:100%;box-sizing:border-box}
.wxshare-msg-meta{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa0a6);padding-left:2px;letter-spacing:.01em}
.wxshare-msg-mine{align-self:flex-end;align-items:flex-end}
.wxshare-msg-mine .wxshare-bubble{background:var(--dsw-alias-accent,#1f6feb);color:#fff;border-color:transparent}
.wxshare-msg-mine .wxshare-msg-meta{padding-left:0;padding-right:2px}
.wxshare-bubble{font-size:14px;line-height:1.6;padding:7px 11px;border-radius:10px;background:var(--dsw-alias-surface,#242424);border:1px solid var(--dsw-alias-border,#3a3a3a);white-space:pre-wrap;word-break:break-word;max-width:52%;box-sizing:border-box}
.wxshare-thumb{width:auto;height:auto;max-width:240px;max-height:320px;object-fit:contain;border-radius:8px;border:1px solid var(--dsw-alias-border,#3a3a3a);display:block}
.wxshare-prev-status{font-size:12px;color:var(--dsw-alias-label-secondary,#999);padding:6px 0}
.wxshare-prev-err{font-size:12px;color:var(--dsw-alias-danger,#c62828);word-break:break-all;padding:6px 0}
/* 接管官方「无法预览」空态。
   两套并存：:has() 是纯 CSS 兜底（不依赖 JS 时序），data-wxshare-active 由组件打标。
   官方结构是 <div class="empty" data-textpreview-unsupported> 下并列放着
   文件图标、那行"该格式文件暂时无法预览"、以及 unpreviewable 槽位的内容。 */
[data-wxshare-hide]{display:none !important}
[data-textpreview-unsupported]:has(.wxshare-prev) > *:not(:has(.wxshare-prev)){display:none !important}
[data-textpreview-unsupported]:has(.wxshare-prev),
[data-textpreview-unsupported][data-wxshare-active]{align-items:stretch !important;justify-content:flex-start !important;gap:0 !important;padding:0 !important;overflow:auto !important}
.wxshare-cfg{display:flex;flex-direction:column;gap:16px;padding:6px 0;max-width:560px}
.wxshare-cfg-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.wxshare-cfg-label{font-size:13px;min-width:190px}
.wxshare-cfg-input-wide{width:200px} .wxshare-cfg-input{width:96px;font-size:13px;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border,#555);background:var(--dsw-alias-surface,#1e1e1e);color:inherit}
.wxshare-cfg-hint{font-size:12px;color:var(--dsw-alias-label-secondary,#999);line-height:1.6}
.wxshare-cfg-ok{font-size:12px;color:var(--dsw-alias-success,#2e7d32)}
.wxshare-cfg-err{font-size:12px;color:var(--dsw-alias-danger,#c62828)}
@keyframes wxshare-rot{to{transform:rotate(360deg)}}
`;

		/** Idempotent module-level <style> (dsh-wechat pattern). */
		function ensureStyles() {
			let tag = document.querySelector('style[data-plugin-css="dsh-wechat-share/overlay"]');
			if (!tag) {
				tag = document.createElement("style");
				tag.setAttribute("data-plugin-css", "dsh-wechat-share/overlay");
				tag.textContent = css;
				document.head.appendChild(tag);
			} else if (tag.textContent !== css) {
				// 2026-11-18 修 D6：原来命中即 return，永不更新 textContent ——
				// 改样式后热重载/刷新代码，旧标签还在，新 CSS 被直接丢弃，
				// 必须整页刷新才生效，调样式时会误以为「改了没用」。
				tag.textContent = css;
			}
			return tag;
		}

		// Same-origin relative API (the plugin's own webserver routes).
		//
		// 超时分两档（2026-11-18 修 D1）：
		// 原来所有请求统一 5 秒超时，而服务端投递预算是 10 分钟。真实微信合并转发
		// 的 ZIP 常含图片/视频（几十 MB），上传超过 5 秒是常态 —— 于是浏览器第 5 秒
		// 就 abort，界面显示「投递失败」，而服务端仍会把 ZIP 传完、把消息排进会话、
		// 把批次归档。用户以为没投成、再点一次，同一批记录就进会话两遍。
		// 现在：投递（deliver）用长超时（略高于服务端 10 分钟预算），其余轮询保持短超时。
		const TIMEOUT_POLL_MS = 5000;
		const TIMEOUT_DELIVER_MS = 11 * 60_000;
		// 轮询连续失败时给用户看的提示（修 D4）。不带技术术语，直接说清后果与下一步。
		const LABEL_API_UNREACHABLE =
			"微信直转：连不上插件接口（收件箱可能仍有待投递批次，但界面看不到）。请确认 DSH 服务正常，或重启后重试。";
		async function api(pathName, opts = {}) {
			// 🟢8 (review): a hung webserver must not wedge the poll loop —
			// the setTimeout only schedules AFTER the await resolves.
			const res = await fetch(pathName, {
				method: opts.method ?? "GET",
				headers: opts.body ? { "Content-Type": "application/json" } : undefined,
				body: opts.body ? JSON.stringify(opts.body) : undefined,
				signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_POLL_MS),
			});
			return res.json().catch(() => ({}));
		}

		// 把「可能是数字、可能是 ISO 字符串、可能是 null」的时间戳统一折成 epoch 毫秒。
		// 无法识别时返回 -1（排在最后），绝不让类型不一致把比较变成恒 false。
		function toEpochMs(v) {
			if (typeof v === "number" && Number.isFinite(v)) return v;
			if (typeof v === "string" && v !== "") {
				const n = Number(v);
				if (Number.isFinite(n)) return n;
				const t = Date.parse(v);
				if (Number.isFinite(t)) return t;
			}
			return -1;
		}

		function formatSize(bytes) {
			const mb = Number(bytes) / (1024 * 1024);
			return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(Number(bytes) / 1024))} KB`;
		}

		function formatTime(iso) {
			if (!iso) return "";
			const d = new Date(iso);
			if (Number.isNaN(d.getTime())) return String(iso);
			const p = (n) => String(n).padStart(2, "0");
			return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
		}

		// ── 当前打开的会话 ────────────────────────────────────────────────
		//
		// 宿主的 uiWorkspace 服务用一个快照 store 记「主视图选中的会话」
		// （持久化键 dsh.sessions.current，形状 MainSelection { sessionId? }）。
		// 它是 TS 私有字段，读不到就返回空串——调用方据此退回「最近活跃」，
		// 属于安全降级，不会让浮层卡住。
		function currentOpenSessionId() {
			try {
				if (!pluginCtx || typeof pluginCtx.get !== "function") return "";
				const uw = pluginCtx.get("uiWorkspace");
				const snap = uw && uw.selection && typeof uw.selection.getSnapshot === "function"
					? uw.selection.getSnapshot()
					: undefined;
				const id = snap && typeof snap.sessionId === "string" ? snap.sessionId : "";
				return id;
			} catch {
				return "";
			}
		}

		function WxShareOverlay() {
			useEffect(() => {
				ensureStyles();
			}, []);

			const [state, setState] = useState(null); // {ok, pending, workspaces, degraded?}
			const [sel, setSel] = useState(null); // {wsPath, sessionId, sessionTitle}
			const [busy, setBusy] = useState(false);
			const [result, setResult] = useState(null); // {kind:'ok'|'err', text}
			// 轮询连续失败时的可见提示（修 D4）。null = 正常。
			const [pollError, setPollError] = useState(null);
			const timer = useRef(null);
			// Y3 (review): `busy` is state — two same-frame clicks both see
			// busy=false. A ref guard makes the second click a no-op (without
			// it the second POST races the moved batch and overwrites the
			// success result with a transient error).
			const inflight = useRef(false);

			// 2s polling; paused while the document is hidden.
			// 2026-11-18 修 D4：原来是「失败即静默」，三种故障在界面上完全不可区分：
			//   (a) 宿主 webServer 未就绪 → 路由不存在，GET 返回 404 HTML
			//   (b) 返回非 JSON → api() 的 catch 兜成 {}，`{}.ok` 为假 → 直接丢弃
			//   (c) 请求超时
			// 表现都是「浮层永远不弹」，与「今天没人转发」无法区分。用户唯一线索是翻
			// stub.log。现在连续失败达到阈值就把故障写进 state，让浮层给出可见提示。
			useEffect(() => {
				let alive = true;
				let failStreak = 0;
				async function poll() {
					if (!alive) return;
					if (document.visibilityState === "visible") {
						try {
							const s = await api("/wxshare/api/state");
							if (alive && s && s.ok) {
								failStreak = 0;
								setPollError(null);
								setState(s);
							} else if (alive) {
								failStreak++;
								if (failStreak >= 3) setPollError(LABEL_API_UNREACHABLE);
							}
						} catch {
							failStreak++;
							if (alive && failStreak >= 3) setPollError(LABEL_API_UNREACHABLE);
						}
					}
					if (!alive) return;
					if (timer.current) clearTimeout(timer.current);
					timer.current = setTimeout(poll, 2000);
				}
				poll();
				return () => {
					alive = false;
					if (timer.current) clearTimeout(timer.current);
				};
			}, []);

			// 选中项失效校验（2026-11-18 修 D5）：
			// 原来 `sel` 一旦设置就再不复验 —— 用户选中会话 X 后，X 被归档/删除
			// （或切到另一套工作区集合），下一批到达时所有 radio 的 checked 都是 false，
			// 但 sel 非空 ⇒「投递」按钮仍然可点，点下去把不存在的 sessionId 发给宿主，
			// 得到一个 session/not-found 的技术错误。用户看到「没有选中任何项，但按钮亮着」。
			// 修法：每次 state 更新时求交——sel 指向的会话仍在列表里才保留，
			// 「新建对话」则要求 cwd 仍是一个已知工作区。否则清空，让按钮如实变灰。
			useEffect(() => {
				if (!state || !Array.isArray(state.workspaces)) return;
				// 没有待投递批次时清空选中：否则 sel 会一直带着上一次的选择，
				// 下一批到达时「看起来已经选好了」，实际上用户并没有为这一批做过选择。
				if (!Array.isArray(state.pending) || state.pending.length === 0) {
					if (sel) setSel(null);
					return;
				}
				if (!sel) return;
				if (sel.newSession) {
					// 新建对话时 cwd 只需是一个已知工作区；工作区清单含空工作区，
					// 所以优先查 allWorkspaces（否则选中的空工作区会被判失效）。
					const pool = Array.isArray(state.allWorkspaces) && state.allWorkspaces.length > 0
						? state.allWorkspaces
						: (state.workspaces || []);
					const okCwd = pool.some((w) => w.path === sel.cwd);
					if (!okCwd) setSel(null);
					return;
				}
				const stillThere = (state.workspaces || []).some(
					(w) => Array.isArray(w.sessions) && w.sessions.some((s) => s.id === sel.sessionId)
				);
				if (!stillThere) setSel(null);
			}, [state, sel]);

			// 默认选中：优先选界面上正打开的那个会话；拿不到或不在清单里时退回「最近活跃」。
			useEffect(() => {
				if (!state || !Array.isArray(state.pending) || state.pending.length === 0) return;
				if (sel) return;
				const wsList = (state.workspaces || []).filter((w) => Array.isArray(w.sessions) && w.sessions.length > 0);

				// ① 正在看的会话优先
				const openId = currentOpenSessionId();
				if (openId !== "") {
					for (const w of wsList) {
						const hit = (w.sessions || []).find((s) => s.id === openId);
						if (hit) {
							setSel({
								wsPath: w.path,
								sessionId: hit.id,
								sessionTitle: hit.title || hit.id,
								updatedAt: hit.updatedAt,
							});
							return;
						}
					}
				}

				// ② 退回最近活跃
				let best = null;
				for (const w of wsList) {
					for (const s of w.sessions) {
						// 2026-11-18：时间戳统一折成数字再比较。
						// 原来直接 `(s.updatedAt ?? 0) > (best.updatedAt ?? 0)` —— host 现在给的是
						// epoch 毫秒数字，但万一哪天变成 ISO 字符串，字符串与数字比较恒为 false，
						// best 永远是 null ⇒ sel 永不设置 ⇒ 浮层弹出但「投递」永久灰着且无任何提示。
						const t = toEpochMs(s.updatedAt);
						const bt = best ? best._t : -1;
						if (!best || t > bt) {
							best = { wsPath: w.path, sessionId: s.id, sessionTitle: s.title || s.id, updatedAt: s.updatedAt, _t: t };
						}
					}
				}
				if (best) { delete best._t; setSel(best); }
			}, [state]); // eslint-disable-line react-hooks/exhaustive-deps

			// 成功即收起（2026-11-19 定：按完就消失，只有不正常时才留着并给提示）。
			// 只摘掉当前这一批，不做整体 setState(null) —— 那会把这段时间新到的批次
			// 一起抹掉（2026-11-18 修 D3 的教训：卡片闪掉、2 秒后又弹一次）。
			function consumeCurrentBatch() {
				setResult(null);
				setSel(null);
				setState((prev) => {
					if (!prev || !Array.isArray(prev.pending)) return prev;
					const rest = prev.pending.slice(1);
					return rest.length === 0 ? null : { ...prev, pending: rest };
				});
			}

			if (!state || !Array.isArray(state.pending) || state.pending.length === 0) return null;

			const batch = state.pending[0];
			const queued = state.pending.length - 1;
			const workspaces = (state.workspaces || []).filter((w) => Array.isArray(w.sessions) && w.sessions.length > 0);
			// 2026-11-19：两种「没有可选项」要分开说，否则会误导。
			//   registryUnavailable —— 宿主工作区服务读不到（真故障，原提示适用）
			//   allArchived         —— 读到了，但会话全被归档/都是空白会话（不是故障，
			//                          提示应告诉用户「去归档里找或新建对话」）
			// 「新建对话」入口不依赖已有会话，所以这两种情况下它仍然可用，
			// 不能再像以前那样把整个浮层判成 degraded 把按钮一起禁掉。
			const registryUnavailable = state.degraded === "workspaceRegistry";
			const allArchived = !registryUnavailable && workspaces.length === 0;
			const degraded = registryUnavailable;
			// 新建对话可选的工作区：优先用后端返回的全量清单（含没有会话的空工作区），
			// 拿不到时回退到当前可见工作区，保证老版本宿主也能用。
			const newWsList = (Array.isArray(state.allWorkspaces) && state.allWorkspaces.length > 0
				? state.allWorkspaces
				: (state.workspaces || []).filter((w) => w.path));
			const canNewSession = newWsList.length > 0;

			// 投递 = 把 ZIP 放进目标工作区 + 在输入框插一张引用卡片（**不发送**）。
			// 2026-11-19 定：点「投递」后卡片出现在输入框，可以继续打字、
			// 连续投多个，自己决定何时发送 —— 与 WorkBuddy 的体验对齐。
			async function deliver() {
				if (!sel || busy || inflight.current || result?.kind === "ok") return;
				inflight.current = true;
				setBusy(true);
				setResult(null);
				try {
					// 1) 让服务端把 ZIP 搬进工作区，拿回相对路径
					const payload = sel.newSession
						? { batchId: batch.batchId, newSession: true, newSessionCwd: sel.cwd }
						: { batchId: batch.batchId, workspacePath: sel.wsPath };
					const r = await api("/wxshare/api/stage", { method: "POST", body: payload, timeoutMs: TIMEOUT_DELIVER_MS });
					if (!r || !r.ok) {
						setResult({ kind: "err", text: `${r?.code ?? "unknown"}：${r?.message ?? "暂存失败"}` });
						setBusy(false);
						inflight.current = false;
						return;
					}

					// 2) 目标会话：已有会话直接用；新建对话用服务端刚建好的那个
					const targetSessionId = sel.newSession ? r.sessionId : sel.sessionId;

					// 3) 插卡片。新建会话时输入框要等挂载 —— 轮询等一小会儿。
					let ins = insertFileChips(targetSessionId, r.files);
					if (!ins.ok && ins.reason === "no-composer") {
						for (let i = 0; i < 20 && !ins.ok; i++) {
							await new Promise((res) => setTimeout(res, 150));
							ins = insertFileChips(targetSessionId, r.files);
							if (ins.ok || ins.reason !== "no-composer") break;
						}
					}

					if (ins.ok) {
						// 成功：立即收起，不给延时。失败才留 result 显示原因。
						consumeCurrentBatch();
					} else {
						// 卡片插不进去时要说清楚文件在哪，别让人以为丢了
						const where = (r.files || []).map((f) => f.relPath).join("、");
						const hint =
							ins.reason === "no-composer"
								? "这个会话的输入框还没就绪"
								: ins.reason === "insert-rejected"
									? "输入框当前不接受插入（会话可能正在处理上一条消息，或被另一个实例占用）"
									: `插入接口报错（${ins.reason}）`;
						setResult({ kind: "err", text: `文件已放进工作区（${where}），但${hint}，卡片没插上。` });
					}
				} catch (e) {
					setResult({ kind: "err", text: String(e) });
				}
				setBusy(false);
				inflight.current = false;
			}

			async function dismiss() {
				if (busy) return;
				setBusy(true);
				try {
					await api("/wxshare/api/dismiss", { method: "POST", body: { batchId: batch.batchId } });
				} catch {
					/* best effort */
				}
				setBusy(false);
				setResult(null);
				setState(null);
			}

			return createElement(
				"div",
				{ className: "wxshare-mask", role: "dialog", "aria-modal": "true" },
				createElement("div", { className: "wxshare-card" },
					createElement("div", { className: "wxshare-title" }, "微信聊天记录待投递"),
					createElement("div", { className: "wxshare-batch" },
						(batch.items || []).map((it) =>
							createElement("div", { key: it.relativePath, className: "wxshare-item" },
								`${it.name}　${formatSize(it.size)}`)),
						createElement("div", { className: "wxshare-meta" },
							`共 ${formatSize(batch.totalBytes)} · ${formatTime(batch.createdAt)}` +
							(queued > 0 ? ` · 还有 ${queued} 批排队` : ""))),
					degraded
						? createElement("div", { className: "wxshare-err" }, "无法读取会话列表，请打开任意会话后重试")
						: null,
					createElement("div", { className: "wxshare-list" },
						// 「新建对话」入口（2026-11-18 加）：不需要先在界面手动建空会话。
						// 选中后右侧出现工作区下拉，投递时宿主用该工作区路径现建会话。
						createElement("div", { className: "wxshare-ws" },
							createElement("label", { className: "wxshare-sess" },
								createElement("input", {
									type: "radio",
									name: "wxshare-session",
									checked: sel?.newSession === true,
									disabled: busy,
									onChange: () =>
										setSel({
											newSession: true,
											cwd: sel?.cwd || newWsList[0]?.path || "",
											wsPath: newWsList[0]?.path || "",
											sessionTitle: "新建对话",
										}),
								}),
								" ＋ 新建对话")),
						sel?.newSession === true
							? createElement("div", { className: "wxshare-newws" },
								createElement("span", { className: "wxshare-meta" }, "工作区："),
								createElement("select", {
									className: "wxshare-sel",
									disabled: busy,
									value: sel.cwd || "",
									onChange: (e) => setSel({ ...sel, cwd: e.target.value }),
								},
									// 用 allWorkspaces：新建对话不受「该工作区有没有会话」限制
									// （空工作区正是新建的好去处）。后端按活跃顺序排好。
									newWsList.map((w) =>
										createElement("option", { key: w.path, value: w.path },
											`${w.title || w.path}`))),
							)
							: null,
						workspaces.map((w) =>
							createElement("div", { key: w.path, className: "wxshare-ws" },
								createElement("div", { className: "wxshare-ws-head" }, w.title || w.path),
								w.sessions.map((s) =>
									createElement("label", { key: s.id, className: "wxshare-sess" },
										createElement("input", {
											type: "radio",
											name: "wxshare-session",
											checked: sel?.sessionId === s.id,
											disabled: busy,
											onChange: () => setSel({ wsPath: w.path, sessionId: s.id, sessionTitle: s.title || s.id }),
										}),
										` ${s.title || s.id}`))))),
					result
						? createElement("div", { className: result.kind === "ok" ? "wxshare-ok" : "wxshare-err" }, result.text)
						: null,
					createElement("div", { className: "wxshare-actions" },
						createElement("button", {
							type: "button",
							className: "wxshare-btn primary",
							disabled: busy || !sel || degraded || result?.kind === "ok",
							onClick: deliver,
						}, busy ? createElement("span", { className: "wxshare-spin" }) : null, busy ? " 投递中…" : " 投递"),
						createElement("button", {
							type: "button",
							className: "wxshare-btn",
							disabled: busy,
							onClick: dismiss,
						}, "忽略"))),
			);
		}

		// ── 输入框引用卡片 ───────────────────────────────────────────────
		//
		// 预期效果：点「投递」后不直接发送，而是在输入框里出现一张引用卡片，
		// 可以继续打字、连续投多个。
		//
		// 宿主插入引用的入口（conversation-queue-dock / ui-commands）：
		//   const actx = ctx.sessions.scope(sessionId)
		//   const conversation = actx.get('conversation')
		//   const shell = conversation.input.for(actx)
		//   shell.addFiles([{ source, ref, label, appearance, clipboardText }], [])
		//
		// 2026-11-19 第一版这里写错过：注册 conversation.input.dock 桥、想从组件
		// props 里取 inputActions。dock 槽位不提供 inputActions（官方 dock 是用
		// register 的 inject: sessionId => ({...}) 自己解析服务），桥永远登记不上，
		// 投递必然报「输入框没就绪」——而 ZIP 其实已经进了工作区。
		//
		// ref 也不是 dsh-resource 地址，而是 mention 文本 `@相对路径`。

		// ── 右栏预览：点开微信转发 ZIP 时，把「无法预览」换成聊天气泡 ──────
		//
		// 挂 sidebar.right.tab.document.unpreviewable：点文件卡片会打开右侧文档预览，
		// ZIP 不在可预览类型里，就落到这条槽位。props 里带 absolutePath —— 依据是宿主
		// 的 FileOpenTargetProps 从 OpenPathActionProps 里 Pick 了 'absolutePath'，
		// 而 document.actions 与 unpreviewable 共用那份 props。
		//
		// 只接管 _微信转发 目录下的 .zip；别的文件 return null，把位置还给官方的
		// 「用其他应用打开」按钮。
		const ZIP_TARGET_RE = /[\\/]_微信转发[\\/][^\\/]+\.zip$/iu;

		function shortAt(at) {
			const m = /^(\d{4})年(\d{1,2})月(\d{1,2})日\s+(.+)$/u.exec(String(at ?? ""));
			if (!m) return String(at ?? "");
			return `${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")} ${m[4]}`;
		}

		function WxShareTranscriptPreview(props) {
			const absolutePath = typeof props?.absolutePath === "string" ? props.absolutePath : "";
			const isTarget = ZIP_TARGET_RE.test(absolutePath);
			const [state, setState] = useState({ phase: "idle" });
			const rootRef = useRef(null);

			useEffect(() => {
				if (!isTarget) return undefined;
				let cancelled = false;
				setState({ phase: "loading" });
				api(`/wxshare/api/preview?zip=${encodeURIComponent(absolutePath)}`, { timeoutMs: 15000 })
					.then((r) => {
						if (cancelled) return;
						if (!r || r.ok !== true) {
							setState({ phase: "error", message: (r && r.message) || "读取失败" });
							return;
						}
						setState({ phase: "ready", data: r });
					})
					.catch((e) => {
						if (!cancelled) setState({ phase: "error", message: String(e) });
					});
				return () => {
					cancelled = true;
				};
			}, [absolutePath, isTarget]);

			// 官方空态把「文件图标 + 该格式文件暂时无法预览 + 打开按钮」与本组件并列摆着，
			// 且外层是居中窄列。接管时把那些同级元素藏掉并解除居中布局，
			// 否则就是半成品：上面挂着一行"无法预览"，内容被挤在中间一条。
			// 只对目标 ZIP 生效 —— 别的文件要原样保留官方空态。
			useEffect(() => {
				if (!isTarget) return undefined;
				const root = rootRef.current;
				const parent = root && root.parentElement;
				if (!parent) return undefined;
				parent.setAttribute("data-wxshare-active", "");
				const hidden = [];
				for (const child of Array.from(parent.children)) {
					if (child === root) continue;
					if (child.contains(root)) continue; // slot 若带包裹层，保住它
					if (child.hasAttribute("data-wxshare-hide")) continue;
					child.setAttribute("data-wxshare-hide", "");
					hidden.push(child);
				}
				return () => {
					parent.removeAttribute("data-wxshare-active");
					for (const el of hidden) el.removeAttribute("data-wxshare-hide");
				};
			}, [isTarget, absolutePath]);

			if (!isTarget) return null;

			const messages = state.phase === "ready" ? state.data.messages || [] : [];
			const mediaNames = state.phase === "ready" ? state.data.media || [] : [];

			const head = createElement(
				"div",
				{ className: "wxshare-prev-head" },
				createElement("span", { className: "wxshare-prev-title" }, "转发内容"),
				state.phase === "ready"
					? createElement(
						"span",
						{ className: "wxshare-prev-meta" },
						`${messages.length} 条消息` + (mediaNames.length > 0 ? ` · ${mediaNames.length} 个媒体` : ""),
					)
					: null,
			);

			let body;
			if (state.phase === "loading" || state.phase === "idle") {
				body = createElement("div", { className: "wxshare-prev-status" }, "正在读取聊天记录…");
			} else if (state.phase === "error") {
				body = createElement("div", { className: "wxshare-prev-err" }, `读不出来：${state.message}`);
			} else if (messages.length === 0) {
				body = createElement("div", { className: "wxshare-prev-status" }, "这个 ZIP 里没有可显示的聊天记录。");
			} else {
				const mediaUrls = new Map();
				for (const name of mediaNames) {
					mediaUrls.set(
						name,
						`/wxshare/api/media?zip=${encodeURIComponent(absolutePath)}&name=${encodeURIComponent(name)}`,
					);
				}
				// 微信导出的昵称前面那个「·」是格式分隔符，不是名字的一部分。
				// 显示时去掉；配置里填的昵称也归一（填「李四」和「·李四」都认）。
				// 注意：模型侧的 first_sender 仍保留原点，对齐 WorkBuddy 的注入格式。
				const normNick = (s) => String(s ?? "").replace(/^[·.\s]+/u, "").trim();
				const myNick = normNick(state.data.myNickname);
				body = createElement(
					"div",
					{ className: "wxshare-prev-body" },
					messages.map((m, i) => {
						const mine = myNick !== "" && normNick(m.sender) === myNick;
						return createElement(
							"div",
							{ className: mine ? "wxshare-msg wxshare-msg-mine" : "wxshare-msg", key: `${i}-${m.at}` },
							createElement("div", { className: "wxshare-msg-meta" }, `${normNick(m.sender)} · ${shortAt(m.at)}`),
							m.kind === "image" && mediaUrls.has(m.mediaName)
								? createElement("img", {
									className: "wxshare-thumb",
									src: mediaUrls.get(m.mediaName),
									alt: m.mediaName,
									loading: "lazy",
								})
								: createElement("div", { className: "wxshare-bubble" }, m.text),
						);
					}),
				);
			}

			return createElement("div", { className: "wxshare-prev", ref: rootRef }, head, body);
		}

		// ── 插件设置页（plugins.row.config）────────────────────────────────
		//
		// 两项可调：解压目录保留小时数、原 ZIP 保留天数。存插件自己的
		// `~/.dsh/wxshare/config.json`，清扫每轮现读 —— 改完下一轮就生效，不用重启。
		// 注册 key 是「包名#行id」；行 id 见 cordis.patch.yml 的 insert.id。
		function WxShareConfigPage(props) {
			const view = props?.view;
			const [cfg, setCfg] = useState({ extractTtlHours: 48, zipTtlDays: 7 });
			const [limits, setLimits] = useState(null);
			const [phase, setPhase] = useState("loading");
			const [saving, setSaving] = useState(false);
			const [msg, setMsg] = useState(null);

			useEffect(() => {
				let cancelled = false;
				api("/wxshare/api/config", { timeoutMs: 15000 })
					.then((r) => {
						if (cancelled) return;
						if (!r || r.ok !== true) {
							setPhase("error");
							setMsg((r && r.message) || "读取失败");
							return;
						}
						setCfg(r.config || {});
						setLimits(r.limits || null);
						setPhase("ready");
					})
					.catch((e) => {
						if (cancelled) return;
						setPhase("error");
						setMsg(String(e));
					});
				return () => {
					cancelled = true;
				};
			}, []);

			async function save() {
				setSaving(true);
				setMsg(null);
				try {
					const body = {
						extractTtlHours: Number(cfg.extractTtlHours),
						zipTtlDays: Number(cfg.zipTtlDays),
						myNickname: String(cfg.myNickname ?? ""),
						relayEnabled: !!cfg.relayEnabled,
						relayHost: String(cfg.relayHost ?? "0.0.0.0"),
						relayPort: Number(cfg.relayPort),
					};
					// token 输入框留空 = 保持原值（后端不回显明文，空值不发以免误清）
					if (cfg.relayToken !== "" && cfg.relayToken != null) body.relayToken = String(cfg.relayToken);
					const r = await api("/wxshare/api/config", {
						method: "POST",
						body,
						timeoutMs: 15000,
					});
					if (r && r.ok === true) {
						// 回显里没有 token 明文：把本地输入框的 token 清掉，
						// 用 relayTokenSet 反映"是否已配置"，避免密码框残留明文。
						const next = { ...(r.config || cfg), relayToken: "" };
						setCfg(next);
						setLimits(r.limits || limits);
						const relayNote = next.relayEnabled
							? "；跨机中转已开启，需重启 DSH 才生效"
							: "；跨机中转未开启";
						setMsg({ ok: true, text: "已保存，下一轮清扫按新值执行" + relayNote });
					} else {
						setMsg({ ok: false, text: `保存失败：${(r && r.message) || "未知错误"}` });
					}
				} catch (e) {
					setMsg({ ok: false, text: `保存失败：${String(e)}` });
				}
				setSaving(false);
			}

			if (view === "summary") {
				const relay = cfg.relayEnabled ? `；跨机中转开（${cfg.relayHost}:${cfg.relayPort}）` : "；跨机中转关";
				return `聊天记录展开与过期清理：解压目录保留 ${cfg.extractTtlHours} 小时、原 ZIP 保留 ${cfg.zipTtlDays} 天${relay}`;
			}

			if (phase === "loading") {
				return createElement("div", { className: "wxshare-cfg" },
					createElement("div", { className: "wxshare-cfg-hint" }, "正在读取配置…"));
			}
			if (phase === "error") {
				return createElement("div", { className: "wxshare-cfg" },
					createElement("div", { className: "wxshare-cfg-err" }, `读不到配置：${msg}`));
			}

			const lim = limits || {
				extractTtlHours: { min: 1, max: 720 },
				zipTtlDays: { min: 1, max: 365 },
				relayPort: { min: 1, max: 65535 },
			};

			return createElement("div", { className: "wxshare-cfg" },
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "解压目录保留"),
					createElement("input", {
						className: "wxshare-cfg-input",
						type: "number",
						min: lim.extractTtlHours.min,
						max: lim.extractTtlHours.max,
						value: String(cfg.extractTtlHours),
						onChange: (e) => setCfg({ ...cfg, extractTtlHours: e.target.value }),
					}),
					createElement("span", { className: "wxshare-cfg-hint" }, "小时")),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "原始 ZIP 保留"),
					createElement("input", {
						className: "wxshare-cfg-input",
						type: "number",
						min: lim.zipTtlDays.min,
						max: lim.zipTtlDays.max,
						value: String(cfg.zipTtlDays),
						onChange: (e) => setCfg({ ...cfg, zipTtlDays: e.target.value }),
					}),
					createElement("span", { className: "wxshare-cfg-hint" }, "天")),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "我的微信昵称"),
					createElement("input", {
						className: "wxshare-cfg-input wxshare-cfg-input-wide",
						type: "text",
						maxLength: 64,
						placeholder: "如：李四",
						value: String(cfg.myNickname ?? ""),
						onChange: (e) => setCfg({ ...cfg, myNickname: e.target.value }),
					}),
					createElement("span", { className: "wxshare-cfg-hint" }, "填了才分左右")),
				createElement("div", { className: "wxshare-cfg-hint" },
					"微信导出的聊天记录里不区分「谁是我」，只有昵称。填上你的昵称后，",
					"预览里你发的靠右、对方的靠左；不填则全部靠左。"),
				createElement("div", { className: "wxshare-cfg-hint" },
					"解压目录是 ZIP 的派生物，过期清掉不损失信息（需要时会从 ZIP 重建）；",
					"原始 ZIP 是唯一原件，清掉后只能重新转发。两者都是移入工作区「回收站」，不会硬删。"),
				// ── 跨机中转分区（1.2.0）──
				createElement("div", { className: "wxshare-cfg-section-title" }, "跨机中转（实验功能）"),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "启用跨机接收"),
					createElement("input", {
						className: "wxshare-cfg-checkbox",
						type: "checkbox",
						checked: !!cfg.relayEnabled,
						onChange: (e) => setCfg({ ...cfg, relayEnabled: e.target.checked }),
					}),
					createElement("span", { className: "wxshare-cfg-hint" }, "默认关，不影响本机微信直转")),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "监听地址"),
					createElement("input", {
						className: "wxshare-cfg-input wxshare-cfg-input-wide",
						type: "text",
						placeholder: "0.0.0.0",
						value: String(cfg.relayHost ?? "0.0.0.0"),
						onChange: (e) => setCfg({ ...cfg, relayHost: e.target.value }),
					})),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "监听端口"),
					createElement("input", {
						className: "wxshare-cfg-input",
						type: "number",
						min: lim.relayPort.min,
						max: lim.relayPort.max,
						value: String(cfg.relayPort ?? 13091),
						onChange: (e) => setCfg({ ...cfg, relayPort: e.target.value }),
					})),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("label", { className: "wxshare-cfg-label" }, "访问令牌"),
					createElement("input", {
						className: "wxshare-cfg-input wxshare-cfg-input-wide",
						type: "password",
						autoComplete: "new-password",
						placeholder: cfg.relayTokenSet ? "已配置（留空表示不改）" : "未配置，启用前必填",
						value: String(cfg.relayToken ?? ""),
						onChange: (e) => setCfg({ ...cfg, relayToken: e.target.value }),
					})),
				createElement("div", { className: "wxshare-cfg-hint" },
					"开启后，另一台机器的微信分享程序可把聊天记录 ZIP 传到这个地址；令牌为空时拒绝一切请求。",
					"这是插件自带的独立监听（非 DSH 网页端口），改动需重启 DSH 才生效。令牌不会显示在界面或日志里。"),
				createElement("div", { className: "wxshare-cfg-row" },
					createElement("button", {
						type: "button",
						className: "wxshare-btn primary",
						disabled: saving,
						onClick: save,
					}, saving ? "保存中…" : "保存"),
					msg !== null
						? createElement("span", { className: msg.ok ? "wxshare-cfg-ok" : "wxshare-cfg-err" }, msg.text)
						: null));
		}

		function errText(e) {
			return String(e && e.message ? e.message : e);
		}

		// 把文件引用插进指定会话的输入框（不发送）。
		// 返回 {ok:true} / {ok:false, reason}
		function insertFileChips(sessionId, files) {
			if (!sessionId) return { ok: false, reason: "no-session" };
			if (!pluginCtx) return { ok: false, reason: "no-plugin-ctx" };

			let actx;
			try {
				actx = pluginCtx.sessions.scope(sessionId);
			} catch (e) {
				return { ok: false, reason: `scope-error:${errText(e)}` };
			}
			if (!actx) return { ok: false, reason: "no-composer" };

			const conversation = actx.get("conversation");
			if (!conversation || !conversation.input || typeof conversation.input.for !== "function") {
				return { ok: false, reason: "no-composer" };
			}

			let shell;
			try {
				shell = conversation.input.for(actx);
			} catch (e) {
				return { ok: false, reason: `input-error:${errText(e)}` };
			}
			if (!shell || typeof shell.addFiles !== "function") {
				return { ok: false, reason: "no-insert-api" };
			}

			const refs = [];
			for (const f of files || []) {
				const mention = formatFileMention(f.relPath);
				if (!mention) return { ok: false, reason: `bad-path:${f.relPath}` };
				refs.push({
					source: "reference",
					ref: mention,
					label: f.name,
					appearance: "file",
					clipboardText: mention,
				});
			}
			if (refs.length === 0) return { ok: false, reason: "no-files" };

			try {
				// 第二个参数是附件 id 列表；纯文本引用不占附件槽，传空数组。
				const ok = shell.addFiles(refs, []);
				return ok === false ? { ok: false, reason: "insert-rejected" } : { ok: true };
			} catch (e) {
				return { ok: false, reason: `insert-error:${errText(e)}` };
			}
		}

		function apply(ctx) {
			// Park the registration on the plugin's fiber (dsh-wechat pattern):
			// slots.inject returns a disposer; ctx.effect owns it so unload
			// unregisters cleanly.
			// 存下插件上下文：浮层投递时要靠它按 sessionId 现取输入框
			// （见 insertFileChips）。浮层是 root 作用域，本身拿不到会话 actx。
			pluginCtx = ctx;

			const register = () => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "wxshare",
				order: 10,
				label: "微信直转",
			}, WxShareOverlay));
			if (ctx.effect) ctx.effect(register);
			else register();

			// 插件设置页：在插件管理里给这一行一个「配置」入口。
			// key 的规则是 rowConfigKey(bundle, rowId) = `${bundle}#${rowId}`。
			// 这个 fork 是独立 bundle，包自己就是 bundle，不挂 dsh-plugins-all 聚合包，
			// 所以第一段用自己的包名 dsh-wechat-share（挂在聚合包下时才用聚合包名）。
			const registerConfigPage = () => ctx.slots.inject("plugins.row.config", () =>
				ctx.slots.register({
					name: "plugins.row.config",
					key: "dsh-wechat-share#dsh-wechat-share",
					order: 900,
				}, WxShareConfigPage));
			if (ctx.effect) ctx.effect(registerConfigPage);
			else registerConfigPage();

			// 右栏「这种文件没法预览」的位置：微信转发的 ZIP 在这里画聊天气泡。
			// 不是我们的 ZIP 时组件返回 null，官方「用其他应用打开」照常显示。
			const registerPreview = () => ctx.slots.inject("sidebar.right.tab.document.unpreviewable", () =>
				ctx.slots.register({
					name: "sidebar.right.tab.document.unpreviewable",
					id: "wxshare-transcript",
					order: 900,
				}, WxShareTranscriptPreview));
			if (ctx.effect) ctx.effect(registerPreview);
			else registerPreview();
		}

		exports.apply = apply;
		exports.inject = inject;
		// 测试钩子：浮层组件依赖 React 渲染，单测没法轻量点按钮，
		// 只能直接驱动插入逻辑本身。运行时宿主不读这些字段。
		exports.__test = {
			insertFileChips,
			formatFileMention,
			setPluginCtx: (c) => { pluginCtx = c; },
		};
		return module.exports;
	},
});
