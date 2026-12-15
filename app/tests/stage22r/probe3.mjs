// 临时诊断3：pause()/resume() 对 本地 vs 在线 语音的真实效果
//   背景：实验 B 中对在线语音调用 pause() 后 state 仍 speaking=true，且随后
//   LONG 朗读被 onerror:interrupted 打断——需要区分语音类型确认。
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

const r = await fetch('http://127.0.0.1:9341/json/new?url=about:blank', { method: 'PUT' });
const t = await r.json();
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id && pend.has(msg.id)) { const { res2, rej } = pend.get(msg.id); pend.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res2(msg.result); } };
const send = (method, params = {}) => new Promise((res2, rej) => { const i = ++id; pend.set(i, { res2, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise((res2, rej) => { ws.onopen = res2; ws.onerror = () => rej(new Error('ws')); });
await send('Page.navigate', { url: 'http://127.0.0.1:8941/tts-lab.html?role=normal&label=PAUSE' });
for (let i = 0; i < 30; i++) { try { if ((await send('Runtime.evaluate', { expression: '!!window.lab', returnByValue: true })).result.value) break; } catch {} await sleep(400); }
await send('Page.bringToFront');
for (let i = 0; i < 30; i++) { const n = (await send('Runtime.evaluate', { expression: 'lab.voices().length', returnByValue: true })).result.value; if (n) break; await sleep(400); }
const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;

// 真实手势激活
const rect = await ev(`(()=>{const b=document.getElementById('bSpeak').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
await sleep(6000);
await ev('lab.reset()');

const V = await ev('lab.voices()');
const local = (V.find(v => /Kangkang/.test(v.name) && !/Online/.test(v.name)) || {}).uri;
const online = (V.find(v => /Online/.test(v.name) && /Chinese/.test(v.name)) || {}).uri;

async function pauseTest(name, uri) {
  await ev('lab.reset()');
  await ev(`lab.speak({text:${JSON.stringify('这是一段用于测试暂停行为的较长句子，需要持续朗读一段时间以便观察暂停效果。这是一段用于测试暂停行为的较长句子，需要持续朗读一段时间以便观察暂停效果。')}, voiceURI:${JSON.stringify(uri)}})`);
  await sleep(3000);
  const s1 = await ev('lab.state()');
  await ev('lab.pause()');
  await sleep(1200);
  const s2 = await ev('lab.state()');
  await sleep(2500);
  const s3 = await ev('lab.state()');
  const evs = await ev('lab.events()');
  const seq = evs.filter(e => ['speak-submit', 'onstart', 'onend', 'onerror', 'onpause', 'onresume'].includes(e.type))
    .map(e => e.type + (e.detail && e.detail.error ? ':' + e.detail.error : ''));
  console.log(`[${name}]`);
  console.log(`  speak+3s  speaking=${s1.speaking} paused=${s1.paused}`);
  console.log(`  pause+1s  speaking=${s2.speaking} paused=${s2.paused}`);
  console.log(`  pause+3s  speaking=${s3.speaking} paused=${s3.paused}`);
  console.log(`  events: ${seq.join(' | ')}`);
  // resume 尝试
  await ev('lab.resume()');
  await sleep(1500);
  const s4 = await ev('lab.state()');
  console.log(`  resume+1s speaking=${s4.speaking} paused=${s4.paused}`);
}

await pauseTest('本地语音 Kangkang + pause/resume', local);
await pauseTest('在线语音 晓晓 + pause/resume', online);
process.exit(0);
