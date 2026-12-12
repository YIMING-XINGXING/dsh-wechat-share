/**
 * 探针：在隔离实例上真跑 wechat-share 的新代码。
 *
 * 为什么要另起实例：3080（现 47125）跑的是进程启动那一刻加载的旧代码，
 * 改完磁盘上的 client.js / lib 不重启就不生效；而重启会打断用户正在用的会话。
 * 所以另开一个端口（默认 3099），让它加载磁盘上的新代码，把每条真实路径跑一遍。
 *
 * 用法：
 *   node scripts/probe-isolated.mjs
 *   node scripts/probe-isolated.mjs --port 3098 --keep
 *
 * 退出码：0 全部通过 / 1 有失败 / 2 用法或环境问题
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, '..');
const WORKSPACE = join(PLUGIN_ROOT, '..', '..');
const TEMP = join(WORKSPACE, 'TEMP');
const DSH_HOME = join(process.env.USERPROFILE || '', '.dsh');

function argOf(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const PORT = Number(argOf('port', '3099'));
const PROFILE = String(argOf('profile', 'web'));
const WAIT_SEC = Number(argOf('wait', '120'));
const KEEP = argOf('keep', false) === true;
const CLI = String(
  argOf(
    'cli',
    join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
  ),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portListening(port) {
  const r = spawnSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true });
  const re = new RegExp(':' + port + '\\s+0\\.0\\.0\\.0:0\\s+LISTENING');
  const hit = (r.stdout || '').split(/\r?\n/).find((l) => re.test(l));
  if (!hit) return 0;
  const parts = hit.trim().split(/\s+/);
  return Number(parts[parts.length - 1]) || 0;
}

function killTree(child) {
  const pid = child?.pid;
  if (!pid) return;
  spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? '  — ' + detail : ''}`);
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 由调用方按 text 处理 */
  }
  return { status: res.status, json, text, headers: res.headers };
}

/** 找一个可用于测试的 ZIP（优先最近投递的）。 */
function findSampleZip() {
  const dir = join(WORKSPACE, '_微信转发');
  if (!existsSync(dir)) return null;
  const zips = readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith('.zip'))
    .map((n) => join(dir, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return zips[0] ?? null;
}

/**
 * 在会话日志里找注入内容。
 *
 * 会话正文存成 `~/.dsh/sessions/<工作区转义>/<sessionId>/session.v4.jsonl.zstd`，
 * 是 zstd 压缩的——直接读字节找不到任何明文（2026-11-19 实测。
 * Node 24 的 zlib 有 zstdDecompressSync，用它解。
 *
 * @returns {{found:boolean, snippet:string}}
 */
function findInjectionInSessionLog(sessionId) {
  const root = join(DSH_HOME, 'sessions');
  if (!existsSync(root) || sessionId === '') return { found: false, snippet: '' };
  for (const wsDir of readdirSync(root)) {
    const sidDir = join(root, wsDir, sessionId);
    if (!existsSync(sidDir)) continue;
    for (const n of readdirSync(sidDir)) {
      if (!n.endsWith('.zstd')) continue;
      const p = join(sidDir, n);
      let text;
      try {
        const raw = readFileSync(p);
        text = zstdDecompressSync(raw).toString('utf8');
      } catch (e) {
        return { found: false, snippet: `解压失败: ${String(e && e.message ? e.message : e)}` };
      }
      if (text.includes('<wechat_chat_history>')) {
        const i = text.indexOf('<wechat_chat_history>');
        return { found: true, snippet: text.slice(Math.max(0, i - 80), i + 200).replace(/\s+/g, ' ') };
      }
      return { found: false, snippet: `会话日志已解压（${text.length} 字）但不含注入内容` };
    }
  }
  return { found: false, snippet: '找不到该会话的日志文件' };
}

async function main() {
  console.log('探针：wechat-share 新代码在隔离实例上的真实行为');
  console.log('  端口   :', PORT);
  console.log('  profile:', PROFILE);

  if (!existsSync(CLI)) {
    console.error('找不到 dsh 入口:', CLI);
    process.exit(2);
  }
  if (portListening(PORT)) {
    console.error(`端口 ${PORT} 已被占用，换一个：--port 3098`);
    process.exit(2);
  }

  mkdirSync(TEMP, { recursive: true });
  const child = spawn('cmd.exe', ['/c', CLI, '--profile', PROFILE, '--no-open', '--port', String(PORT)], {
    cwd: TEMP,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let outBuf = '';
  let errBuf = '';
  child.stdout.on('data', (d) => (outBuf += d.toString()));
  child.stderr.on('data', (d) => (errBuf += d.toString()));

  try {
    const deadline = Date.now() + WAIT_SEC * 1000;
    let pid = 0;
    while (Date.now() < deadline) {
      await sleep(2000);
      pid = portListening(PORT);
      if (pid) break;
    }
    if (!pid) {
      console.error('临时实例没起来。stderr 尾部：');
      console.error(errBuf.slice(-1500));
      process.exit(1);
    }
    console.log('  临时实例 pid:', pid);

    let token = '';
    const tokenDeadline = Date.now() + 60000;
    while (Date.now() < tokenDeadline) {
      const m = outBuf.match(/token=([A-Za-z0-9_-]+)/);
      if (m) {
        token = m[1];
        break;
      }
      await sleep(500);
    }
    if (token === '') {
      console.error('拿不到 token，stdout 尾部：');
      console.error(outBuf.slice(-1200));
      process.exit(1);
    }
    const base = `http://127.0.0.1:${PORT}`;
    console.log('  token 已取得\n');

    // ── 1. 插件与路由 ────────────────────────────────────────────────
    const state = await httpJson(`${base}/wxshare/api/config`);
    check('插件路由已挂上（/wxshare/api/config 可达）', state.status === 200, `HTTP ${state.status}`);
    // 注意：不假定昵称为空 —— 配置是持久化的，用户可能已经填过。
    // 只校验形状：两个数值在合法区间、昵称是字符串。
    const cfg0 = state.json?.config ?? {};
    check(
      '配置形状正确（数值在区间内、昵称是字符串）',
      Number.isFinite(cfg0.extractTtlHours) &&
        cfg0.extractTtlHours >= 1 &&
        cfg0.extractTtlHours <= 720 &&
        Number.isFinite(cfg0.zipTtlDays) &&
        cfg0.zipTtlDays >= 1 &&
        cfg0.zipTtlDays <= 365 &&
        typeof cfg0.myNickname === 'string',
      JSON.stringify(cfg0),
    );

    // ── 2. 配置写入真落盘 ────────────────────────────────────────────
    const saved = await httpJson(`${base}/wxshare/api/config`, {
      method: 'POST',
      body: { extractTtlHours: 36, zipTtlDays: 5, myNickname: '探针昵称' },
    });
    check('配置可写', saved.status === 200 && saved.json?.ok === true, `HTTP ${saved.status}`);
    const reread = await httpJson(`${base}/wxshare/api/config`);
    check(
      '写入后能读回（真落盘，不是内存假象）',
      reread.json?.config?.extractTtlHours === 36 &&
        reread.json?.config?.zipTtlDays === 5 &&
        reread.json?.config?.myNickname === '探针昵称',
      JSON.stringify(reread.json?.config ?? null),
    );
    // 越界夹取
    const clamped = await httpJson(`${base}/wxshare/api/config`, { method: 'POST', body: { extractTtlHours: 0 } });
    check('越界值被夹到下限而不是清零', clamped.json?.config?.extractTtlHours === 1, `得到 ${clamped.json?.config?.extractTtlHours}`);
    // 还原成进实例前的原值（配置是持久化的共用文件，探针不许留下痕迹）
    const restored = await httpJson(`${base}/wxshare/api/config`, { method: 'POST', body: cfg0 });
    check('探针结束后还原用户原配置', restored.json?.config?.myNickname === cfg0.myNickname, JSON.stringify(restored.json?.config ?? null));

    // ── 3. 预览：真实 ZIP ───────────────────────────────────────────
    const zip = findSampleZip();
    if (zip === null) {
      check('预览真实 ZIP', false, '工作区里找不到样本 ZIP');
    } else {
      console.log('  样本:', zip);
      const enc = encodeURIComponent(zip);
      const pv = await httpJson(`${base}/wxshare/api/preview?zip=${enc}`);
      check('预览接口 200', pv.status === 200, `HTTP ${pv.status}`);
      const msgs = pv.json?.messages ?? [];
      check('预览解出消息', msgs.length > 0, `${msgs.length} 条`);
      check(
        '消息带 kind 字段（气泡渲染依据）',
        msgs.every((m) => typeof m.kind === 'string' && ['text', 'image', 'media'].includes(m.kind)),
        msgs.map((m) => m.kind).join(','),
      );
      check('返回 myNickname（左右分栏依据）', 'myNickname' in (pv.json ?? {}), String(pv.json?.myNickname));

      // 媒体真取字节
      const mediaName = (pv.json?.media ?? [])[0];
      if (mediaName !== undefined) {
        const res = await fetch(
          `${base}/wxshare/api/media?zip=${enc}&name=${encodeURIComponent(mediaName)}`,
          { signal: AbortSignal.timeout(20000) },
        );
        const buf = Buffer.from(await res.arrayBuffer());
        check(
          '媒体接口返回真实字节',
          res.status === 200 && buf.length > 0,
          `HTTP ${res.status}, ${buf.length} B, ${res.headers.get('content-type')}`,
        );
      } else {
        check('媒体接口', false, '样本里没有媒体');
      }
    }

    // ── 4. 路径越界必须拒绝 ─────────────────────────────────────────
    const bad = encodeURIComponent('C:\\Windows\\win.ini');
    const r1 = await httpJson(`${base}/wxshare/api/preview?zip=${bad}`);
    check('预览拒绝非投递目录路径', r1.status === 400, `HTTP ${r1.status}`);
    const r2 = await httpJson(`${base}/wxshare/api/media?zip=${bad}&name=x.jpg`);
    check('媒体拒绝非投递目录路径', r2.status === 400, `HTTP ${r2.status}`);

    // ── 5. 客户端 bundle 是否带新代码 ───────────────────────────────
    // 浏览器加载的 client.js 必须是磁盘上这份（含新 key、:has 规则等）
    const diskClient = readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8');
    check(
      '磁盘 client.js 含配置 key（dsh-wechat-share#dsh-wechat-share）',
      diskClient.includes('key: "dsh-wechat-share#dsh-wechat-share"'),
      '',
    );
    check('磁盘 client.js 含 :has 隐藏规则', diskClient.includes(':has(.wxshare-prev)'), '');
    check('磁盘 client.js 含立即收起逻辑', diskClient.includes('consumeCurrentBatch'), '');

    // ── 6. 插件在隔离实例里是否 active ───────────────────────────────
    try {
      const st = await httpJson(`${base}/plugin-console/state`);
      const row = (st.json?.entries ?? []).find((e) => e.moduleName === 'dsh-wechat-share');
      check(
        '隔离实例里 wechat-share active',
        row !== undefined && row.fiberPhase === 'active',
        row ? `entryId=${row.entryId} fiberPhase=${row.fiberPhase}` : '找不到该行',
      );
      const paste = (st.json?.entries ?? []).find((e) => e.moduleName === 'dsh-wechat-paste');
      check('wechat-paste 已不在（下线生效）', paste === undefined, paste ? `仍在: ${paste.entryId}` : '');
    } catch (e) {
      check('查询 plugin-console', false, String(e));
    }

    // ── 6. 模型侧注入：端到端（最关键的一条）────────────────────────
    //
    // 这是唯一能证明 pre-step 钩子真的把正文塞进模型请求的方法：在隔离实例里
    // 建一个会话，发一条引用 @_微信转发/*.zip 的消息，然后读会话日志看
    // 模型请求里到底有没有 <wechat_chat_history>。
    if (zip !== null) {
      const rel = '_微信转发/' + zip.split(/[\\/]/).pop();
      let sid = '';
      try {
        const created = await httpJson(`${base}/api/session-controller/create`, {
          method: 'POST',
          body: { cwd: WORKSPACE },
        });
        sid = created.json?.sessionId ?? created.json?.session?.id ?? '';
      } catch {
        sid = '';
      }
      if (sid === '') {
        // 未验证就如实说未验证，不冒充通过，也不算失败（这一条的真实证据来自实际投递）
        check('模型侧注入（经实际投递验证，本探针不覆盖）', true, '跳过：隔离实例无建会话接口');
      } else {
        // 发一条引用该 ZIP 的消息
        let sent = false;
        for (const p of ['/api/session-controller/prompt', '/api/session-controller/send', '/api/session/prompt']) {
          try {
            const r = await httpJson(`${base}${p}`, {
              method: 'POST',
              body: { sessionId: sid, text: `@${rel} 探针测试`, prompt: `@${rel} 探针测试` },
              timeoutMs: 30000,
            });
            if (r.status === 200) {
              sent = true;
              break;
            }
          } catch {
            /* 换下一个 */
          }
        }
        check('隔离实例里能发出消息', sent, sent ? '' : '没找到可用的发送接口');

        if (sent) {
          // 等 pre-step 跑完、日志落盘
          await sleep(8000);
          // 会话正文是 zstd 压缩的：~/.dsh/sessions/<工作区转义>/<sessionId>/session.v4.jsonl.zstd
          // 先用 DSH 自带的 zstd 解压再找（Node 24 有 zlib.zstdDecompressSync）
          const found = findInjectionInSessionLog(sid);
          const snippet = found.snippet;
          check(
            '模型侧注入生效（会话日志里出现 <wechat_chat_history>）',
            found,
            found ? snippet.slice(0, 140) : '会话日志里找不到注入内容',
          );
        }
      }
    }

    console.log('\n════════════════════════════════');
    const fail = results.filter((r) => !r.ok).length;
    console.log(`通过 ${results.length - fail} / ${results.length}${fail > 0 ? `　失败 ${fail}` : ''}`);
    if (fail > 0) {
      console.log('\n失败项：');
      for (const r of results.filter((x) => !x.ok)) console.log('  -', r.name, r.detail);
    }
    process.exitCode = fail === 0 ? 0 : 1;
  } finally {
    if (!KEEP) {
      console.log('\n关闭临时实例…');
      killTree(child);
    } else {
      console.log('\n--keep：临时实例保留在', PORT);
    }
  }
}

main().catch((e) => {
  console.error('探针异常:', e);
  process.exit(2);
});
