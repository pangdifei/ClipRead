// 临时诊断：打开实验页并采集 JS 错误 / 页面状态
import { spawn } from 'node:child_process';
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
  const f = path.join(DIR, p);
  console.log('HTTP', req.method, p, '->', f);
  fs.readFile(f, (e, data) => {
    if (e) { console.log('  read error', e.code); res.writeHead(404); res.end('nf'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});
srv.listen(8941, '127.0.0.1');

spawn(EDGE, [`--user-data-dir=${P1}`, '--remote-debugging-port=9341', '--no-first-run',
  '--no-default-browser-check', '--window-size=1000,800', 'about:blank'],
  { detached: true, stdio: 'ignore' }).unref();

let port = null;
for (let i = 0; i < 40; i++) {
  try { const r = await fetch('http://127.0.0.1:9341/json/version'); await r.json(); port = 9341; break; }
  catch { await sleep(500); }
}
if (!port) { console.log('no cdp'); process.exit(1); }

let r = await fetch(`http://127.0.0.1:${port}/json/new?url=${encodeURIComponent('http://127.0.0.1:8941/tts-lab.html?role=clipread&label=DBG')}`, { method: 'PUT' });
console.log('json/new status', r.status);
const t = await r.json();
console.log('target', JSON.stringify(t).slice(0, 300));

const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = m => {
  const msg = JSON.parse(m.data);
  if (msg.id && pend.has(msg.id)) { const { res, rej } = pend.get(msg.id); pend.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); }
  else if (msg.method === 'Runtime.exceptionThrown') console.log('EXCEPTION:', JSON.stringify(msg.params.exceptionDetails).slice(0, 600));
  else if (msg.method === 'Runtime.consoleAPICalled') console.log('CONSOLE:', JSON.stringify(msg.params.args.map(a => a.value ?? a.description)).slice(0, 400));
  else if (msg.method === 'Network.loadingFailed') console.log('NETFAIL:', JSON.stringify(msg.params).slice(0, 300));
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws err')); });

await send('Runtime.enable');
await send('Network.enable');
for (let i = 0; i < 8; i++) {
  await sleep(700);
  try {
    const rr = await send('Runtime.evaluate', { expression: 'JSON.stringify({href:location.href, rs:document.readyState, lab:!!window.lab, txt:(document.body?document.body.innerText:"").slice(0,120)})', returnByValue: true });
    console.log('eval', i, JSON.stringify(rr.result && rr.result.value));
    if (rr.result && rr.result.value && JSON.parse(rr.result.value).lab) break;
  } catch (e) { console.log('eval err', i, e.message); }
}
process.exit(0);
