#!/usr/bin/env node
// ============================================================================
// Stage 2.2-R — Edge 语音资源共享架构验证实验驱动（实验代码，非产品代码）
//
// 回答的问题（见 REPORT.md）：
//   A Edge 全新启动，普通 Tab 打开 ClipRead → 基准能否朗读
//   B 普通网站朗读后暂停 → 打开 ClipRead Tab → 暂停是否影响
//   C 普通网站正在朗读（不暂停）→ 切到 ClipRead → 是否竞争
//   D 普通网站暂停 → 切回普通 Tab → 再切 ClipRead → 能否恢复
//   E 同一 Edge 实例两个 ClipRead Tab → 是否只有一个稳定朗读
//   F 两个独立 Edge 进程（普通网站 vs ClipRead）→ 对照
//   G 关闭普通网站朗读 → ClipRead 重试 → 资源是否释放
//
// 约束：不修改 app/host/**、app/web/**、Stage 1 冻结区；无自动朗读逻辑。
//
// 用法：node drive.mjs [A,B,C,...]   （默认全部）
// 证据：evidence/<字母>.json、evidence/summary.json、evidence/run.log
// ============================================================================
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const EV = path.join(DIR, 'evidence');
const RUNLOG = path.join(EV, 'run.log');

const P1 = path.join(process.env.LOCALAPPDATA, 'ClipRead', 'EdgeProfile');          // 实例1（已验证有在线语音）
const P2 = path.join(process.env.LOCALAPPDATA, 'ClipRead', 'stage22r-p2');          // 实例2（P1 的副本）
const LAB_PORT = 8931;
const CDP1 = 9331, CDP2 = 9332;

const SHORT = '语音连接测试，一二三。';
const SENT = '在安静的午后，阳光透过窗帘洒在桌面上，读者缓缓翻动书页，文字在心中化作声音。';
const LONG = SENT.repeat(7);    // ~266 字 ≈ 60s 朗读（普通网站角色）
const MED = SENT.repeat(2);     // ~76 字（E 场景 E1 先说）

function log(...a) {
  const line = a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  fs.appendFileSync(RUNLOG, `[${new Date().toISOString()}] ${line}\n`);
  console.log(line);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function probeEdge() {
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
    const f = path.join(base || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(f)) return f;
  }
  throw new Error('msedge.exe not found');
}
const EDGE = probeEdge();

// ---------------------------------------------------------------------------
// PowerShell：进程证据 / 按 profile 清理 / 窗口置顶
// ---------------------------------------------------------------------------
function psJson(cmd) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(out.trim().replace(/^\uFEFF/, ''));
}

function psSnap() {
  const cmd = `
$P1='${P1}'; $P2='${P2}';
$e=@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ForEach-Object {
  $cl=[string]$_.CommandLine; $ours=($cl -and ($cl.Contains($P1) -or $cl.Contains($P2)));
  [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; ours=[bool]$ours;
    kind=$(if($cl -match '--type='){'child'}else{'root'});
    cl=$(if($ours){$cl}else{''}) } });
$h=@(Get-CimInstance Win32_Process -Filter "Name='clipread_host.exe'" | ForEach-Object {
  [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; cl=[string]$_.CommandLine } });
[pscustomobject]@{ at=(Get-Date -Format o); msedge=$e; hosts=$h } | ConvertTo-Json -Depth 6 -Compress`;
  return psJson(cmd);
}

// profile 为空 → 清理两个实验 profile + 残留 host（仅用于整体 setup/收尾）；
// 指定 profile → 只清理该 profile（启动实例2 时绝不能杀掉实例1）
function killByProfiles(profile) {
  const cond = profile
    ? `$_.CommandLine.Contains('${profile}')`
    : `($_.CommandLine.Contains('${P1}') -or $_.CommandLine.Contains('${P2}'))`;
  const cmd = `
Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
  $_.CommandLine -and ${cond} } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };
${profile ? '' : `Get-CimInstance Win32_Process -Filter "Name='clipread_host.exe'" |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };`}
'ok'`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });
}

function rootPidOf(profile) {
  const snap = psSnap();
  const r = (snap.msedge || []).find(m => m.ours && m.kind === 'root' && m.cl && m.cl.includes(profile));
  return r ? r.pid : 0;
}

function raiseWindow(pid) {
  if (!pid) return 'no-pid';
  const cmd = `
Add-Type -Name w -Namespace u -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);';
$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if($p -and $p.MainWindowHandle){ [u.w]::ShowWindow($p.MainWindowHandle,9)|Out-Null; [u.w]::SetForegroundWindow($p.MainWindowHandle)|Out-Null; 'raised' } else { 'no-window' }`;
  try { return execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim(); }
  catch (e) { return 'err:' + e.message; }
}

// ---------------------------------------------------------------------------
// 本地实验静态服务器（普通 http 环境，与产品一致）
// ---------------------------------------------------------------------------
function startLabServer() {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/tts-lab.html';
    const f = path.normalize(path.join(DIR, p)).startsWith(DIR) ? path.join(DIR, p) : null;
    if (!f) { res.writeHead(403); res.end(); return; }
    fs.readFile(f, (e, data) => {
      if (e) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
  srv.listen(LAB_PORT, '127.0.0.1');
  return srv;
}
const labUrl = (role, label) =>
  `http://127.0.0.1:${LAB_PORT}/tts-lab.html?role=${role}&label=${encodeURIComponent(label)}`;

// ---------------------------------------------------------------------------
// Edge 启动 / CDP
// ---------------------------------------------------------------------------
async function httpJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function launchEdge(profile, port) {
  killByProfiles(profile);   // 只清理目标 profile，保留另一个实例
  const child = spawn(EDGE, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-mode',
    '--window-size=1280,900', 'about:blank',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 60; i++) {
    try { return await httpJson(`http://127.0.0.1:${port}/json/version`); }
    catch { await sleep(500); }
  }
  throw new Error(`Edge debug port ${port} not ready`);
}

async function connectTarget(port, target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pend = new Map();
  let id = 0;
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('cdp ws error for ' + target.url));
  });
  ws.onmessage = m => {
    const msg = JSON.parse(m.data);
    if (msg.id && pend.has(msg.id)) {
      const { res, rej } = pend.get(msg.id);
      pend.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    }
  };
  const send = (method, params = {}, timeoutMs = 20000) => new Promise((res, rej) => {
    const i = ++id;
    const timer = setTimeout(() => {
      if (pend.has(i)) { pend.delete(i); rej(new Error('cdp timeout: ' + method)); }
    }, timeoutMs);
    pend.set(i, {
      res: v => { clearTimeout(timer); res(v); },
      rej: e => { clearTimeout(timer); rej(e); },
    });
    try { ws.send(JSON.stringify({ id: i, method, params })); }
    catch (e) { pend.delete(i); clearTimeout(timer); rej(e); }
  });
  const failAll = why => { for (const { rej } of pend.values()) rej(new Error(why)); pend.clear(); };
  ws.onclose = () => failAll('cdp ws closed (target navigated or browser exited)');
  ws.onerror = () => failAll('cdp ws error');
  return { send, close: () => { try { ws.close(); } catch {} }, target };
}

async function newTab(port) {
  // 注：/json/new?url=... 在当前 Edge 上不导航（实测停留在 about:blank），
  // 故只建 Tab，再用 CDP Page.navigate 加载目标 URL。
  let r = await fetch(`http://127.0.0.1:${port}/json/new?url=about:blank`, { method: 'PUT' });
  if (!r.ok) r = await fetch(`http://127.0.0.1:${port}/json/new?url=about:blank`);
  if (!r.ok) throw new Error('json/new failed: ' + r.status);
  return r.json();
}

async function openTab(port, url) {
  const t = await newTab(port);
  const c = await connectTarget(port, t);
  await c.send('Page.navigate', { url });
  const ok = await waitUntil(async () => {
    try { return await jev(c, '!!window.lab'); } catch { return false; }
  }, 15000);
  if (!ok) {
    let diag = '';
    try { diag = JSON.stringify(await jev(c, '({href:location.href, rs:document.readyState})')); } catch (e) { diag = String(e); }
    throw new Error('lab page did not initialize: ' + url + ' diag=' + diag);
  }
  return c;
}

async function jev(c, expr) {
  const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text));
  }
  return r.result ? r.result.value : null;
}

async function front(c) { await c.send('Page.bringToFront'); await sleep(450); }

async function waitUntil(fn, timeoutMs = 10000, interval = 250) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); } catch { last = null; }
    if (last) return last;
    await sleep(interval);
  }
  return null;
}

async function waitVoices(c, timeoutMs = 20000) {
  return waitUntil(async () => {
    const v = await jev(c, 'lab.voices()');
    return v && v.length ? v : null;
  }, timeoutMs, 400);
}

async function ensureFocus(c, rootPid) {
  let f = await jev(c, 'document.hasFocus()');
  let raised = null;
  if (!f) { raised = raiseWindow(rootPid); await sleep(600); f = await jev(c, 'document.hasFocus()'); }
  return { focus: f, raised };
}

// ---------------------------------------------------------------------------
// speak + 观测 + 分类（三种结果严格区分）
// ---------------------------------------------------------------------------
function classify(evs, waitMs) {
  const types = evs.map(e => e.type);
  const iStart = types.indexOf('onstart');
  const iErr = types.indexOf('onerror');
  const iEnd = types.indexOf('onend');
  if (iStart < 0 && iErr >= 0) return { verdict: '1-voices-but-cannot-start', error: evs[iErr].detail.error };
  if (iStart < 0) return { verdict: '2-submitted-no-onstart' };
  if (iErr > iStart) return { verdict: '3-started-then-error', error: evs[iErr].detail.error };
  if (iEnd > iStart) return { verdict: '0-completed' };
  return { verdict: '3b-started-no-end', withinMs: waitMs };
}

// 与实验页 pickVoice 同规则：优先“中文 + Online”语音（证据需记录所选 URI）
function pickVoiceURI(voices) {
  const list = voices || [];
  const zh = x => /^zh/i.test(x.lang) || /Chinese/.test(x.name);
  const f = p => list.find(p);
  const v = f(x => /Online/.test(x.name) && zh(x))
         || f(x => /Natural|Online/.test(x.name) && zh(x))
         || f(x => zh(x))
         || f(x => /Online|Natural/.test(x.name))
         || list[0];
  return v ? v.uri : null;
}

async function speakWatch(c, opts, waitMs) {
  if (!opts.voiceURI) {
    const vs = await jev(c, 'lab.voices()');
    opts = { ...opts, voiceURI: pickVoiceURI(vs) };
  }
  const id = await jev(c, `lab.speak(${JSON.stringify(opts)})`);
  const pre = await jev(c, 'lab.state()');
  await sleep(waitMs);
  const all = await jev(c, 'lab.events()');
  const evs = all.filter(e => e.detail && e.detail.id === id);
  const st = await jev(c, 'lab.state()');
  return { id, submittedAt: new Date(pre.ts).toISOString(), preState: pre, events: evs,
           postState: st, ...classify(evs, waitMs) };
}

// 每个 Tab 必须先有一次“真实用户手势”，否则 Edge 对 speechSynthesis.speak()
// 一律返回 not-allowed（实测与语音是否在线无关、与同源其他 Tab 是否已激活无关，
// 激活按 Tab 粘性生效）。warm-up = CDP Input 点击 Speak 按钮（可信手势），
// 等其朗读结束，再用一次程序化 speak 验证放行，最后清空事件。
async function warmUp(c) {
  // 让按钮点击也走“中文在线语音”，与后续实测语音一致
  await jev(c, `(()=>{const v=lab.voices().find(v=>/Online/.test(v.name)&&/Chinese/.test(v.name));`
    + `if(v){document.getElementById('voiceSel').value=v.uri;}return true;})()`);
  const rect = await jev(c, `(()=>{const b=document.getElementById('bSpeak').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await waitUntil(async () => { const s = await jev(c, 'lab.state()'); return s && !s.speaking && !s.pending; }, 20000, 400);
  await sleep(700);
  let w = await speakWatch(c, { text: SHORT }, 9000);
  if (w.verdict !== '0-completed') {          // 引擎偶发 synthesis-failed → 重试一次
    await sleep(800);
    w = await speakWatch(c, { text: SHORT }, 9000);
  }
  await jev(c, 'lab.reset()');
  const st = await jev(c, 'lab.state()');
  return { uaBeen: st.uaBeen, verify: w.verdict, error: w.error || null };
}

// ---------------------------------------------------------------------------
// 场景框架
// ---------------------------------------------------------------------------
const tabs = {};
const summary = { startedAt: new Date().toISOString(), labServer: `127.0.0.1:${LAB_PORT}`,
                  edge1: null, edge2: null, scenarios: {} };
let CUR = null;

async function step(name, fn) {
  try {
    const v = await fn();
    CUR.steps.push({ name, ok: true, v: v === undefined ? null : v });
    log('  step ok :', name, v === undefined ? '' : JSON.stringify(v).slice(0, 400));
    return v;
  } catch (e) {
    CUR.steps.push({ name, ok: false, e: String(e && e.message || e) });
    log('  step FAIL:', name, String(e && e.message || e));
    return null;
  }
}

async function scenario(letter, title, fn) {
  log(`\n=== ${letter}: ${title} ===`);
  CUR = { letter, title, at: new Date().toISOString(), steps: [], results: {}, processes: null };
  try { await fn(CUR); } catch (e) { CUR.error = String(e && e.stack || e); log('SCENARIO ERROR:', CUR.error); }
  await step('process-evidence', async () => { CUR.processes = psSnap(); });
  fs.writeFileSync(path.join(EV, letter + '.json'), JSON.stringify(CUR, null, 2));
  summary.scenarios[letter] = { title, error: CUR.error || null,
    key: CUR.results.key !== undefined ? CUR.results.key : null };
  log(`${letter} -> evidence/${letter}.json  key=${JSON.stringify(summary.scenarios[letter].key)}`);
}

// ---------------------------------------------------------------------------
// 场景 A–G
// ---------------------------------------------------------------------------
async function main() {
  const only = process.argv[2] ? new Set(process.argv[2].split(',').map(s => s.trim().toUpperCase())) : null;
  const want = L => !only || only.has(L);

  fs.mkdirSync(EV, { recursive: true });
  fs.appendFileSync(RUNLOG, `\n########## run ${new Date().toISOString()} ##########\n`);
  log('setup: 清理旧的 ClipRead-profile Edge / clipread_host …');
  killByProfiles();

  const server = startLabServer();
  log('setup: 启动实验静态服务器 ' + summary.labServer);

  log('setup: 启动实例1 Edge (profile=' + P1 + ', cdp=' + CDP1 + ')');
  summary.edge1 = await launchEdge(P1, CDP1);
  log('  ' + JSON.stringify(summary.edge1).slice(0, 300));
  summary.processesAtStart = psSnap();

  try {
    // ---------- A：Edge 全新启动，普通 Tab 打开 ClipRead，基准朗读 ----------
    if (want('A')) await scenario('A', 'Edge 全新启动 + 普通 Tab 打开 ClipRead（基准）', async r => {
      tabs.A = await openTab(CDP1, labUrl('clipread', 'A'));
      await step('front+focus', async () => { await front(tabs.A); return ensureFocus(tabs.A, rootPidOf(P1)); });
      const voices = await step('wait-voices', () => waitVoices(tabs.A));
      r.results.voices = voices ? { count: voices.length, all: voices } : null;
      await step('warm-up (真实手势)', () => warmUp(tabs.A));
      const w = await step('speak-short', () => speakWatch(tabs.A, { text: SHORT }, 9000));
      r.results.speak = w;
      r.results.key = w ? w.verdict : 'no-result';
    });

    // ---------- B：普通网站朗读→暂停→打开 ClipRead Tab ----------
    if (want('B')) await scenario('B', '普通网站朗读后暂停，再打开 ClipRead Tab', async r => {
      tabs['B-normal'] = await openTab(CDP1, labUrl('normal', 'B'));
      await step('front+focus normal', async () => { await front(tabs['B-normal']); return ensureFocus(tabs['B-normal'], rootPidOf(P1)); });
      await step('wait-voices normal', () => waitVoices(tabs['B-normal']));
      await step('warm-up normal (真实手势)', () => warmUp(tabs['B-normal']));
      const long1 = await step('normal speak LONG', () => speakWatch(tabs['B-normal'], { text: LONG }, 7000));
      r.results.normalLong = long1;
      await step('normal pause', async () => {
        await jev(tabs['B-normal'], 'lab.pause()'); await sleep(700);
        return jev(tabs['B-normal'], 'lab.state()');
      });
      r.results.normalStateAfterPause = await jev(tabs['B-normal'], 'lab.state()');
      // pause() 对在线语音的真实效果（事件取证：LONG 是否被打断）
      await sleep(2500);
      r.results.normalLongEventsAfterPause =
        (await jev(tabs['B-normal'], 'lab.events()')).filter(e => e.detail && e.detail.id === long1.id);
      r.results.normalStateAfterPause2 = await jev(tabs['B-normal'], 'lab.state()');
      tabs['B-clip'] = await openTab(CDP1, labUrl('clipread', 'B'));
      await step('front+focus clipread', async () => { await front(tabs['B-clip']); return ensureFocus(tabs['B-clip'], rootPidOf(P1)); });
      await step('wait-voices clipread', () => waitVoices(tabs['B-clip']));
      await step('warm-up clipread (真实手势)', () => warmUp(tabs['B-clip']));
      const w = await step('clipread speak SHORT (normal paused)', async () => {
        const res = await speakWatch(tabs['B-clip'], { text: SHORT }, 9000);
        res.normalStateAtSpeak = await jev(tabs['B-normal'], 'lab.state()');
        return res;
      });
      r.results.clipSpeak = w;
      const longDied = (r.results.normalLongEventsAfterPause || []).some(e => e.type === 'onerror');
      r.results.key = w ? { clip: w.verdict,
        pauseState: { speaking: r.results.normalStateAfterPause.speaking, paused: r.results.normalStateAfterPause.paused },
        longUtteranceInterruptedByPause: longDied,
        normalAtClipSpeak: r.results.normalStateAfterPause2 && { speaking: r.results.normalStateAfterPause2.speaking, paused: r.results.normalStateAfterPause2.paused } } : 'no-result';
    });

    // ---------- C：普通网站朗读中（不暂停）→ 切到 ClipRead ----------
    if (want('C')) await scenario('C', '普通网站正在朗读（不暂停），切到 ClipRead 朗读', async r => {
      const n = tabs['B-normal'], c = tabs['B-clip'];
      // 确保普通 Tab 此刻真的在朗读（B 中 pause() 会把在线语音直接打断，需重新提交）
      await step('normal ensure actually speaking', async () => {
        let s = await jev(n, 'lab.state()');
        if (!s.speaking) {
          const uri = pickVoiceURI(await jev(n, 'lab.voices()'));
          await jev(n, `lab.speak(${JSON.stringify({ text: LONG, voiceURI: uri })})`);
          await sleep(3000);
          s = await jev(n, 'lab.state()');
        }
        return { speaking: s.speaking, paused: s.paused };
      });
      r.results.normalStateResumed = await jev(n, 'lab.state()');
      await step('front clipread', async () => { await front(c); return ensureFocus(c, rootPidOf(P1)); });
      const w = await step('clipread speak SHORT (normal speaking)', async () => {
        const nBefore = await jev(n, 'lab.state()');
        const uri = pickVoiceURI(await jev(c, 'lab.voices()'));
        const id = await jev(c, `lab.speak(${JSON.stringify({ text: SHORT, voiceURI: uri })})`);
        await sleep(400);                                   // 立刻采样：是否把普通页打断
        const nAfter400 = await jev(n, 'lab.state()');
        await sleep(8600);
        const evs = (await jev(c, 'lab.events()')).filter(e => e.detail && e.detail.id === id);
        const res = { id, events: evs, ...classify(evs, 9000),
                      normalBefore: nBefore, normalAfter400ms: nAfter400,
                      normalAfter: await jev(n, 'lab.state()'),
                      normalRecentEvents: (await jev(n, 'lab.events()')).slice(-10) };
        res.normalStateAtSpeak = res.normalAfter;
        return res;
      });
      r.results.clipSpeak = w;
      r.results.key = w ? { clip: w.verdict,
        normalBeforeSpeaking: w.normalBefore && w.normalBefore.speaking,
        normal400msAfterClipSpeak: w.normalAfter400ms && { speaking: w.normalAfter400ms.speaking, paused: w.normalAfter400ms.paused },
        normalErrors: (w.normalRecentEvents || []).filter(e => e.type === 'onerror') } : 'no-result';
    });

    // ---------- D：普通网站暂停 → 切回普通 Tab → 再切 ClipRead ----------
    if (want('D')) await scenario('D', '普通网站暂停 → 切回普通 Tab → 再切 ClipRead', async r => {
      const n = tabs['B-normal'], c = tabs['B-clip'];
      await step('normal pause', async () => { await jev(n, 'lab.pause()'); await sleep(600); return jev(n, 'lab.state()'); });
      await step('front normal tab', async () => { await front(n); await sleep(700); return jev(n, 'lab.state()'); });
      await step('front clipread tab', async () => { await front(c); return ensureFocus(c, rootPidOf(P1)); });
      const w = await step('clipread speak SHORT', async () => {
        const res = await speakWatch(c, { text: SHORT }, 9000);
        res.normalStateAtSpeak = await jev(n, 'lab.state()');
        return res;
      });
      r.results.clipSpeak = w;
      r.results.key = w ? { clip: w.verdict } : 'no-result';
    });

    // ---------- E：同一 Edge 实例两个 ClipRead Tab ----------
    if (want('E')) await scenario('E', '同一 Edge 实例打开两个 ClipRead Tab', async r => {
      tabs.E1 = await openTab(CDP1, labUrl('clipread', 'E1'));
      tabs.E2 = await openTab(CDP1, labUrl('clipread', 'E2'));
      await step('front E1 + voices', async () => { await front(tabs.E1); return waitVoices(tabs.E1); });
      await step('warm-up E1 (真实手势)', () => warmUp(tabs.E1));
      await step('front E2 + voices', async () => { await front(tabs.E2); return waitVoices(tabs.E2); });
      await step('warm-up E2 (真实手势)', () => warmUp(tabs.E2));
      await step('front E1 again', async () => { await front(tabs.E1); await sleep(500); return true; });
      const id1 = await step('E1 speak MED', async () => {
        const i = await jev(tabs.E1, `lab.speak(${JSON.stringify({ text: MED })})`);
        await sleep(1500);
        return { id: i, stateWhileSpeaking: await jev(tabs.E1, 'lab.state()') };
      });
      await step('front E2', async () => { await front(tabs.E2); return ensureFocus(tabs.E2, rootPidOf(P1)); });
      const w2 = await step('E2 speak SHORT while E1 speaking', () => speakWatch(tabs.E2, { text: SHORT }, 9000));
      await sleep(2500);
      const e1evs = (await jev(tabs.E1, 'lab.events()')).filter(e => e.detail && e.detail.id === id1.id);
      const e1st = await jev(tabs.E1, 'lab.state()');
      r.results.e1 = { id: id1.id, stateWhileSpeaking: id1.stateWhileSpeaking, events: e1evs, stateAfter: e1st };
      r.results.e2 = w2;
      await step('E2 speak alone (after E1 finished)', () => speakWatch(tabs.E2, { text: SHORT }, 9000))
        .then(w => { r.results.e2Alone = w; });
      const e1cls = classify(e1evs, 0);
      r.results.key = { e1WhileE2Speaks: e1cls.verdict, e2WhileE1Speaks: w2 ? w2.verdict : 'no-result',
                        e2Alone: r.results.e2Alone ? r.results.e2Alone.verdict : 'no-result' };
    });

    // ---------- F：两个独立 Edge 进程（对照） ----------
    if (want('F')) await scenario('F', '两个独立 Edge 进程：普通网站 vs ClipRead（对照）', async r => {
      if (!summary.edge2) {
        log('  启动实例2 Edge (profile=' + P2 + ', cdp=' + CDP2 + ')');
        summary.edge2 = await launchEdge(P2, CDP2);
      }
      tabs['F-normal'] = await openTab(CDP2, labUrl('normal', 'F'));
      await step('front+focus F-normal', async () => { await front(tabs['F-normal']); return ensureFocus(tabs['F-normal'], rootPidOf(P2)); });
      const v2 = await step('wait-voices F-normal (instance2)', () => waitVoices(tabs['F-normal'], 30000));
      r.results.instance2Voices = v2 ? v2.length : 0;
      await step('warm-up F-normal (真实手势)', () => warmUp(tabs['F-normal']));
      const longF = await step('F-normal speak LONG', () => speakWatch(tabs['F-normal'], { text: LONG }, 7000));
      r.results.normalLong = longF;
      tabs['F-clip'] = await openTab(CDP1, labUrl('clipread', 'F'));
      await step('front F-clip (instance1)', async () => { await front(tabs['F-clip']); return ensureFocus(tabs['F-clip'], rootPidOf(P1)); });
      await step('wait-voices F-clip', () => waitVoices(tabs['F-clip']));
      await step('warm-up F-clip (真实手势，另一进程朗读中)', () => warmUp(tabs['F-clip']));
      const w = await step('F-clip speak SHORT (other process speaking)', async () => {
        const res = await speakWatch(tabs['F-clip'], { text: SHORT }, 9000);
        res.normalStateAtSpeak = await jev(tabs['F-normal'], 'lab.state()');
        return res;
      });
      r.results.clipSpeak = w;
      const snap = psSnap();
      r.results.edgeRoots = (snap.msedge || []).filter(m => m.ours && m.kind === 'root')
        .map(m => ({ pid: m.pid, ppid: m.ppid, profile: m.cl.includes(P1) ? 'P1' : 'P2' }));
      r.results.key = w ? { clip: w.verdict, instance2Voices: r.results.instance2Voices,
                            roots: r.results.edgeRoots } : 'no-result';
    });

    // ---------- G：关闭普通网站朗读 → ClipRead 重试 ----------
    if (want('G')) await scenario('G', '关闭普通网站朗读，ClipRead 重新尝试（资源释放）', async r => {
      // 自足：若 B/C/D 未跑（单独重跑 G），现场构造“普通网站朗读过”的状态
      if (!tabs['B-normal']) {
        tabs['B-normal'] = await openTab(CDP1, labUrl('normal', 'G'));
        await step('setup normal tab front+voices', async () => { await front(tabs['B-normal']); return waitVoices(tabs['B-normal']); });
        await step('setup warm-up normal', () => warmUp(tabs['B-normal']));
        await step('setup normal speak LONG', () => speakWatch(tabs['B-normal'], { text: LONG }, 7000));
      }
      if (!tabs['B-clip']) {
        tabs['B-clip'] = await openTab(CDP1, labUrl('clipread', 'G'));
        await step('setup clipread tab front+voices', async () => { await front(tabs['B-clip']); return waitVoices(tabs['B-clip']); });
        await step('setup warm-up clipread', () => warmUp(tabs['B-clip']));
      }
      const n = tabs['B-normal'], c = tabs['B-clip'];
      await step('normal cancel', async () => { await jev(n, 'lab.cancel()'); await sleep(1000); return jev(n, 'lab.state()'); });
      r.results.normalAfterCancel = await jev(n, 'lab.state()');
      await step('front clipread', async () => { await front(c); return ensureFocus(c, rootPidOf(P1)); });
      const w = await step('clipread speak SHORT (after normal cancelled)', () => speakWatch(c, { text: SHORT }, 9000));
      r.results.clipSpeak = w;
      r.results.key = w ? { clip: w.verdict } : 'no-result';
    });
  } finally {
    summary.finishedAt = new Date().toISOString();
    summary.processesAtEnd = psSnap();
    fs.writeFileSync(path.join(EV, 'summary.json'), JSON.stringify(summary, null, 2));
    log('\n===== 汇总 =====');
    for (const [k, v] of Object.entries(summary.scenarios)) log(` ${k}: ${JSON.stringify(v.key)}`);
    log('evidence/summary.json written');
    for (const c of Object.values(tabs)) { try { c.close(); } catch {} }
    server.close();
    killByProfiles();   // 收尾：关闭实验 Edge
    log('cleanup done');
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
