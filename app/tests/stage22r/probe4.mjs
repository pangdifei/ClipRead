// 临时诊断4：全新 profile（非 EdgeProfile 副本）是否带在线语音 + 能否真正朗读
//   背景：bug#1 修复计划里"profile 忙 → 换 fallback 目录"需要知道全新 profile 的语音能力。
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FRESH = path.join(process.env.LOCALAPPDATA, 'ClipRead', 'stage22r-fresh');
const EDGE = path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));

fs.rmSync(FRESH, { recursive: true, force: true });

const srv = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/tts-lab.html';
  fs.readFile(path.join(DIR, p), (e, data) => {
    if (e) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});
srv.listen(8942, '127.0.0.1');
try {
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${FRESH}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { encoding: 'utf8' });
} catch {}

spawn(EDGE, [`--user-data-dir=${FRESH}`, '--remote-debugging-port=9342', '--no-first-run',
  '--no-default-browser-check', '--window-size=1000,800', 'about:blank'],
  { detached: true, stdio: 'ignore' }).unref();
for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:9342/json/version'); break; } catch { await sleep(500); } }

const r = await fetch('http://127.0.0.1:9342/json/new?url=about:blank', { method: 'PUT' });
const t = await r.json();
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id && pend.has(msg.id)) { const { res: r2, rej } = pend.get(msg.id); pend.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : r2(msg.result); } };
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
await send('Page.navigate', { url: 'http://127.0.0.1:8942/tts-lab.html?role=clipread&label=FRESH' });
for (let i = 0; i < 30; i++) { try { if ((await send('Runtime.evaluate', { expression: '!!window.lab', returnByValue: true })).result.value) break; } catch {} await sleep(400); }
await send('Page.bringToFront');
for (let i = 0; i < 40; i++) { const n = (await send('Runtime.evaluate', { expression: 'lab.voices().length', returnByValue: true })).result.value; if (n) break; await sleep(500); }
const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;

const V = await ev('lab.voices()');
const online = V.filter(v => /Online/.test(v.name));
const zhOnline = V.filter(v => /Online/.test(v.name) && (/Chinese/.test(v.name) || /^zh/.test(v.lang)));
console.log(`fresh profile: total=${V.length} online=${online.length} zh-online=${zhOnline.length}`);
console.log('sample online:', online.slice(0, 3).map(v => v.name).join(' | '));

// 真实手势激活 + 实际朗读验证
const rect = await ev(`(()=>{const b=document.getElementById('bSpeak').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await sleep(6000);
await ev('lab.reset()');
const uri = zhOnline.length ? zhOnline[0].uri : null;
await ev(`lab.speak({text:'全新 profile 语音验证，一二三。', voiceURI:${JSON.stringify(uri)}})`);
await sleep(6000);
const evs = await ev('lab.events()');
const out = evs.filter(e => ['speak-submit', 'onstart', 'onend', 'onerror'].includes(e.type))
  .map(e => e.type + (e.detail && e.detail.error ? ':' + e.detail.error : ''));
console.log(`fresh profile speak(${uri}) -> ${out.join(' | ')}`);

// 收尾
try {
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${FRESH}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { encoding: 'utf8' });
} catch {}
process.exit(0);
