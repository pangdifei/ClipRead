// 临时诊断2：用户激活（user activation）的粘性 —— 手势后程序化 speak 是否放行
//   P5b 手势后（等朗读结束）程序化 speak → ?
//   P6  同源新 Tab 程序化 speak → ?
//   P7  新 Tab 先点击一次 → 再程序化 speak → ?
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const P1 = path.join(process.env.LOCALAPPDATA, 'ClipRead', 'EdgeProfile');
const EDGE = path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const srv = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/tts-lab.html';
  fs.readFile(path.join(DIR, p), (e, data) => {
    if (e) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});
srv.listen(8941, '127.0.0.1');
try {
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${P1}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { encoding: 'utf8' });
} catch {}

spawn(EDGE, [`--user-data-dir=${P1}`, '--remote-debugging-port=9341', '--no-first-run',
  '--no-default-browser-check', '--window-size=1000,800', 'about:blank'],
  { detached: true, stdio: 'ignore' }).unref();
for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:9341/json/version'); break; } catch { await sleep(500); } }

async function connectNewTab() {
  const r = await fetch('http://127.0.0.1:9341/json/new?url=about:blank', { method: 'PUT' });
  const t = await r.json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id && pend.has(msg.id)) { const { res, rej } = pend.get(msg.id); pend.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  await send('Page.navigate', { url: 'http://127.0.0.1:8941/tts-lab.html?role=clipread&label=' + Math.random().toString(36).slice(2, 6) });
  for (let i = 0; i < 30; i++) {
    try { if ((await send('Runtime.evaluate', { expression: '!!window.lab', returnByValue: true })).result.value) break; } catch {}
    await sleep(400);
  }
  await send('Page.bringToFront');
  for (let i = 0; i < 30; i++) {
    const n = (await send('Runtime.evaluate', { expression: 'lab.voices().length', returnByValue: true })).result.value;
    if (n) break; await sleep(400);
  }
  const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  return { send, ev };
}

async function clickSpeak(c) {
  const rect = await c.ev(`(()=>{const b=document.getElementById('bSpeak').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
}
async function probe(c, name, expr, waitMs = 4500) {
  await c.ev('lab.reset()');
  if (expr) await c.ev(expr);
  await sleep(waitMs);
  const evs = await c.ev('lab.events()');
  const st = await c.ev('lab.state()');
  const ua = await c.ev('({a:navigator.userActivation?navigator.userActivation.isActive:null,b:navigator.userActivation?navigator.userActivation.hasBeenActive:null})');
  const out = evs.filter(e => ['speak-submit', 'onstart', 'onend', 'onerror'].includes(e.type))
    .map(e => e.type + (e.detail && e.detail.error ? ':' + e.detail.error : ''));
  console.log(`[${name}] -> ${out.join(' | ') || '(none)'}  speaking=${st.speaking} uaActive=${ua.a} uaBeen=${ua.b}`);
}

const online = 'Microsoft 晓晓 Online (Natural) - Chinese (Mandarin, Simplified)';
const t1 = await connectNewTab();
console.log('--- Tab1 ---');
await probe(t1, 'T1-a 程序化（无手势）', `lab.speak({text:'测试句子一二三。', voiceURI:${JSON.stringify(online)}})`);
await clickSpeak(t1);   // 真实手势
await sleep(4500);
await probe(t1, 'T1-b 手势后·程序化（朗读已结束）', `lab.speak({text:'测试句子一二三。', voiceURI:${JSON.stringify(online)}})`);
await probe(t1, 'T1-c 再次·程序化', `lab.speak({text:'测试句子一二三。', voiceURI:${JSON.stringify(online)}})`);

const t2 = await connectNewTab();   // 同源新 Tab，未交互
console.log('--- Tab2（同源新 Tab，Tab1 已激活过）---');
await probe(t2, 'T2-a 程序化（本 Tab 无手势）', `lab.speak({text:'测试句子一二三。', voiceURI:${JSON.stringify(online)}})`);
await clickSpeak(t2);
await sleep(4500);
await probe(t2, 'T2-b 手势后·程序化', `lab.speak({text:'测试句子一二三。', voiceURI:${JSON.stringify(online)}})`);

process.exit(0);
