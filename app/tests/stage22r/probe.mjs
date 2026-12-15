// 临时诊断：区分 本地/在线 语音 × 程序化/真实手势 speak 的结果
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

// 清理旧实例
try {
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${P1}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { encoding: 'utf8' });
} catch {}

spawn(EDGE, [`--user-data-dir=${P1}`, '--remote-debugging-port=9341', '--no-first-run',
  '--no-default-browser-check', '--window-size=1000,800', 'about:blank'],
  { detached: true, stdio: 'ignore' }).unref();

for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:9341/json/version'); break; } catch { await sleep(500); } }

let r = await fetch('http://127.0.0.1:9341/json/new?url=about:blank', { method: 'PUT' });
const t = await r.json();
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id && pend.has(msg.id)) { const { res, rej } = pend.get(msg.id); pend.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); } };
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;

await send('Page.navigate', { url: 'http://127.0.0.1:8941/tts-lab.html?role=clipread&label=PROBE' });
for (let i = 0; i < 30 && !(await ev('!!window.lab')); i++) await sleep(400);
await send('Page.bringToFront');
for (let i = 0; i < 30; i++) { const n = await ev('lab.voices().length'); if (n) break; await sleep(400); }

const V = await ev('lab.voices()');
const local = (V.find(v => /Kangkang/.test(v.name) && !/Online/.test(v.name)) || {}).uri;
const online = (V.find(v => /Online/.test(v.name) && /Chinese/.test(v.name)) || {}).uri;
console.log('local =', local);
console.log('online =', online);

async function probe(name, expr) {
  await ev('lab.reset()');
  await ev(expr);
  await sleep(4000);
  const evs = await ev('lab.events()');
  const st = await ev('lab.state()');
  const out = evs.filter(e => ['speak-submit', 'onstart', 'onend', 'onerror', 'onpause', 'onresume'].includes(e.type))
    .map(e => e.type + (e.detail && e.detail.error ? ':' + e.detail.error : '') + (e.detail && e.detail.voice ? ' (' + e.detail.voice + ')' : ''));
  console.log(`[${name}] -> ${out.join(' | ')}  speaking=${st.speaking}`);
}

await probe('P1 程序化+本地语音', `lab.speak({text:'本地语音测试句子，一二三。', voiceURI:${JSON.stringify(local)}})`);
await probe('P2 程序化+在线语音', `lab.speak({text:'在线语音测试句子，一二三。', voiceURI:${JSON.stringify(online)}})`);
await probe('P3 程序化+默认(页面自动选在线)', `lab.speak({text:'默认选择测试句子，一二三。'})`);

// P4：真实用户手势 —— 通过 CDP Input 点击 Speak 按钮（先指定在线语音）
await ev(`document.getElementById('voiceSel').value = ${JSON.stringify(online)}`);
const rect = await ev(`(()=>{const b=document.getElementById('bSpeak').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
await ev('lab.reset()');
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await sleep(4000);
{
  const evs = await ev('lab.events()');
  const out = evs.filter(e => ['speak-submit', 'onstart', 'onend', 'onerror'].includes(e.type))
    .map(e => e.type + (e.detail && e.detail.error ? ':' + e.detail.error : '') + (e.detail && e.detail.voice ? ' (' + e.detail.voice + ')' : ''));
  console.log(`[P4 真实手势点击 Speak] -> ${out.join(' | ')}`);
}

// P5：手势之后再程序化 speak（是否需要先授权一次）
await probe('P5 手势后程序化+在线', `lab.speak({text:'手势之后在线语音，一二三。', voiceURI:${JSON.stringify(online)}})`);

process.exit(0);
