"use strict";
// ============================================================================
// ClipRead Stage 2+ 第二批 A：应用层任务状态机单元测试
//（R1.2 §2 token 模型 / §3 finishReadTask + onStateChange 归属校验 / §4 Lease 归属记录）
//
// 运行：node app/tests/test-app-task.js → 退出码 0 = 全部通过；非 0 = 有失败
//
// 加载策略：vm 沙箱复现浏览器最小环境（document / window / ClipRPC /
// speechSynthesis 桩），按产品页顺序真实加载 reader.js + app.js——产品代码
// 原样执行，不经改写、不复制逻辑（区别于 test-import-fail 的 §6.6 D18 契约复现）。
//   - document.readyState="loading" → boot() 挂起：不建骨架、不连 WS、不发 RPC；
//   - updateView 因 connText 缺失早退（纯 UI 渲染，不影响状态断言）；
//   - ClipRPC.call 记账并返回可控 Promise（测试用 respond 投递 Host 响应）；
//   - speechSynthesis 为确定性 mock：不自动推进，utterance 回调由测试手动触发。
// 断言分组：
//   G1  token 模型与 isAutoLocked 派生
//   G2  finishReadTask 契约（§3.1 七条）
//   G3  onStateChange 四重校验与终态终止（§3.2）
//   G4  not-allowed 去递归（§3.3）
//   G5  startRead 交接 / Lease 归属记录 / Stop（§2.3/§4；含两轮复审补充：
//       交接即停 A 的 Reader、acquire 失败终止契约 E6/E10、旧任务迟到响应 E7、
//       身份防线独立验证 E9、语音清单边界 E8）
//   G6  真实自然读完链路（端到端）
// ============================================================================
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// ----------------------------------------------------------------------------
// 测试运行器（异步：RPC 响应与 Reader 回调链需排空微任务/定时器）
// ----------------------------------------------------------------------------
let pass = 0, fail = 0;

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log("  ok   " + name);
  } catch (e) {
    fail++;
    console.error("  FAIL " + name);
    console.error("       " + String(e && e.message ? e.message : e).split("\n").join("\n       "));
  }
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(label +
      "\n       expected: " + JSON.stringify(expected) +
      "\n       actual:   " + JSON.stringify(actual));
  }
}

function ok(cond, label) {
  if (!cond) throw new Error(label);
}

// ----------------------------------------------------------------------------
// 最小浏览器环境沙箱 + 产品脚本真实加载
// ----------------------------------------------------------------------------
function makeEnv(opts) {
  const bootMode = opts && opts.boot === true;
  const rpcCalls = [];                       // 记账：{method, params}
  const rpcPending = Object.create(null);    // method → [{resolve, reject}]（FIFO）
  const docHandlers = Object.create(null);   // document 事件委托表
  const rpcOn = Object.create(null);         // 第二批 B：捕获 ClipRPC.on(name, fn) 注册
  const rpcConn = [];                        // 第二批 B：捕获 ClipRPC.onStateChange(fn) 注册
  const uiEls = Object.create(null);         // Phase 1：ui 模式下按 id 复用元素（真实 DOM 语义）

  function makeEl(id) {
    const classes = Object.create(null);
    return {
      id: id || "", innerHTML: "", textContent: "", value: "",
      style: {}, disabled: false, checked: false, className: "",
      parentNode: null,
      classList: {
        add(c) { classes[c] = true; },
        remove(c) { delete classes[c]; },
        contains(c) { return classes[c] === true; },
        toggle(c, on) { if (on === true) classes[c] = true; else delete classes[c]; }
      },
      getAttribute() { return null; }, setAttribute() {}, addEventListener() {},
      appendChild() {}, removeChild() {}, focus() {},
      selectionStart: 0, selectionEnd: 0
    };
  }
  const appEl = makeEl("app");
  const selVoiceEl = makeEl("selVoice");   // refreshVoices 的下拉守卫（E8 消费 pendingStart 需要）
  uiEls["app"] = appEl;                    // app.js 在加载时按 id 取 #app：两种模式必须是同一元素

  const documentStub = {
    readyState: "loading",   // boot() 挂起：DOMContentLoaded 永不触发
    body: null,
    // 第二批 B：boot 模式下对任意 id 返回通用元素（buildSkeleton/updateView 需要）
    getElementById(id) {
      if (bootMode) {
        // Phase 1：ui 模式返回同一元素（可断言 checked/disabled 等真实 DOM 状态）
        if (opts && opts.ui) return (uiEls[id] = uiEls[id] || makeEl(id));
        return makeEl(id);
      }
      return id === "app" ? appEl : (id === "selVoice" ? selVoiceEl : null);
    },
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    createElement() { return makeEl(""); },
    // Phase 1：boot + config.get 成功后会走 refreshVoices → setLangRadio
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  // 确定性 SpeechSynthesis mock（与 test-reader 同构：不自动推进）
  const speech = {
    speakCount: 0, cancelCount: 0, lastUtterance: null,
    // getVoices 可控：refreshVoices 真实读取它（E8 的清单就绪路径）
    voiceList: [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }],
    getVoices() { return this.voiceList.slice(); },
    speak(u) { this.speakCount++; this.lastUtterance = u; },
    cancel() { this.cancelCount++; },
    pause() {}, resume() {}
  };

  const ClipRPCStub = {
    State: { CONNECTED: "connected", CONNECTING: "connecting", DISCONNECTED: "disconnected" },
    call(method, params) {
      rpcCalls.push({ method: method, params: params });
      return new Promise(function (resolve, reject) {
        (rpcPending[method] = rpcPending[method] || []).push({ resolve: resolve, reject: reject });
      });
    },
    // 第二批 B：无条件捕获注册（不跑 boot 的用例行为零变化）
    on(name, fn) { rpcOn[name] = fn; },
    onStateChange(fn) { rpcConn.push(fn); },
    connect() {}
  };

  const sandbox = {
    console: console,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    document: documentStub,
    location: { host: "localhost" },
    ClipRPC: ClipRPCStub,
    speechSynthesis: speech,
    TextEncoder: TextEncoder,  // processIncomingText 防御性提供（本批不触发净化链）
    // window 事件表（keydown 等在加载期注册；本批用例不派发键盘事件）
    addEventListener() {}, removeEventListener() {}
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox;    // window === 全局对象：window.* 与裸名同一引用

  // C 批：processIncomingText 依赖 normalize.js（与产品 index.html 加载顺序一致）
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/js/normalize.js"), "utf8"),
    sandbox, { filename: "normalize.js" });
  // 可选加载 import.js（手动导入用例需要非 null imp）
  if (opts && opts.withImport) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/js/import.js"), "utf8"),
      sandbox, { filename: "import.js" });
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/js/reader.js"), "utf8"),
    sandbox, { filename: "reader.js" });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/js/app.js"), "utf8"),
    sandbox, { filename: "app.js" });

  const env = {
    sandbox: sandbox, rpcCalls: rpcCalls, speech: speech,
    state: sandbox.__CLIPREAD_STATE__,
    reader: sandbox.__CLIPREAD_READER__,
    task: sandbox.__CLIPREAD_TASK__,
    // 投递一次在途 RPC 响应（FIFO）
    respond(method, value, isReject) {
      const q = rpcPending[method];
      if (!q || !q.length) throw new Error("无在途 RPC 可响应: " + method);
      const w = q.shift();
      if (isReject) w.reject(value); else w.resolve(value);
    },
    // UI-2B：按队列下标投递响应（U4b/U5 的 T-B 人工乱序测试专用——
    // 真实 Host 按请求序响应，乱序只在测试中人为注入）
    respondAt(method, idx, value, isReject) {
      const q = rpcPending[method];
      if (!q || idx >= q.length) throw new Error("无第 " + idx + " 个在途 RPC: " + method);
      const w = q.splice(idx, 1)[0];
      if (isReject) w.reject(value); else w.resolve(value);
    },
    pendingRpc(method) { return (rpcPending[method] || []).length; },
    rpcCount(method) { return rpcCalls.filter(c => c.method === method).length; },
    rpcParams(method) {
      const c = rpcCalls.filter(c => c.method === method);
      return c.length ? c[c.length - 1].params : null;
    },
    // 派发真实 click 委托（data-action 分支）
    click(action) {
      const target = { getAttribute: (n) => (n === "data-action" ? action : null) };
      (docHandlers.click || []).forEach(fn => fn({ target: target }));
    },
    // 排空微任务链（ClipRPC Promise → acquire 回调 → Reader 同步链）
    flush() { return new Promise(r => setImmediate(r)); },
    wait(ms) { return new Promise(r => setTimeout(r, ms)); },
    // 第二批 B：手动触发 boot（仅 makeEnv({boot:true}) 下有效）
    boot() {
      const handlers = docHandlers["DOMContentLoaded"];
      if (handlers && handlers.length) handlers[0]({});
    },
    // 第二批 B：派发 lease.changed 事件（经捕获的 rpcOn 处理器）
    fireEvent(name, data, seq) {
      const handler = rpcOn[name];
      if (handler) handler(data, seq);
    },
    // 第二批 B：派发连接状态变化（经捕获的 rpcConn 处理器）
    fireConn(stateStr) {
      rpcConn.forEach(fn => fn(stateStr));
    },
    // 第二批 B：派发 change 委托（target 带 id/checked，getAttribute 返回 null 走 chkTimely 分支）
    changeEl(id, checked) {
      const target = { id: id, checked: !!checked, getAttribute() { return null; } };
      (docHandlers.change || []).forEach(fn => fn({ target: target }));
    },
    // Phase 1：派发主窗口/设置弹窗开关 change（data-textopt 分支）
    changeOpt(key, checked) {
      const target = {
        id: "", checked: !!checked,
        getAttribute(n) { return n === "data-textopt" ? key : null; }
      };
      (docHandlers.change || []).forEach(fn => fn({ target: target }));
    },
    // UI-1：派发设置弹窗 draft 控件 change（data-setting 分支）
    changeSetting(key, value) {
      const target = {
        id: "", checked: value === true, value: String(value),
        getAttribute(n) { return n === "data-setting" ? key : null; }
      };
      (docHandlers.change || []).forEach(fn => fn({ target: target }));
    },
    settingsOpen() {
      const el = uiEls["settingsOverlay"];
      return !!(el && el.classList.contains("open"));
    },
    // Phase 1：读取 ui 模式下的持久元素（未创建 → null）
    el(id) { return uiEls[id] || null; },
    // Phase 1：读取 buildSkeleton 写入的骨架 HTML（断言开关就位）
    skeletonHtml() { return appEl.innerHTML; },
    // B6/G2：派发真实 input 委托（走产品 commitText 链路）
    inputText(value) {
      const target = { id: "requestText", value: value };
      (docHandlers.input || []).forEach(fn => fn({ target: target }));
    },
    // C 批：派发真实 paste / drop 委托（走产品 insertFromIncoming → 替换事务）
    firePaste(raw) {
      // 选区覆盖全文：模拟“粘贴替换当前文本”（候选 = raw，便于确定性断言）
      const target = { id: "requestText", value: this.state.text, selectionStart: 0,
                       selectionEnd: this.state.text.length };
      const ev = {
        target: target,
        preventDefault() {},
        clipboardData: { getData() { return raw; } }
      };
      (docHandlers.paste || []).forEach(fn => fn(ev));
      return target;
    },
    fireDrop(raw) {
      const target = { id: "requestText", value: this.state.text, selectionStart: 0,
                       selectionEnd: this.state.text.length };
      const ev = {
        target: target,
        preventDefault() {},
        dataTransfer: { files: [], types: ["text/plain"], getData() { return raw; } }
      };
      (docHandlers.drop || []).forEach(fn => fn(ev));
      return target;
    }
  };

  // ---- 产品默认值起点（state 初始化原样；各用例按需覆写）----
  env.state.text = "第一句。第二句。";
  env.state.connected = true;
  env.state.voices = [{ voiceURI: "v:test", name: "Test Voice", lang: "en-US" }];
  return env;
}

// 构造「通过四重校验」的 meta（rev 取发出时点的执行代次——与 Reader setState 口径一致）
function metaFor(env, tok, status, reason) {
  return { ownerToken: tok, rev: env.reader.getExecutionRev(), status: status, reason: reason || null };
}

// 单元直设当前 token（不走 startRead 的 RPC 链；集成链路见 G5/G6）
function setupCurrent(env, kind) {
  const tok = env.task.createTaskToken(kind || "manual");
  env.state.currentTaskToken = tok;
  return tok;
}

// 起播并获授 Lease：startRead → 投递 {held:true} → 排空 → 返回当前 token
async function grantPlaying(env, kind) {
  env.task.startRead(kind || "manual");
  env.respond("lease.acquire", { held: true, epoch: 1 });
  await env.flush();
  return env.state.currentTaskToken;
}

// ============================================================================
async function main() {

  // ------------------------------------------------------------------ G1
  console.log("\nG1 任务 token 模型与 isAutoLocked 派生");

  await test("A1 createTaskToken：id 单调递增、active/phase/kind、origin 默认与显式值", () => {
    const env = makeEnv();
    const a = env.task.createTaskToken("manual");
    const b = env.task.createTaskToken("auto");
    const c = env.task.createTaskToken("manual", "manual-import");
    eq(a.id + 1, b.id, "id 单调递增");
    eq(a.active, true, "新建即 active");
    eq(a.phase, "pending", "新建 phase=pending");
    eq(a.kind, "manual", "kind 保留");
    eq(a.origin, "manual-play", "kind=manual 默认 origin=manual-play");
    eq(b.origin, "auto", "kind=auto 默认 origin=auto");
    eq(c.origin, "manual-import", "显式 origin 保留（kind 与 origin 分离）");
    ok(env.state.currentTaskToken === null, "createTaskToken 不擅自接管 current");
  });

  await test("A2 isAutoLocked：配置默认 false 不锁；true 时 pending/playing/paused 锁定、终止即解锁", () => {
    const env = makeEnv();
    const tok = setupCurrent(env);
    eq(env.state.autoLock, false, "产品默认 autoLock=false");
    eq(env.task.isAutoLocked(), false, "配置关 → 恒不锁");
    env.state.autoLock = true;
    eq(env.task.isAutoLocked(), true, "pending 锁定（等待 Lease/清单期间不被覆盖）");
    env.reader.onStateChange("playing", null, metaFor(env, tok, "playing", "playing"));
    eq(tok.phase, "playing", "合法回调推进 phase");
    eq(env.task.isAutoLocked(), true, "playing 锁定");
    env.reader.onStateChange("paused", null, metaFor(env, tok, "paused", "paused"));
    eq(tok.phase, "paused", "合法回调推进 phase");
    eq(env.task.isAutoLocked(), true, "paused 锁定");
    env.task.finishReadTask(tok, "manual-stop");
    eq(env.task.isAutoLocked(), false, "终止后立即解锁");
    env.state.currentTaskToken = tok;   // 防御边：已失效 token 挂回也不得锁
    eq(env.task.isAutoLocked(), false, "active=false 的 token 不锁");
  });

  // ------------------------------------------------------------------ G2
  console.log("\nG2 finishReadTask 契约（§3.1）");

  await test("B1 幂等：重复调用第二次无副作用（不重复释放、不重复 stop）", async () => {
    const env = makeEnv();
    const tok = setupCurrent(env);
    env.state.leaseHeld = true;
    env.state.leaseOwnerToken = tok;
    eq(env.task.finishReadTask(tok, "manual-stop"), true, "首次调用处理当前 token");
    eq(env.rpcCount("lease.release"), 1, "按归属释放一次");
    eq(env.speech.cancelCount, 1, "manual-stop → reader.stop 恰一次");
    eq(env.task.finishReadTask(tok, "manual-stop"), false, "重复调用返回 false");
    eq(env.rpcCount("lease.release"), 1, "第二次不再释放");
    eq(env.speech.cancelCount, 1, "第二次不再 stop");
    eq(env.state.currentTaskToken, null, "current 保持已清除");
  });

  await test("B2 非当前 token：只失效自身，不动当前任务的 Reader/Lease/UI", () => {
    const env = makeEnv();
    const cur = setupCurrent(env);
    env.state.leaseHeld = true;
    env.state.leaseOwnerToken = cur;
    const other = env.task.createTaskToken("manual");   // active 但非当前
    eq(env.task.finishReadTask(other, "manual-stop"), false, "非当前返回 false");
    eq(other.active, false, "该 token 被失效");
    ok(env.state.currentTaskToken === cur, "当前任务不动");
    eq(cur.active, true, "当前 token 仍 active");
    eq(env.speech.cancelCount, 0, "不触碰 Reader（无 stop）");
    eq(env.rpcCount("lease.release"), 0, "不释放当前任务的 Lease");
  });

  await test("B3 当前 token 终止清理：pending/autoTask/Lease 归属一并复位", () => {
    const env = makeEnv();
    const tok = setupCurrent(env, "auto");
    env.state.autoTask = true;
    env.state.pendingRead = { revision: 7 };
    env.state.leasePending = true;
    env.state.leaseHeld = true;
    env.state.leaseOwnerToken = tok;
    eq(env.task.finishReadTask(tok, "natural-end"), true, "处理当前 token");
    eq(env.state.currentTaskToken, null, "current 清除");
    eq(tok.active, false, "token 失效");
    eq(env.state.autoTask, false, "autoTask 复位");
    eq(env.state.pendingRead, null, "pending 清理");
    eq(env.state.leasePending, false, "leasePending 复位");
    eq(env.state.leaseOwnerToken, null, "归属清除");
    eq(env.state.leaseHeld, false, "持有标志清除");
    eq(env.rpcCount("lease.release"), 1, "释放恰一次");
    eq(env.speech.cancelCount, 0, "natural-end 不再调用 reader.stop（Reader 已终态）");
  });

  await test("B4 归属不符（leaseOwnerToken≠token）：不释放他人 Lease", () => {
    const env = makeEnv();
    const tok = setupCurrent(env);
    const holder = env.task.createTaskToken("manual");   // 另一任务持有 Lease
    env.state.leaseHeld = true;
    env.state.leaseOwnerToken = holder;
    env.task.finishReadTask(tok, "manual-stop");
    eq(env.rpcCount("lease.release"), 0, "不得释放非本 token 的 Lease");
    eq(env.state.leaseHeld, true, "持有状态不被误清");
    ok(env.state.leaseOwnerToken === holder, "他人归属不动");
    eq(holder.active, true, "他人 token 不失效");
    eq(env.speech.cancelCount, 1, "终止原因仍执行 reader.stop");
  });

  // ------------------------------------------------------------------ G3
  console.log("\nG3 onStateChange 四重校验与终态终止（§3.2）");

  await test("C1 合法 meta：真实 pause/resume 链推进 phase（同一性/active/rev/status 全过）", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    const tok = await grantPlaying(env);
    eq(tok.phase, "playing", "起播即 playing");
    env.reader.pause();                       // 100ms 窗口内 → 同步 PAUSED（带 ownerToken）
    eq(env.state.readerState, "paused", "UI 同步 paused");
    eq(tok.phase, "paused", "phase → paused");
    eq(env.task.isAutoLocked(), true, "paused 仍锁定");
    env.reader.resume();
    eq(env.state.readerState, "playing", "UI 同步 playing");
    eq(tok.phase, "playing", "phase → playing");
    eq(env.rpcCount("lease.release"), 0, "pause/resume 不终止不释放");
  });

  await test("C2 rev 失配：迟到回调整条丢弃（不推进 phase、不改 UI）", () => {
    const env = makeEnv();
    const tok = setupCurrent(env);
    const stale = metaFor(env, tok, "playing", "playing");
    stale.rev = env.reader.getExecutionRev() + 1;   // 旧代次/错代次
    env.reader.onStateChange("playing", null, stale);
    eq(tok.phase, "pending", "phase 不推进");
    eq(env.state.readerState, "idle", "UI 不更新");
    ok(env.state.currentTaskToken === tok, "不终止当前任务");
    eq(env.rpcCount("lease.release"), 0, "不释放 Lease");
  });

  await test("C3 ownerToken 非当前：旧任务迟到回调整条丢弃", () => {
    const env = makeEnv();
    const cur = setupCurrent(env);
    env.state.leaseHeld = true;
    env.state.leaseOwnerToken = cur;
    env.reader.onStateChange("playing", null, metaFor(env, cur, "playing", "playing"));
    eq(env.state.readerState, "playing", "合法回调先建立可辨识基线");
    const oldTok = env.task.createTaskToken("manual");   // 非当前（模拟旧任务令牌）
    env.reader.onStateChange("idle", null, metaFor(env, oldTok, "idle", "natural"));
    ok(env.state.currentTaskToken === cur, "当前任务不被旧回调终止");
    eq(cur.active, true, "当前 token 不失效");
    eq(cur.phase, "playing", "phase 不被旧回调改动");
    eq(env.state.readerState, "playing", "连 UI 都不更新（整条丢弃）");
    eq(env.rpcCount("lease.release"), 0, "Lease 不被旧回调释放");
  });

  await test("C4 status 失配：meta.status 与实际状态不一致 → 丢弃", () => {
    const env = makeEnv();
    const tok = setupCurrent(env);
    const m = metaFor(env, tok, "paused", "paused");   // meta 声称 paused
    env.reader.onStateChange("playing", null, m);     // 实际发出 playing
    eq(tok.phase, "pending", "phase 不推进");
    eq(env.state.readerState, "idle", "UI 不更新");
  });

  await test("C5 null-owner 回调：仅被动 UI 同步——不终止、不清 token、不释放", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env);
    // stop() 清理后发出的 IDLE（ownerToken=null）
    env.reader.onStateChange("idle", null,
      { ownerToken: null, rev: env.reader.getExecutionRev(), status: "idle", reason: "stopped" });
    eq(env.state.readerState, "idle", "被动同步 UI");
    ok(env.state.currentTaskToken === tok, "不终止当前任务");
    eq(tok.active, true, "token 保持 active");
    eq(tok.phase, "playing", "phase 不被被动回调改动");
    eq(env.state.leaseHeld, true, "Lease 不被被动回调释放");
    eq(env.rpcCount("lease.release"), 0, "不发 release");
    // 防御：meta 整体缺失同样按 null-owner 被动处理
    env.reader.onStateChange("playing", null, null);
    ok(env.state.currentTaskToken === tok, "meta 缺失也不终止");
    eq(env.rpcCount("lease.release"), 0, "仍不发 release");
  });

  await test("C6 IDLE 终态（reason=natural）：经唯一入口终止并按归属释放", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env);
    const cancels = env.speech.cancelCount;
    env.reader.onStateChange("idle", null, metaFor(env, tok, "idle", "natural"));
    eq(env.state.currentTaskToken, null, "终止 → current 清除");
    eq(tok.active, false, "token 失效");
    eq(env.state.leaseOwnerToken, null, "归属清除");
    eq(env.state.leaseHeld, false, "持有清除");
    eq(env.rpcCount("lease.release"), 1, "按归属释放恰一次");
    eq(env.speech.cancelCount, cancels, "natural-end 不追加 reader.stop");
    eq(env.state.readerState, "idle", "UI 同步 idle");
    // 迟到重复回调：token 已失效 → 四重校验拦截，零副作用
    env.reader.onStateChange("idle", null, metaFor(env, tok, "idle", "natural"));
    eq(env.rpcCount("lease.release"), 1, "重复终态回调不再释放");
  });

  // ------------------------------------------------------------------ G4
  console.log("\nG4 not-allowed 去递归（§3.3）");

  await test("D1 手动任务 not-allowed：DORMANT + 单次 stop + 按归属释放，不递归", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env);
    env.state.activation = "AWAKE";          // 激活态（not-allowed 的权威覆盖对象）
    const cancelsBefore = env.speech.cancelCount;
    env.reader.onStateChange("error",
      "not-allowed: user gesture required",
      metaFor(env, tok, "error", "not-allowed"));
    eq(env.state.activation, "DORMANT", "转 DORMANT（事件最终权威）");
    eq(env.state.currentTaskToken, null, "原 token 终止");
    eq(tok.active, false, "token 失效");
    eq(env.rpcCount("lease.release"), 1, "按归属释放恰一次");
    eq(env.speech.cancelCount - cancelsBefore, 1,
      "reader.stop 恰一次——不因 IDLE 回调二次终止（去递归）");
    eq(env.state.leaseHeld, false, "Lease 归还（等待期不占约）");
    eq(env.state.pendingRead, null, "手动任务不建 pendingRead");
    eq(env.state.readerState, "idle", "stop 的 null-owner IDLE → 被动同步");
  });

  await test("D3 真实 utterance not-allowed 链路：Reader rev++ 后 meta 仍过校验，自动任务重建 pendingRead", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env, "auto");
    env.state.activation = "AWAKE";
    await env.wait(150);                     // 首句 100ms 排队窗 → 已提交
    eq(env.speech.speakCount, 1, "首句已提交 speak");
    const u = env.speech.lastUtterance;
    u.onerror({ error: "not-allowed" });      // 真实 Reader 链：rev++ → ERROR(meta) → 应用层
    eq(env.state.activation, "DORMANT", "转 DORMANT");
    eq(env.state.currentTaskToken, null, "自动任务终止");
    eq(tok.active, false, "token 失效");
    ok(env.state.pendingRead && env.state.pendingRead.revision === env.state.textRevision,
      "自动任务重建 pendingRead（唤醒后补读是唯一调度链）");
    eq(env.state.leasePending, false, "等待期不占约");
    eq(env.rpcCount("lease.release"), 1, "按归属释放恰一次");
    eq(env.speech.cancelCount, 4, "起播预清理 2 + Reader 自身 cancel 1 + 终止 stop 1（无递归）");
    eq(env.state.readerState, "idle", "终态 UI 同步 idle");
    // 复审核实事项 4：pendingRead 在 finishReadTask（内含同步 reader.stop →
    // null-owner IDLE）之后建立——此后任何迟到的 null-owner IDLE 只能被动
    // 同步 UI，不得清掉刚建立的恢复意图
    env.reader.onStateChange("idle", null,
      { ownerToken: null, rev: env.reader.getExecutionRev(), status: "idle", reason: "stopped" });
    ok(env.state.pendingRead && env.state.pendingRead.revision === env.state.textRevision,
      "后续 null-owner IDLE 不清 pendingRead（恢复意图存活）");
    eq(env.state.leasePending, false, "等待期仍不占约");
    eq(env.state.currentTaskToken, null, "IDLE 不复活任何 token");
  });

  // ------------------------------------------------------------------ G5
  console.log("\nG5 startRead 交接 / Lease 归属记录 / Stop（§2.3/§4）");

  await test("E1 起播链路：token 建立（pending 即锁）→ acquire → 获授记录归属 → PLAYING", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    env.task.startRead("manual");
    eq(env.rpcCount("lease.acquire"), 1, "发起一次 acquire");
    eq(env.rpcParams("lease.acquire").priority, "manual", "manual 抢占优先级");
    const tok = env.state.currentTaskToken;
    ok(tok && tok.active, "token 已建为当前");
    eq(tok.phase, "pending", "获授前 phase=pending");
    eq(env.state.leaseRequestToken, tok, "在途申请归属已记录");
    eq(env.state.autoTask, false, "manual → autoTask=false（旧字段随 token 更新）");
    eq(env.state.leaseHeld, false, "获授前不持约");
    eq(env.task.isAutoLocked(), true, "pending 阶段即锁定");
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    ok(env.state.leaseOwnerToken === tok, "Lease 归属记录 = 起播 token");
    eq(env.state.leaseHeld, true, "持有标志置位");
    eq(tok.phase, "playing", "起播成功 → playing");
    eq(env.state.readerState, "playing", "UI 同步 playing");
    eq(env.state.leaseRequestToken, null, "申请归属已清");
    eq(env.state.leaseEpoch, 1, "epoch fencing 前进");
    eq(env.speech.cancelCount, 2, "setText 内 stop 预清理 + play 内 cancel（引擎预清理）各一次");
    eq(env.task.isAutoLocked(), true, "playing 阶段锁定");
  });

  await test("E2 任务交接 A→B：先建 B、指向 B、失效 A、立即停 A 的 Reader、Lease 归属随任务移交", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    const A = await grantPlaying(env);
    env.task.startRead("manual");             // 朗读中再次起播 → 交接
    const B = env.state.currentTaskToken;
    ok(B !== A && B && B.active, "B 已建立为当前");
    eq(A.active, false, "A 被失效（先建 B 再失效 A 的终态）");
    eq(env.reader.state, "idle", "交接即停 A 的 Reader（复审退回修正：发声状态同步归零）");
    ok(env.state.leaseOwnerToken === B, "同会话 Lease 归属移交 B");
    eq(env.state.leaseHeld, true, "停 A 不释放 Lease（归属已归 B）");
    eq(env.rpcCount("lease.release"), 0, "交接零 release");
    eq(env.state.leaseRequestToken, B, "在途申请归属 = B");
    eq(B.phase, "pending", "B 尚在申请中");
    eq(env.state.autoTask, false, "autoTask 随 B（manual）");
    eq(env.task.isAutoLocked(), true, "交接窗口仍锁定");
    eq(env.rpcCount("lease.acquire"), 2, "B 发起新 acquire");
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    eq(B.phase, "playing", "B 起播成功");
    ok(env.state.leaseOwnerToken === B, "归属确认仍为 B");
    eq(env.state.readerState, "playing", "UI 同步");
    eq(env.speech.cancelCount, 5, "A 起播预清理 2 + 交接停 A 1 + B 起播预清理 2");
    eq(A.active, false, "A 不可能复活");
  });

  await test("E3 Stop 后迟到获授：不启动 Reader，立即归还迟到 Lease", async () => {
    const env = makeEnv();
    env.task.startRead("manual");
    const T = env.state.currentTaskToken;
    eq(env.state.leaseRequestToken, T, "申请在途");
    const gen0 = env.state.readStopGen;
    env.click("stop");                        // 真实派发：Stop → 作废在途 acquire
    eq(env.state.readStopGen, gen0 + 1, "Stop 递增停止代次");
    eq(env.state.currentTaskToken, null, "当前任务终止");
    eq(T.active, false, "token 失效");
    eq(env.state.leaseRequestToken, null, "申请归属已随终止清除");
    eq(env.rpcCount("lease.release"), 0, "尚未获授 → 无 release");
    env.respond("lease.acquire", { held: true, epoch: 2 });   // 迟到获授
    await env.flush();
    eq(env.rpcCount("lease.release"), 1, "迟到获授立即归还");
    eq(env.state.leaseHeld, false, "不留持有标志");
    ok(env.state.readerState !== "playing", "绝不为已终止任务启动 Reader");
    eq(env.state.currentTaskToken, null, "current 不被迟到响应污染");
    eq(env.state.leaseEpoch, 2, "epoch fencing 仍前进");
  });

  await test("E4 Stop（真实点击）：唯一入口终止 + 按归属释放 + 词表 reason", async () => {
    const env = makeEnv();
    const T = await grantPlaying(env);
    env.state.pendingRead = { revision: 3 };   // 由点击分支与 finish 共同清理
    const gen0 = env.state.readStopGen;
    env.click("stop");
    eq(env.state.currentTaskToken, null, "终止 → current 清除");
    eq(T.active, false, "token 失效");
    eq(env.state.leaseOwnerToken, null, "归属清除");
    eq(env.state.leaseHeld, false, "持有清除");
    eq(env.rpcCount("lease.release"), 1, "按归属释放恰一次");
    eq(env.rpcParams("lease.release").reason, "voluntary", "RPC reason 沿用 Host 词表");
    eq(env.state.readStopGen, gen0 + 1, "Stop 递增停止代次");
    eq(env.state.pendingRead, null, "pending 清理（不补读）");
    ok(env.state.readerState === "idle", "UI 终态 idle");
  });

  await test("E5 空句子起播失败：token 终止（start-failed）+ Lease 归还，不遗留锁定", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    env.state.text = "   ";                   // 纯空白 → splitSentences 得 0 句
    env.task.startRead("manual");
    const T = env.state.currentTaskToken;
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    eq(env.state.currentTaskToken, null, "起播失败必须终止 token");
    eq(T.active, false, "token 失效");
    eq(env.rpcCount("lease.release"), 1, "空句子不占约（归还恰一次）");
    eq(env.state.leaseHeld, false, "不留持有");
    eq(env.task.isAutoLocked(), false, "失败后不得遗留锁定");
    eq(env.state.readerState, "idle", "UI 终态");
  });

  await test("E6 交接后 B acquire 失败：A 停声不复活、B 终止解锁、继承 Lease 按归属归还", async () => {
    const env = makeEnv();
    const A = await grantPlaying(env);
    await env.wait(150);                     // 首句 100ms 排队窗 → A 真实发声（基线）
    eq(env.speech.speakCount, 1, "A 首句已提交 speak（发声基线）");
    env.state.autoLock = true;
    env.task.startRead("manual");               // 交接 B
    const B = env.state.currentTaskToken;
    eq(env.reader.state, "idle", "交接即停 A 的 Reader（发声状态归零）");
    env.respond("lease.acquire", { held: false, denied: true });   // B 被拒（异常路径）
    await env.flush();
    await env.wait(150);                     // 若 A 未停或 B 起播，此窗口必然产生新 speak
    eq(env.speech.speakCount, 1, "交接后无任何新发声（A 后续句不提交、B 不起播）");
    ok(A.active === false, "A 已失效（交接时）");
    eq(B.active, false, "acquire 失败 → B 终止（R1.2 L297-298：不留 active pending token）");
    eq(env.state.currentTaskToken, null, "currentTaskToken 清空");
    eq(env.task.isAutoLocked(), false, "解锁——失败的起播尝试不留锁定");
    eq(env.state.leaseHeld, false, "B 继承的 Lease 已释放");
    eq(env.rpcCount("lease.release"), 1, "按归属归还恰一次（leaseOwnerToken===B）");
    eq(env.state.leaseOwnerToken, null, "归属清除");
    eq(env.state.leaseRequestToken, null, "在途申请归属已清");
    eq(env.state.errorKey, "errLeaseBusy", "manual → 通道 C 反馈（既有行为不变）");
    eq(env.state.readerState, "idle", "A 不得复活朗读（界面与发声一致）");
  });

  await test("E7 交接后旧任务的迟到响应：不清新任务的 leaseRequestToken、不启动 Reader", async () => {
    const env = makeEnv();
    await grantPlaying(env);                    // A 已起播（其请求已被消费）
    await env.wait(150);                        // A 首句真实发声（基线）
    eq(env.speech.speakCount, 1, "A 首句已提交 speak（发声基线）");
    env.task.startRead("manual");               // 交接 B
    const B = env.state.currentTaskToken;
    env.task.startRead("manual");               // 再交接 C → 请求队列 [B, C]
    const C = env.state.currentTaskToken;
    ok(C !== B && B && C && C.active, "C 为当前、B 已失效");
    ok(env.state.leaseRequestToken === C, "在途申请归属 = C");
    env.respond("lease.acquire", { held: true, epoch: 1 });   // B 的迟到响应（队首）
    await env.flush();
    ok(env.state.leaseRequestToken === C, "B 的迟到响应不清 C 的申请归属（身份判断）");
    ok(env.state.currentTaskToken === C, "C 仍为当前");
    eq(C.phase, "pending", "C 未被旧响应误启动");
    eq(env.reader.state, "idle", "Reader 不因旧响应发声");
    eq(env.speech.speakCount, 1, "旧响应不产生任何新发声");
    env.respond("lease.acquire", { held: true, epoch: 1 });   // C 自己的响应
    await env.flush();
    eq(C.phase, "playing", "C 随后正常起播");
    eq(env.state.leaseRequestToken, null, "C 响应清理自己的归属");
    ok(env.state.leaseOwnerToken === C, "归属记录 = C");
  });

  await test("E8 语音清单未就绪：仅挂 pendingStart，不建 token、不锁、不占 Lease（2B 前已知边界）", async () => {
    const env = makeEnv();
    env.state.voices = [];                      // 清单为空（window.speechSynthesis 存在）
    env.task.startRead("manual");
    eq(env.state.pendingStart, "manual", "起播请求挂起为 pendingStart");
    eq(env.state.currentTaskToken, null, "无任务 token（等待语音清单阶段不构成受保护任务）");
    eq(env.task.isAutoLocked(), false, "该阶段不锁定（AutoLock 自 2B 的 pendingStart token 化起生效）");
    eq(env.state.autoTask, false, "无 autoTask");
    eq(env.state.leasePending, false, "不占约");
    eq(env.rpcCount("lease.acquire"), 0, "不发 acquire");
    eq(env.speech.speakCount, 0, "不发声");
    eq(env.speech.cancelCount, 0, "无引擎操作");
    // 清单就绪 → 消费 pendingStart：此时才创建任务 token 并起播
    //（refreshVoices 未对外暴露：经产品加载期绑定的 onvoiceschanged 触发真实路径）
    env.speech.onvoiceschanged();
    ok(!env.state.pendingStart, "pendingStart 已被清单就绪路径消费");
    eq(env.rpcCount("lease.acquire"), 1, "消费时发起唯一一次 acquire");
    eq(env.state.currentTaskToken && env.state.currentTaskToken.phase, "pending",
      "消费时创建任务 token（pending 阶段）");
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    ok(env.state.currentTaskToken, "任务 token 已建立");
    eq(env.state.currentTaskToken.kind, "manual", "kind 随原请求");
    eq(env.state.currentTaskToken.phase, "playing", "正常起播");
    ok(env.state.leaseOwnerToken === env.state.currentTaskToken, "归属记录 = 消费时创建的 token");
    eq(env.state.pendingStart, null, "pendingStart 保持空");
    eq(env.rpcCount("lease.acquire"), 1, "全程仅一次 acquire");
  });

  await test("E9 身份防线独立验证：代次全等但 token 已失效 → 迟到获授归还、不起播", async () => {
    const env = makeEnv();
    env.task.startRead("manual");               // A：acquire 在途，暂不响应
    const A = env.state.currentTaskToken;
    const intentBefore = env.state.readIntent;
    const stopBefore = env.state.readStopGen;
    eq(env.pendingRpc("lease.acquire"), 1, "acquire 请求在途");
    // 经探针直接终止：finishReadTask 不动 readIntent/readStopGen → 两道代次防线
    // 均将放行，唯一可能的拦截是 token 身份分支（isCurrentTaskToken）
    env.task.finishReadTask(A, "manual-stop");
    eq(env.state.readIntent, intentBefore, "readIntent 未变");
    eq(env.state.readStopGen, stopBefore, "readStopGen 未变");
    eq(env.state.currentTaskToken, null, "current 已清");
    eq(A.active, false, "token 已失效");
    eq(env.state.leaseRequestToken, null, "在途申请归属已随任务清理");
    env.respond("lease.acquire", { held: true, epoch: 1 });   // A 的迟到获授
    await env.flush();
    // 代次全等（上方断言）→ stop-gen/intent 分支都不成立；迟到获授的归还
    //（release=1）只存在于身份分支内 → 本组断言唯一证明身份防线被执行
    eq(env.state.readIntent, intentBefore, "响应不改 readIntent");
    eq(env.state.readStopGen, stopBefore, "响应不改 readStopGen");
    eq(env.state.leaseRequestToken, null, "身份分支不恢复申请归属（不被错误恢复）");
    eq(env.state.currentTaskToken, null, "current 不被旧响应复活");
    eq(env.rpcCount("lease.release"), 1, "迟到获授被归还（身份分支独有动作）");
    eq(env.state.leaseHeld, false, "归还后不持有");
    eq(env.state.leaseOwnerToken, null, "无归属残留");
    eq(env.reader.state, "idle", "Reader 不起播");
    eq(env.speech.speakCount, 0, "无任何发声");
  });

  await test("E10 auto acquire 被拒：token 终止解锁、pendingRead 承载恢复、唤醒后全新 token 起播", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    env.state.timelyVoice = true;               // resumePendingRead 的 §4.2 守卫
    env.task.startRead("auto");
    const T1 = env.state.currentTaskToken;
    ok(T1 && T1.kind === "auto", "auto 任务建立");
    eq(env.task.isAutoLocked(), true, "pending 阶段锁定");
    env.respond("lease.acquire", { held: false });   // 被拒
    await env.flush();
    eq(T1.active, false, "1-2. 被拒 → 本次 token 终止（不留 active pending token）");
    eq(env.state.currentTaskToken, null, "3+6. current 清空，等待期无 active token");
    eq(env.task.isAutoLocked(), false, "4. AutoLock 解除");
    ok(env.state.pendingRead && env.state.pendingRead.revision === env.state.textRevision,
      "5. pendingRead 保存恢复意图");
    eq(env.state.leasePending, false, "不制造「仍在申请 Lease」假状态（复审裁定）");
    eq(env.state.errorKey, "", "auto 被拒保持静默（§10.2，无通道 C 报错）");
    eq(env.rpcCount("lease.acquire"), 1, "仅一次申请");
    // 7. 唤醒事件 → 真实手势路径（document click 委托 → onAction + wake + resumePendingRead）
    env.click("pause");
    eq(env.state.activation, "AWAKE", "手势唤醒");
    ok(!env.state.pendingRead, "resumePendingRead 已消费恢复意图");
    eq(env.rpcCount("lease.acquire"), 2, "重新申请（新 startRead）");
    const T2 = env.state.currentTaskToken;
    ok(T2 && T2 !== T1 && T2.active, "8. 全新 token（不是复活 T1）");
    ok(T2.id > T1.id, "token id 单调递增");
    eq(T2.phase, "pending", "新任务申请中");
    eq(env.task.isAutoLocked(), true, "新任务按新 token 上锁（autoLock 开）");
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    eq(T2.phase, "playing", "9. 新 token 正常起播");
    ok(env.state.leaseOwnerToken === T2, "归属 = 新 token");
    eq(env.rpcCount("lease.release"), 0, "全程无 release（fresh 场景从未持有）");
  });

  // ------------------------------------------------------------------ G6
  console.log("\nG6 真实自然读完链路（端到端）");

  await test("F1 两句播完 → natural-end 经唯一入口终止并释放（reader 不再被 stop）", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    const T = await grantPlaying(env);
    await env.wait(150);                      // 首句 100ms 排队窗
    eq(env.speech.speakCount, 1, "首句已提交");
    env.speech.lastUtterance.onend();         // → 第二句直接提交（无 timer）
    eq(env.speech.speakCount, 2, "第二句已提交");
    env.speech.lastUtterance.onend();         // → index 越界 → IDLE natural（带归属）
    eq(env.state.currentTaskToken, null, "自然读完 → 终止");
    eq(T.active, false, "token 失效");
    eq(env.state.leaseOwnerToken, null, "归属清除");
    eq(env.state.leaseHeld, false, "持有清除");
    eq(env.rpcCount("lease.release"), 1, "按归属释放恰一次");
    eq(env.speech.cancelCount, 2, "仅起播预清理两次——natural-end 不追加 stop");
    eq(env.state.readerState, "idle", "UI 终态 idle");
    eq(env.task.isAutoLocked(), false, "读完解锁");
  });

  // ------------------------------------------------------------------ G7
  console.log("\nG7 第二批 B：应用层生命周期出口收敛与边界用例 (H1-H12)");

  await test("H1 loseLease：双场景（常规 owner===current 与陈旧 owner≠current）终止/解锁/停/归属清零/zero release", async () => {
    // 场景①：常规 owner === current（经真实 lease.changed granted 入口进入 loseLease）
    const env1 = makeEnv({ boot: true });
    env1.boot();
    const tok1 = await grantPlaying(env1);
    env1.state.leaseHeld = true;
    env1.state.leaseOwnerToken = tok1;
    env1.fireEvent("lease.changed", { epoch: 1, reason: "granted" }, 10);
    eq(env1.state.leaseHeld, false, "held 清除");
    eq(env1.state.leaseOwnerToken, null, "归属清零");
    eq(env1.state.currentTaskToken, null, "current 终止清空");
    eq(tok1.active, false, "token 失效");
    eq(env1.rpcCount("lease.release"), 0, "held=false 零 voluntary release (G2)");
    eq(env1.state.errorKey, "errLeaseLost", "通道 C 提示设置");

    // 场景②：陈旧态 current = B, owner = A, held = true
    const env2 = makeEnv({ boot: true });
    env2.boot();
    const A = setupCurrent(env2, "manual");
    env2.state.leaseHeld = true;
    env2.state.leaseOwnerToken = A;
    const B = setupCurrent(env2, "manual");
    env2.state.currentTaskToken = B;
    env2.fireEvent("lease.changed", { epoch: 1, reason: "granted" }, 10);
    eq(env2.state.leaseHeld, false, "held 清除");
    eq(env2.state.leaseOwnerToken, null, "陈旧 owner 经出口保证无条件清零");
    eq(env2.state.currentTaskToken, null, "current 终止清空");
    eq(B.active, false, "B 失效");
    eq(env2.rpcCount("lease.release"), 0, "零 voluntary release");
  });

  await test("H2 preempting：双场景（常规与陈旧 owner≠current）终止/解锁/preempt_ack计数/epoch fencing", async () => {
    // 场景①：常规 preempting
    const env1 = makeEnv({ boot: true });
    env1.boot();
    const tok1 = await grantPlaying(env1);
    env1.state.leaseHeld = true;
    env1.state.leaseOwnerToken = tok1;
    env1.fireEvent("lease.changed", { epoch: 1, reason: "preempting" }, 10);
    eq(env1.state.leaseHeld, false, "held 清除");
    eq(env1.state.leaseOwnerToken, null, "归属清零");
    eq(env1.state.currentTaskToken, null, "current 清空");
    eq(tok1.active, false, "token 失效");
    eq(env1.rpcCount("lease.release"), 1, "正好发一次让位确认");
    eq(env1.rpcParams("lease.release").reason, "preempt_ack", "reason 为 preempt_ack");
    eq(env1.state.errorKey, "errLeaseLost", "通道 C 提示");

    // 场景②：陈旧 owner A ≠ current B
    const env2 = makeEnv({ boot: true });
    env2.boot();
    const A = setupCurrent(env2, "manual");
    env2.state.leaseHeld = true;
    env2.state.leaseOwnerToken = A;
    const B = setupCurrent(env2, "manual");
    env2.state.currentTaskToken = B;
    env2.fireEvent("lease.changed", { epoch: 1, reason: "preempting" }, 10);
    eq(env2.state.leaseHeld, false, "held 清除");
    eq(env2.state.leaseOwnerToken, null, "陈旧 owner 出口保证清零");
    eq(env2.rpcCount("lease.release"), 1, "让位确认恰一次");
    eq(env2.rpcParams("lease.release").reason, "preempt_ack", "reason 为 preempt_ack");

    // 场景③：epoch fencing 过期事件丢弃
    const env3 = makeEnv({ boot: true });
    env3.boot();
    env3.state.leaseEpoch = 5;
    env3.state.leaseHeld = true;
    env3.fireEvent("lease.changed", { epoch: 2, reason: "preempting" }, 10);
    eq(env3.state.leaseHeld, true, "过期事件被 fencing 丢弃，held 不变");
    eq(env3.rpcCount("lease.release"), 0, "过期事件被丢弃，不发让位确认");
  });

  await test("H3 断连：三场景（常规任务、无任务+owner残留、陈旧owner≠current）单次stop、release=0、不自动恢复", async () => {
    // 场景①：常规有任务断连
    const env1 = makeEnv({ boot: true });
    env1.boot();
    const tok1 = await grantPlaying(env1);
    await env1.wait(150);                    // 首句 100ms 排队窗 → 已提交（发声基线）
    const c0_1 = env1.speech.cancelCount;
    env1.fireConn("disconnected");
    eq(env1.speech.cancelCount - c0_1, 1, "仅 stop 恰一次（防双停）");
    eq(env1.state.currentTaskToken, null, "current 清空");
    eq(tok1.active, false, "token 失效");
    eq(env1.rpcCount("lease.release"), 0, "断连零 release RPC");
    eq(env1.state.leaseOwnerToken, null, "归属清零");
    // 重连 sync 不自动恢复
    env1.fireConn("connected");
    env1.respond("sync", {});
    await env1.flush();
    eq(env1.rpcCount("lease.acquire"), 1, "重连后未自动发起新 acquire");
    eq(env1.speech.speakCount, 1, "未自动发声恢复");

    // 场景②：无任务 + 残留 owner（补 B2 无任务兜底与出口保证）
    const env2 = makeEnv({ boot: true });
    env2.boot();
    env2.state.connected = true;
    env2.state.leaseHeld = true;
    const ghost = env2.task.createTaskToken("manual");
    env2.state.leaseOwnerToken = ghost;
    env2.state.currentTaskToken = null;
    const c0_2 = env2.speech.cancelCount;
    env2.fireConn("disconnected");
    eq(env2.speech.cancelCount - c0_2, 1, "无任务情形下兜底 stop 恰一次");
    eq(env2.state.leaseOwnerToken, null, "残留 owner 经出口保证清零");
    eq(env2.state.leaseHeld, false, "held 清除");
    eq(env2.rpcCount("lease.release"), 0, "零 release RPC");

    // 场景③：owner ≠ current
    const env3 = makeEnv({ boot: true });
    env3.boot();
    const A = setupCurrent(env3, "manual");
    env3.state.leaseHeld = true;
    env3.state.leaseOwnerToken = A;
    const B = setupCurrent(env3, "manual");
    env3.state.currentTaskToken = B;
    const c0_3 = env3.speech.cancelCount;
    env3.fireConn("disconnected");
    eq(env3.speech.cancelCount - c0_3, 1, "单次 stop");
    eq(env3.state.leaseOwnerToken, null, "出口保证清零");
    eq(env3.state.currentTaskToken, null, "current 清空");
  });

  await test("H4 denial-wait 断连与重连重申：Q3 全链（pendingRead保留、无源 token、重连不自动恢复、重连后重申起播）", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    env.state.timelyVoice = true;
    env.task.startRead("auto");
    const T1 = env.state.currentTaskToken;
    env.respond("lease.acquire", { held: false }); // 拒绝态
    await env.flush();
    ok(env.state.pendingRead, "refused 态保留 pendingRead");

    // 断连（显式建立 wasConnected=true 前置，不依赖 makeEnv 默认值）
    env.state.connected = true;
    env.fireConn("disconnected");
    eq(env.state.connected, false, "断连处理已发生（wasConnected && !connected）");
    eq(env.state.currentTaskToken, null, "current 清空");
    eq(env.rpcCount("lease.release"), 0, "断连零 release");
    ok(env.state.pendingRead, "断连后 pendingRead 依然保留 (Q3)");

    // 重连
    env.fireConn("connected");
    env.respond("sync", {});
    await env.flush();
    eq(env.rpcCount("lease.acquire"), 1, "重连后不自动恢复acquire，保持 1");

    // 外部事件 released 触发 resumePendingRead（补读调度以 AWAKE 为前提）
    env.state.activation = "AWAKE";
    env.fireEvent("lease.changed", { epoch: 1, reason: "released" }, 1);
    await env.flush();
    eq(env.rpcCount("lease.acquire"), 2, "重新发起 acquire");
    const T2 = env.state.currentTaskToken;
    ok(T2 && T2 !== T1 && T2.active, "建立全新 token T2");
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    eq(T2.phase, "playing", "新 token 正常起播");
  });

  await test("H5 timely-off · pending 阶段：终止/解锁/pendingRead清/autoTask清/autoLock不变/迟到归还不起播", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    env.task.startRead("auto");
    const tok = env.state.currentTaskToken;
    env.state.pendingRead = { revision: 1 };
    env.state.autoTask = true;

    // 关 timelyVoice (OFF)
    env.changeEl("chkTimely", false);
    eq(env.state.timelyVoice, false, "timelyVoice 置为 false");
    eq(env.state.currentTaskToken, null, "token 终止");
    eq(tok.active, false, "token 失效");
    eq(env.state.pendingRead, null, "pendingRead 清");
    eq(env.state.autoTask, false, "autoTask 清");
    eq(env.state.autoLock, true, "autoLock 值保持不变");
    eq(env.speech.cancelCount, 1, "timely-off 触发 stop");

    // 迟到 acquire 获授喂入
    env.respond("lease.acquire", { held: true, epoch: 1 });
    await env.flush();
    eq(env.rpcCount("lease.release"), 1, "迟到获授归还");
    eq(env.speech.speakCount, 0, "迟到获授不起播");
    await env.wait(250);
    eq(env.speech.speakCount, 0, "250ms 后稳定无发声");
  });

  await test("H6 timely-off · playing 阶段：终止/解锁/单次stop/voluntary release=1/autoLock不变/无复活", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    const tok = await grantPlaying(env);
    await env.wait(150);                     // 首句 100ms 排队窗 → 已提交（发声基线）
    eq(tok.phase, "playing", "playing 阶段确认");
    const c0 = env.speech.cancelCount;

    env.changeEl("chkTimely", false);
    eq(env.state.currentTaskToken, null, "终止当前 token");
    eq(tok.active, false, "token 失效");
    eq(env.state.autoLock, true, "autoLock 不变");
    eq(env.rpcCount("lease.release"), 1, "voluntary release 恰一次");
    eq(env.speech.cancelCount - c0, 1, "timely-off 仅追加一次 stop");
    await env.wait(250);
    eq(env.speech.speakCount, 1, "稳定无复活发声");
  });

  await test("H7 timely-off · paused 阶段：phase=paused前置确认/终止/autoLock不变/延迟无副作用", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    const tok = await grantPlaying(env);
    await env.wait(150);                     // 首句 100ms 排队窗 → 已提交（发声基线）
    env.click("pause");   // 真实 click → data-action="pause" → onAction → reader.pause()
    eq(env.state.readerState, "paused", "UI 状态 paused");
    eq(tok.phase, "paused", "真实 Pause 委托链更新 token phase");

    env.changeEl("chkTimely", false);
    eq(env.state.currentTaskToken, null, "终止");
    eq(env.state.autoLock, true, "autoLock 不变");
    eq(env.rpcCount("lease.release"), 1, "归还一次");
    await env.wait(250);
    eq(env.speech.speakCount, 1, "稳定无复活");
  });

  await test("H8a Stop 无 token · pendingRead：拒绝态下点击stop清pendingRead，唤醒后不再补读", async () => {
    const env = makeEnv();
    env.state.autoLock = true;
    env.state.timelyVoice = true;
    env.task.startRead("auto");
    env.respond("lease.acquire", { held: false }); // 拒绝态，pendingRead 挂起
    await env.flush();
    ok(env.state.pendingRead, "pendingRead 存在");

    // 点击 Stop
    env.click("stop");
    eq(env.state.pendingRead, null, "Stop 清除 pendingRead");

    // 唤醒手势
    env.click("pause");
    eq(env.rpcCount("lease.acquire"), 1, "Stop 后不补读，acquire 计数保持 1");
  });

  await test("H8b Stop 无 token · pendingStart=\"manual\"：清单空时起播挂起 -> click stop -> 清单恢复不得起播", async () => {
    const env = makeEnv();
    env.state.voices = [];                   // 页面侧清单同步为空（判定条件）
    env.speech.voiceList = []; // 清单空
    env.task.startRead("manual");
    eq(env.state.pendingStart, "manual", "挂起为 pendingStart manual");
    eq(env.state.currentTaskToken, null, "无 token");

    // 点击 Stop
    env.click("stop");
    eq(env.state.pendingStart, null, "Stop 清除 pendingStart manual");

    // 清单恢复就绪
    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.speech.speakCount, 0, "Stop 后清单就绪不得起播 (Q2 真实泄漏修复证明)");
    eq(env.state.currentTaskToken, null, "无任务 token 建立");
  });

  await test("H8c Stop · token活跃 + pendingStart=\"manual\"：finish A后pendingStart亦清，清单恢复不起播", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env);
    await env.wait(150);                     // 首句 100ms 排队窗 → 已提交（发声基线）
    env.speech.voiceList = [];
    env.state.pendingStart = "manual";

    // 点击 Stop
    env.click("stop");
    eq(env.state.currentTaskToken, null, "token 终止");
    eq(env.state.pendingStart, null, "无条件版 Stop 同时清除 active token 下的 pendingStart");

    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.speech.speakCount, 1, "仅起播1次，后续未复活起播");
  });

  await test("H9 pendingStart=\"auto\" + Stop：双清锁定，清单恢复不起播，E8守卫维持", async () => {
    const env = makeEnv();
    env.state.voices = [];                   // 页面侧清单同步为空（判定条件）
    env.speech.voiceList = [];
    env.task.startRead("auto");
    eq(env.state.pendingStart, "auto", "挂起 auto");

    env.click("stop");
    eq(env.state.pendingStart, null, "Stop 清除 auto pendingStart");

    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.speech.speakCount, 0, "不起播");
  });

  await test("H10 Q5 归属清理契约（探针直调）：owner===token && held=false -> owner=null且release=0；held=true -> release=1", async () => {
    // 场景①：held = false -> finish 不发 RPC 但清 owner
    const env1 = makeEnv();
    const tok1 = setupCurrent(env1);
    env1.state.leaseHeld = false;
    env1.state.leaseOwnerToken = tok1;
    env1.task.finishReadTask(tok1, "manual-stop");
    eq(env1.state.leaseOwnerToken, null, "归属无条件清零");
    eq(env1.rpcCount("lease.release"), 0, "held=false 零 release RPC");

    // 场景②：held = true -> finish 发 release=1
    const env2 = makeEnv();
    const tok2 = setupCurrent(env2);
    env2.state.leaseHeld = true;
    env2.state.leaseOwnerToken = tok2;
    env2.task.finishReadTask(tok2, "manual-stop");
    eq(env2.state.leaseOwnerToken, null, "归属清零");
    eq(env2.rpcCount("lease.release"), 1, "held=true 发 release=1");
  });

  await test("H11 reader-error 真实 ERROR meta 链路：手动任务 reader-error 终止/release=1/cancelCount不变/state=error；auto任务不重排pendingRead", async () => {
    // 场景①：手动任务
    const env1 = makeEnv();
    env1.state.autoLock = true;
    const tok1 = await grantPlaying(env1, "manual");
    await env1.wait(150);                    // 首句 100ms 排队窗 → 已提交（真实 utterance 基线）
    const c0 = env1.speech.cancelCount;
    // 经真实的 Reader utterance onerror 触发应用层 onStateChange 完整链路
    const u1 = env1.speech.lastUtterance;
    u1.onerror({ error: "network" });
    eq(env1.state.readerState, "error", "Reader 状态为 error");
    eq(env1.state.currentTaskToken, null, "任务终止，current 清空");
    eq(tok1.active, false, "token 失效");
    eq(env1.rpcCount("lease.release"), 1, "按归属释放一次");
    eq(env1.speech.cancelCount - c0, 0, "reader-error 不入 NEEDS_STOP，cancelCount 不变 (对照 D1 not-allowed)");

    // 场景②：auto 任务
    const env2 = makeEnv();
    env2.state.autoLock = true;
    env2.state.timelyVoice = true;
    const tok2 = await grantPlaying(env2, "auto");
    await env2.wait(150);                    // 首句 100ms 排队窗 → 已提交（真实 utterance 基线）
    const u2 = env2.speech.lastUtterance;
    const acq0 = env2.rpcCount("lease.acquire");
    u2.onerror({ error: "network" });
    eq(env2.state.currentTaskToken, null, "auto 任务终止");
    eq(env2.state.pendingRead, null, "自动任务 reader-error 不重建 pendingRead (与 D3 not-allowed 分流对照)");
    eq(env2.rpcCount("lease.acquire"), acq0, "auto reader-error 不新发 acquire");
  });

  await test("H12 规则5：token终止清理 pendingStart=\"auto\"，清单恢复不起播", async () => {
    const env = makeEnv();
    const tok = await grantPlaying(env);
    await env.wait(150);                     // 首句 100ms 排队窗 → 已提交（发声基线）
    env.speech.voiceList = [];
    env.state.pendingStart = "auto"; // 模拟交接或并发挂起中的 auto pendingStart

    env.task.finishReadTask(tok, "manual-stop");
    eq(env.state.pendingStart, null, "规则5 清除 pendingStart auto");

    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.speech.speakCount, 1, "仅起播初始1次，pendingStart 清除后清单恢复不起播");
  });

  await test("H13 G1 断连清除 pendingStart=auto：清单就绪不得起播", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.connected = true;
    env.state.voices = [];
    env.speech.voiceList = [];
    env.task.startRead("auto");
    eq(env.state.pendingStart, "auto", "挂起 auto");
    eq(env.state.currentTaskToken, null, "挂起阶段无 token");
    eq(env.rpcCount("lease.acquire"), 0, "挂起阶段零 acquire");

    env.fireConn("disconnected");
    eq(env.state.connected, false, "断连处理已发生");
    eq(env.state.pendingStart, null, "断连清除 auto pendingStart");
    eq(env.state.currentTaskToken, null, "无 token");
    eq(env.rpcCount("lease.release"), 0, "断连零 release");

    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.rpcCount("lease.acquire"), 0, "清单就绪不得 acquire");
    eq(env.speech.speakCount, 0, "清单就绪不得起播");
    eq(env.state.currentTaskToken, null, "不得建立 token");
  });

  await test("H14 G1 manual 对照：断连保留 pendingStart=manual", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.connected = true;
    env.state.voices = [];
    env.speech.voiceList = [];
    env.task.startRead("manual");
    eq(env.state.pendingStart, "manual", "挂起 manual");

    env.fireConn("disconnected");
    eq(env.state.connected, false, "断连处理已发生");
    eq(env.state.pendingStart, "manual", "manual 意图保留");
    eq(env.state.currentTaskToken, null, "无 token");
    eq(env.rpcCount("lease.acquire"), 0, "无 acquire");
    eq(env.speech.speakCount, 0, "无 speak");

    env.click("stop");
    eq(env.state.pendingStart, null, "Stop 清理 manual pendingStart");
  });

  await test("H15 G2 空文本主清理：清空后新文本 + 清单就绪不复活", async () => {
    const env = makeEnv();
    env.state.voices = [];
    env.speech.voiceList = [];
    env.task.startRead("auto");
    eq(env.state.pendingStart, "auto", "挂起 auto");
    const acq0 = env.rpcCount("lease.acquire");
    const speak0 = env.speech.speakCount;

    env.inputText("");                       // 真实 input 委托 → commitText
    eq(env.state.text, "", "文本已清空");
    eq(env.state.pendingStart, null, "空文本清除 auto pendingStart");

    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    env.inputText("新文本。");
    env.speech.onvoiceschanged();
    await env.flush();
    await env.wait(100);
    eq(env.rpcCount("lease.acquire"), acq0, "无新增 acquire");
    eq(env.speech.speakCount, speak0, "无新增 speak");
    eq(env.state.currentTaskToken, null, "无 token");
  });

  await test("H16 G2 消费防护：auto + 空文本在清单就绪时清除；manual 保留", async () => {
    const env = makeEnv();
    env.state.text = "";
    env.state.pendingStart = "auto";
    env.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env.speech.onvoiceschanged();
    eq(env.state.pendingStart, null, "auto 意图清除");
    eq(env.rpcCount("lease.acquire"), 0, "无 acquire");
    eq(env.speech.speakCount, 0, "无 speak");

    const env2 = makeEnv();
    env2.state.text = "";
    env2.state.pendingStart = "manual";
    env2.speech.voiceList = [{ voiceURI: "v:zh", name: "Zh Voice", lang: "zh-CN" }];
    env2.speech.onvoiceschanged();
    eq(env2.state.pendingStart, "manual", "manual 意图保留");
    eq(env2.rpcCount("lease.acquire"), 0, "manual 空文本无 acquire");
    eq(env2.speech.speakCount, 0, "manual 空文本无 speak");
    env2.state.pendingStart = null;          // 用例结束清理
  });

  // ------------------------------------------------------------------ G8
  console.log("\nG8 C 批：自动广播丢弃门 / 替换事务 / Reader 故障与重入");

  await test("U1 锁内 playing：自动广播丢弃（文本/版本/speak 不变，诊断快照）", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    const tok = await grantPlaying(env, "manual");
    const text0 = env.state.text, rev0 = env.state.textRevision, speak0 = env.speech.speakCount;
    env.fireEvent("clipboard.changed", { text: "锁内新文本。" }, 7);
    eq(env.state.text, text0, "文本不变");
    eq(env.state.textRevision, rev0, "版本不变");
    eq(env.speech.speakCount, speak0, "无新 speak");
    eq(env.state.autoLockDiscardCount, 1, "丢弃计数+1");
    eq(env.state.autoLockLastDiscard.phase, "playing", "快照 phase=playing");
    eq(env.state.autoLockLastDiscard.taskId, tok.id, "快照 taskId");
    eq(env.state.lastEventSeq, 7, "事件序号推进");
  });

  await test("U2 锁内 paused：自动广播仍丢弃", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    const tok = await grantPlaying(env, "manual");
    tok.phase = "paused";
    const text0 = env.state.text;
    env.fireEvent("clipboard.changed", { text: "暂停期新文本。" }, 8);
    eq(env.state.text, text0, "文本不变");
    eq(env.state.autoLockDiscardCount, 1, "丢弃计数+1");
    eq(env.state.autoLockLastDiscard.phase, "paused", "快照 phase=paused");
  });

  await test("U3 锁内 pending token：自动广播丢弃，不启动 Reader", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    setupCurrent(env, "manual");
    const text0 = env.state.text, acq0 = env.rpcCount("lease.acquire");
    env.fireEvent("clipboard.changed", { text: "pending 新文本。" }, 9);
    eq(env.state.text, text0, "文本不变");
    eq(env.rpcCount("lease.acquire"), acq0, "无 acquire");
    eq(env.speech.speakCount, 0, "无 speak");
    eq(env.state.autoLockDiscardCount, 1, "丢弃计数+1");
  });

  await test("U4 锁内超长自动广播：先于 tooLong 丢弃，不置超限态", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    await grantPlaying(env, "manual");
    const over0 = env.state.overLimitChars;
    env.fireEvent("clipboard.changed", { tooLong: true, chars: 6000 }, 10);
    eq(env.state.overLimitChars, over0, "不置超限态");
    eq(env.state.autoLockDiscardCount, 1, "丢弃计数+1");
  });

  await test("U5 锁内序号推进与关开关后接受：不重放、正常替换", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoLock = true;
    const tok = await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "丢弃文本。" }, 11);
    eq(env.state.lastEventSeq, 11, "丢弃事件仍推进序号");
    eq(env.state.autoLockDiscardCount, 1, "丢弃一次");
    env.state.autoLock = false;                  // 运行中关锁
    const cancel0 = env.speech.cancelCount;
    env.fireEvent("clipboard.changed", { text: "恢复文本。" }, 12);
    eq(env.state.text, "恢复文本。", "锁关后接受新文本");
    eq(env.state.lastEventSeq, 12, "新事件序号推进");
    eq(tok.active, false, "timely 关 → 旧任务终止");
    eq(env.state.currentTaskToken, null, "无任务");
    eq(env.speech.cancelCount, cancel0 + 1, "停止旧 Reader 一次");
  });

  await test("U6 timely 关 + 锁外自动广播：终止旧任务、不解锁残留", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    const tok = await grantPlaying(env, "manual");
    eq(env.state.timelyVoice, false, "前置 timely=false");
    const cancel0 = env.speech.cancelCount, acq0 = env.rpcCount("lease.acquire");
    env.fireEvent("clipboard.changed", { text: "锁外新文本。" }, 13);
    eq(env.state.text, "锁外新文本。", "文本替换");
    eq(tok.active, false, "旧 token 终止");
    eq(env.state.currentTaskToken, null, "current 清空");
    eq(env.state.leaseOwnerToken, null, "归属清理");
    eq(env.speech.cancelCount, cancel0 + 1, "stop 一次");
    eq(env.rpcCount("lease.acquire"), acq0, "不自动起播");
  });

  await test("U7 Paste 成功：替换 + 终止旧任务 + 不自动起播（timely 开）", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.timelyVoice = true;
    const tok = await grantPlaying(env, "manual");
    const acq0 = env.rpcCount("lease.acquire"), speak0 = env.speech.speakCount;
    const cancel0 = env.speech.cancelCount;
    env.firePaste("粘贴文本。");
    eq(env.state.text, "粘贴文本。", "文本替换");
    eq(tok.active, false, "旧 token 终止");
    eq(env.state.currentTaskToken, null, "无新任务");
    eq(env.speech.cancelCount, cancel0 + 1, "stop 一次");
    eq(env.rpcCount("lease.acquire"), acq0, "即使 timely 开也不起播");
    eq(env.speech.speakCount, speak0, "无新 speak");
  });

  await test("U8 Paste 失败（超限）：任务/锁/文本/Reader 均不变", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.maxInputChars = 1000;
    const tok = await grantPlaying(env, "manual");
    const text0 = env.state.text, rev0 = env.state.textRevision;
    const cancel0 = env.speech.cancelCount;
    env.firePaste("超".repeat(1200));
    eq(env.state.text, text0, "文本不变");
    eq(env.state.textRevision, rev0, "版本不变");
    eq(tok.active, true, "token 保持");
    eq(env.state.currentTaskToken, tok, "任务保持");
    eq(env.speech.cancelCount, cancel0, "无 stop");
    eq(env.state.overLimitChars, 1200, "置超限规模");
  });

  await test("U9 Drop 相同文本：无意义替换不终止任务", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    const tok = await grantPlaying(env, "manual");
    const rev0 = env.state.textRevision, cancel0 = env.speech.cancelCount;
    env.fireDrop(env.state.text);
    eq(env.state.textRevision, rev0, "版本不变");
    eq(tok.active, true, "token 保持");
    eq(env.state.currentTaskToken, tok, "任务保持");
    eq(env.speech.cancelCount, cancel0, "无 stop");
  });

  await test("U10 锁内手动导入：豁免锁、交接新任务并保持锁", async () => {
    const env = makeEnv({ boot: true, withImport: true });
    env.boot();
    env.state.autoLock = true;
    env.state.timelyVoice = true;
    const A = await grantPlaying(env, "manual");
    env.click("import");
    const rid = env.rpcParams("clip.read").requestId;
    env.respond("clip.read", { ok: true });
    await env.flush();
    env.fireEvent("clipboard.changed", { requestId: rid, text: "手动导入文本。" }, 14);
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    const B = env.state.currentTaskToken;
    ok(B && B !== A, "建立新任务 B");
    eq(A.active, false, "A 失效");
    eq(env.state.text, "手动导入文本。", "文本替换");
    eq(B.phase, "playing", "B 起播");
    eq(env.task.isAutoLocked(), true, "B 继续受锁保护");
  });

  await test("U11 Path A 交接顺序：停 A 时 B 已 current、A 已失效、无提前 setText", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.timelyVoice = true;
    const A = await grantPlaying(env, "manual");
    const order = [];
    const origStop = env.reader.stop, origSetText = env.reader.setText;
    env.reader.stop = function () {
      order.push({ type: "stop", currentId: env.state.currentTaskToken ? env.state.currentTaskToken.id : 0,
                   aActive: A.active, currentIsA: env.state.currentTaskToken === A });
      return origStop.apply(env.reader, arguments);
    };
    env.reader.setText = function () {
      order.push({ type: "setText" });
      return origSetText.apply(env.reader, arguments);
    };
    env.fireEvent("clipboard.changed", { text: "交接文本。" }, 15);
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    const B = env.state.currentTaskToken;
    ok(B && B !== A, "B 已建立");
    ok(order.length >= 2, "记录到 stop/setText 事件");
    eq(order[0].type, "stop", "首次 Reader 操作是 stop（不是 setText）");
    eq(order[0].currentIsA, false, "stop 时 current 已不是 A");
    eq(order[0].aActive, false, "stop 时 A 已失效");
    const setTextIdx = order.findIndex(o => o.type === "setText");
    ok(setTextIdx > 0, "setText 在 stop 之后（acquire 成功路径）");
    env.reader.stop = origStop;
    env.reader.setText = origSetText;
  });

  await test("U12 Path B 无语音：终止 A、无 token/锁、pendingStart 正确", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.timelyVoice = true;
    const A = await grantPlaying(env, "manual");
    env.state.voices = [];
    env.speech.voiceList = [];
    const acq0 = env.rpcCount("lease.acquire"), cancel0 = env.speech.cancelCount;
    env.fireEvent("clipboard.changed", { text: "无语音新文本。" }, 16);
    eq(env.state.text, "无语音新文本。", "文本替换");
    eq(A.active, false, "A 终止");
    eq(env.state.currentTaskToken, null, "无新 token");
    eq(env.state.pendingStart, "auto", "挂起 auto 起播意图");
    eq(env.task.isAutoLocked(), false, "无任务不锁");
    eq(env.rpcCount("lease.acquire"), acq0, "不申请 Lease");
    eq(env.speech.cancelCount, cancel0 + 1, "停止 A 一次");
  });

  await test("U13 A 迟到 onend：B 的 token/phase/文本/Lease/锁均不受影响", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.timelyVoice = true;
    env.state.autoLock = false;          // 先允许替换建立 B
    const A = await grantPlaying(env, "manual");
    const aRev = env.reader.getExecutionRev();
    env.fireEvent("clipboard.changed", { text: "B 文本。" }, 17);
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    const B = env.state.currentTaskToken;
    ok(B && B !== A, "B 已建立");
    env.state.autoLock = true;           // B 起播后再开锁，验证锁不因旧回调变化
    const text0 = env.state.text, leaseOwner = env.state.leaseOwnerToken, locked0 = env.task.isAutoLocked();
    env.reader.onStateChange("idle", null,
      { ownerToken: A, rev: aRev, status: "idle", reason: "natural" });
    eq(env.state.currentTaskToken, B, "B 仍为 current");
    eq(B.active, true, "B 未失效");
    eq(B.phase, "playing", "B phase 不变");
    eq(env.state.text, text0, "文本不变");
    eq(env.state.leaseOwnerToken, leaseOwner, "Lease 归属不变");
    eq(env.task.isAutoLocked(), locked0, "锁派生不变");
  });

  await test("U14 手动导入过期 requestId：不影响当前任务", async () => {
    const env = makeEnv({ boot: true, withImport: true });
    env.boot();
    const tok = await grantPlaying(env, "manual");
    const text0 = env.state.text, rev0 = env.state.textRevision;
    env.fireEvent("clipboard.changed", { requestId: 9999, text: "未发起文本。" }, 18);
    eq(env.state.text, text0, "not-issued 不替换");
    eq(env.state.textRevision, rev0, "版本不变");
    eq(env.state.currentTaskToken, tok, "任务不变");
  });

  await test("U15 手动导入 duplicate / 非 latest：只记账不替换", async () => {
    const env = makeEnv({ boot: true, withImport: true });
    env.boot();
    env.click("import");
    const rid1 = env.rpcParams("clip.read").requestId;
    env.respond("clip.read", { ok: true });
    await env.flush();
    env.fireEvent("clipboard.changed", { requestId: rid1, text: "第一次导入。" }, 19);
    const rev1 = env.state.textRevision;
    eq(env.state.text, "第一次导入。", "首次交付应用");
    env.fireEvent("clipboard.changed", { requestId: rid1, text: "重复导入。" }, 20);
    eq(env.state.text, "第一次导入。", "duplicate 不替换");
    eq(env.state.textRevision, rev1, "duplicate 不增版本");

    env.click("import");
    const rid2 = env.rpcParams("clip.read").requestId;
    env.respond("clip.read", { ok: true });
    await env.flush();
    env.fireEvent("clipboard.changed", { requestId: rid1, text: "迟到旧请求。" }, 21);
    eq(env.state.text, "第一次导入。", "非 latest 不替换");
    env.fireEvent("clipboard.changed", { requestId: rid2, text: "最新请求。" }, 22);
    eq(env.state.text, "最新请求。", "latest 正常替换");
  });

  await test("U16 finish 内 stop 失败：故障置位、广播被门控、Play 被拒、Stop 恢复", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    const tok = await grantPlaying(env, "manual");
    const origStop = env.reader.stop;
    let stopCalls = 0;
    env.reader.stop = function () { stopCalls++; throw new Error("stop boom"); };
    env.click("stop");
    eq(stopCalls, 1, "stop 恰一次");
    eq(tok.active, false, "token 失效");
    eq(env.state.currentTaskToken, null, "current 清空");
    ok(env.state.readerFault, "故障态置位");
    eq(env.rpcCount("lease.release"), 1, "按归属释放一次");

    const text0 = env.state.text;
    env.fireEvent("clipboard.changed", { text: "故障期广播。" }, 23);
    eq(env.state.text, text0, "故障期广播被丢弃");
    eq(env.state.readerFaultDiscardCount, 1, "故障丢弃计数+1");
    eq(env.state.lastEventSeq, 23, "序号推进");

    env.click("play");
    eq(env.state.errorKey, "errSpeechDown", "Play 被拒并提示");

    env.reader.stop = origStop;
    env.click("stop");
    eq(env.state.readerFault, null, "恢复成功后清除故障");
  });

  await test("U17 Path A 停 A 失败：B 不 acquire/play、releasePrev 至多一次", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.timelyVoice = true;
    const A = await grantPlaying(env, "manual");
    const origStop = env.reader.stop;
    let stopCalls = 0;
    env.reader.stop = function () { stopCalls++; throw new Error("stop boom"); };
    const acq0 = env.rpcCount("lease.acquire"), speak0 = env.speech.speakCount;
    const rel0 = env.rpcCount("lease.release");
    env.fireEvent("clipboard.changed", { text: "交接失败文本。" }, 24);
    eq(stopCalls, 1, "停 A 恰一次");
    eq(env.state.text, "交接失败文本。", "文本已提交（Q5）");
    eq(A.active, false, "A 失效");
    eq(env.state.currentTaskToken, null, "B 已终止，无 current");
    ok(env.state.readerFault, "故障置位");
    eq(env.rpcCount("lease.acquire"), acq0, "B 不申请 Lease");
    eq(env.speech.speakCount, speak0, "B 不 play");
    eq(env.rpcCount("lease.release"), rel0 + 1, "releasePrev 归还一次");
    console.log("      U17 values: stopCalls=" + stopCalls +
      " acquireDelta=" + (env.rpcCount("lease.acquire") - acq0) +
      " speakDelta=" + (env.speech.speakCount - speak0) +
      " releaseDelta=" + (env.rpcCount("lease.release") - rel0) +
      " current=" + (env.state.currentTaskToken ? env.state.currentTaskToken.id : "null") +
      " A.active=" + A.active + " fault=" + !!env.state.readerFault);
    env.reader.stop = origStop;
  });

  await test("U18 故障期广播丢弃；恢复后新广播正常接受", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await grantPlaying(env, "manual");
    const origStop = env.reader.stop;
    env.reader.stop = function () { throw new Error("stop boom"); };
    env.click("stop");
    ok(env.state.readerFault, "前置：故障态");
    const text0 = env.state.text;
    env.fireEvent("clipboard.changed", { text: "丢弃一。" }, 25);
    eq(env.state.text, text0, "故障期丢弃");
    eq(env.state.readerFaultDiscardCount, 1, "故障丢弃计数 1");
    env.reader.stop = origStop;
    env.click("stop");
    eq(env.state.readerFault, null, "Stop 恢复成功");
    env.fireEvent("clipboard.changed", { text: "恢复后广播。" }, 26);
    eq(env.state.text, "恢复后广播。", "恢复后正常替换");
    eq(env.state.readerFaultDiscardCount, 1, "故障计数不再增加");
  });

  await test("U19 finish 内 stop 异常：无递归终止、release/stop 次数唯一", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    const A = await grantPlaying(env, "manual");
    const origStop = env.reader.stop;
    let stopCalls = 0;
    env.reader.stop = function () { stopCalls++; throw new Error("stop boom"); };
    env.state.pendingRead = { revision: env.state.textRevision };
    env.click("stop");
    eq(stopCalls, 1, "stop 唯一一次（无递归）");
    eq(env.rpcCount("lease.release"), 1, "release 唯一一次");
    eq(A.active, false, "token 已失效");
    eq(env.state.currentTaskToken, null, "current 已清");
    eq(env.state.pendingRead, null, "pendingRead 只清一次");
    ok(env.state.readerFault, "故障置位");
    eq(env.task.finishReadTask(A, "manual-stop"), false, "重复终止返回 false");
    eq(stopCalls, 1, "重复终止不再 stop");
    eq(env.rpcCount("lease.release"), 1, "重复终止不再 release");
    console.log("      U19 values: stopCalls=" + stopCalls +
      " releaseCalls=" + env.rpcCount("lease.release") +
      " current=" + (env.state.currentTaskToken ? env.state.currentTaskToken.id : "null") +
      " A.active=" + A.active + " pendingRead=" + (env.state.pendingRead ? "set" : "null") +
      " fault=" + !!env.state.readerFault);
    env.reader.stop = origStop;
  });

  // ------------------------------------------------------------------ G9
  console.log("\nG9 Phase 1：autoAppend / clearAfterRead 配置与 UI（D1.5 §6）");

  await test("P1-1 默认值与骨架：autoAppend/clearAfterRead 默认 false；第 5 开关在主导航、清空开关在设置弹窗", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    eq(env.state.autoAppend, false, "默认 autoAppend=false");
    eq(env.state.clearAfterRead, false, "默认 clearAfterRead=false");
    eq(env.el("chkAutoAppend").checked, false, "第 5 开关默认未勾选");
    const html = env.skeletonHtml();
    const panelAt = html.indexOf('id="textAuto"');
    const overlayAt = html.indexOf('id="settingsOverlay"');
    const appendAt = html.indexOf('id="chkAutoAppend"');
    const clearAt = html.indexOf('id="chkClearAfterRead"');
    ok(panelAt >= 0 && overlayAt > panelAt, "骨架含主窗口面板与设置弹窗");
    ok(appendAt > panelAt && appendAt < overlayAt, "chkAutoAppend 位于主窗口面板");
    ok(clearAt > overlayAt, "chkClearAfterRead 位于设置弹窗");
    eq((html.match(/data-textopt="/g) || []).length, 5,
      "主窗口 5 个即时开关（UI-2 将迁移）");
    eq((html.match(/data-setting="clearAfterRead"/g) || []).length, 1,
      "clearAfterRead 为设置弹窗 draft 控件");
  });

  await test("P1-2 config.get 严格恢复：仅字面 true；同 true 时 autoLock 优先；失败保持默认", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.fireConn("connected");
    env.respond("config.get", { autoLock: true, autoAppend: true, clearAfterRead: true });
    await env.flush();
    eq(env.state.autoLock, true, "autoLock 保留");
    eq(env.state.autoAppend, false, "互斥归正：autoLock 优先");
    eq(env.state.clearAfterRead, true, "clearAfterRead 恢复");
    eq(env.el("chkAutoAppend").checked, false, "UI 同步互斥结果");
    eq(env.el("chkClearAfterRead").checked, true, "UI 同步 clearAfterRead");

    const env2 = makeEnv({ boot: true, ui: true });
    env2.boot();
    env2.fireConn("connected");
    env2.respond("config.get", { autoAppend: "true", clearAfterRead: 1 });
    await env2.flush();
    eq(env2.state.autoAppend, false, "字符串类型不符 → false");
    eq(env2.state.clearAfterRead, false, "数字类型不符 → false");

    const env3 = makeEnv({ boot: true, ui: true });
    env3.boot();
    env3.fireConn("connected");
    env3.respond("config.get", new Error("boom"), true);
    await env3.flush();
    eq(env3.state.autoAppend, false, "config.get 失败保持默认 false");
    eq(env3.state.clearAfterRead, false, "config.get 失败保持默认 false");
  });

  await test("P1-3 单字段保存 + 互斥切换：开启 autoAppend 关闭 autoLock，仅一个 config.set 参数", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.state.autoLock = true;
    env.state.autoAppend = false;
    env.changeOpt("autoAppend", true);
    eq(env.state.autoAppend, true, "state 开启 autoAppend");
    eq(env.state.autoLock, false, "互斥关闭 autoLock");
    const p1 = env.rpcParams("config.set");
    eq(Object.keys(p1).length, 1, "只写一个字段");
    eq(p1.autoAppend, true, "字段为 autoAppend");
    eq(env.el("chkAutoAppend").checked, true, "UI：autoAppend 勾选");
    eq(env.el("chkAutoLock").checked, false, "UI：autoLock 已联动关闭");

    env.changeOpt("autoLock", true);
    eq(env.state.autoLock, true, "state 开启 autoLock");
    eq(env.state.autoAppend, false, "互斥关闭 autoAppend");
    const p2 = env.rpcParams("config.set");
    eq(Object.keys(p2).length, 1, "只写一个字段");
    eq(p2.autoLock, true, "字段为 autoLock");
    eq(env.el("chkAutoAppend").checked, false, "UI：autoAppend 已联动关闭");
  });

  await test("P1-4 设置事务：draft 不提前生效；Save 等 Host ok 后按字段 patch 应用", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.state.timelyVoice = true;          // 与事务隔离：不应被 patch/响应覆盖
    env.click("settings");
    eq(env.settingsOpen(), true, "设置弹窗已打开");
    env.changeSetting("clearAfterRead", true);
    eq(env.state.clearAfterRead, false, "draft 修改不提前改变运行状态");
    eq(env.rpcCount("config.set"), 0, "draft 修改不发 RPC");
    env.el("inpMaxChars").value = "5000";
    env.click("settings-save");
    eq(env.state.clearAfterRead, false, "Host 响应前不应用正式状态");
    eq(env.state.maxInputChars, 20000, "Host 响应前不改上限");
    eq(env.rpcCount("config.set"), 1, "Save 单次提交");
    const p = env.rpcParams("config.set");
    eq(Object.keys(p).length, 2, "只提交本阶段管理字段（字段级 patch）");
    eq(p.maxInputChars, 5000, "maxInputChars");
    eq(p.clearAfterRead, true, "clearAfterRead");
    ok(!Object.prototype.hasOwnProperty.call(p, "timelyVoice"), "patch 不包含 timelyVoice");
    env.respond("config.set", {
      ok: true,
      config: { maxInputChars: 5000, clearAfterRead: true, uiLang: "zh-CN", timelyVoice: false }
    });
    await env.flush();
    eq(env.state.maxInputChars, 5000, "采用 Host 归正后的上限");
    eq(env.state.clearAfterRead, true, "Host 成功后应用 clearAfterRead");
    eq(env.state.timelyVoice, true, "timelyVoice 不被响应覆盖");
    eq(env.settingsOpen(), false, "成功后关闭弹窗");
  });

  await test("P1-5 设置取消：丢弃 draft、不发 RPC、运行状态不变", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.click("settings");
    env.changeSetting("clearAfterRead", true);
    env.el("inpMaxChars").value = "5000";
    env.click("settings-cancel");
    eq(env.settingsOpen(), false, "取消关闭弹窗");
    eq(env.state.clearAfterRead, false, "clearAfterRead 回滚");
    eq(env.state.maxInputChars, 20000, "maxInputChars 回滚");
    eq(env.rpcCount("config.set"), 0, "取消不发 RPC");
  });

  await test("P1-6 保存失败：保留弹窗/draft，正式状态不变", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.click("settings");
    env.changeSetting("clearAfterRead", true);
    env.el("inpMaxChars").value = "5000";
    env.click("settings-save");
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.clearAfterRead, false, "失败不应用 clearAfterRead");
    eq(env.state.maxInputChars, 20000, "失败不应用上限");
    eq(env.settingsOpen(), true, "失败保持弹窗");
    ok(env.el("settingsErr").textContent.length > 0, "显示失败提示");
  });

  await test("P1-7 迟到 config.get 不覆盖 draft；保存后采用 Host 值", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.fireConn("connected");             // config.get 在途
    env.click("settings");
    env.changeSetting("clearAfterRead", true);
    eq(env.el("chkClearAfterRead").checked, true, "draft UI 勾选");
    env.respond("config.get", { clearAfterRead: false, uiLang: "zh" });
    await env.flush();
    eq(env.state.clearAfterRead, false, "正式 state 仍为旧值");
    eq(env.el("chkClearAfterRead").checked, true, "迟到响应不覆盖 draft UI");
    env.click("settings-save");
    env.respond("config.set", {
      ok: true,
      config: { maxInputChars: 20000, clearAfterRead: true, uiLang: "zh-CN" }
    });
    await env.flush();
    eq(env.state.clearAfterRead, true, "保存后才应用");
    eq(env.state.uiLang, "zh", "页面内部语言保持 zh");
  });

  await test("P1-8 uiLang 边界映射：zh/zh-CN/en/未知", async () => {
    const cases = [
      ["zh", "zh"],
      ["zh-CN", "zh"],
      ["en", "en"],
      ["fr", "zh"]
    ];
    for (const c of cases) {
      const env = makeEnv({ boot: true, ui: true });
      env.boot();
      env.fireConn("connected");
      env.respond("config.get", { uiLang: c[0] });
      await env.flush();
      eq(env.state.uiLang, c[1], "config value " + c[0] + " -> " + c[1]);
    }
  });

  // ------------------------------------------------------------------ G10
  console.log("\nG10 Phase 2：追加队列 / 去重 / 上限 / 会话 / 自动广播分流（D1.5 §3）");

  await test("Q1 活动任务 + autoAppend：自动广播只入队，不改文本/版本/Reader/token", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    const tok = await grantPlaying(env, "manual");
    const rev = env.state.textRevision;
    const speak = env.speech.speakCount;
    const editSeq = env.state.userEditSeq;
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    eq(env.state.appendQueue.length, 1, "入队 1 项");
    eq(env.state.appendQueue[0].text, "追加B。", "队列保存净化后文本");
    eq(env.state.appendQueue[0].id, 1, "队列 id 从 1 开始");
    eq(env.state.appendQueue[0].source, "clipboard-auto", "来源=clipboard-auto");
    eq(env.state.text, "第一句。第二句。", "当前文本不变");
    eq(env.state.textRevision, rev, "textRevision 不变");
    eq(env.speech.speakCount, speak, "Reader 不追加 speak");
    ok(env.state.currentTaskToken === tok, "任务 token 不变");
    eq(env.state.userEditSeq, editSeq, "追加不递增 userEditSeq");
  });

  await test("Q2 去重：与当前文本或队列任一项相同 → 丢弃且不重复入队", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 2);
    eq(env.state.appendQueue.length, 1, "队列内重复不重复入队");
    env.fireEvent("clipboard.changed", { text: "第一句。第二句。" }, 3);
    eq(env.state.appendQueue.length, 1, "与当前文本相同 → 丢弃");
    eq(env.state.nextAppendId, 1, "id 未因丢弃递增");
  });

  await test("Q3 累计上限：当前文本+队列+新内容超限 → 整条拒绝并提示", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    env.state.maxInputChars = 1000;
    await grantPlaying(env, "manual");
    env.state.text = "甲".repeat(990);
    env.fireEvent("clipboard.changed", { text: "乙".repeat(5) }, 1);
    eq(env.state.appendQueue.length, 1, "995 ≤ 1000 → 入队");
    env.fireEvent("clipboard.changed", { text: "丙".repeat(10) }, 2);
    eq(env.state.appendQueue.length, 1, "1005 > 1000 → 整条拒绝");
    eq(env.state.errorKey, "appendOverLimit", "超限提示");
    eq(env.state.text, "甲".repeat(990), "不截断、不改文本");
  });

  await test("Q4 分流优先级：autoAppend 先于 autoLock（双 true 时仍追加）", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    env.state.autoLock = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    eq(env.state.appendQueue.length, 1, "autoAppend 优先入队");
    eq(env.state.autoLockDiscardCount, 0, "未走 AutoLock 丢弃");
  });

  await test("Q5 无活动任务：pendingStart 不算会话，自动广播走 AutoImport 替换", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    env.state.timelyVoice = false;
    env.state.text = "OLD-TEXT";
    env.state.pendingStart = "auto";
    env.fireEvent("clipboard.changed", { text: "NEW-TEXT" }, 1);
    eq(env.state.appendQueue.length, 0, "不入追加队列");
    eq(env.state.text, "NEW-TEXT", "走 AutoImport 替换");
    eq(env.state.readingSession, null, "未建立会话");
    eq(env.state.pendingStart, null, "替换后清理 pendingStart");
  });

  await test("Q6 pending token 属于活动任务：自动广播入队", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    env.task.startRead("manual");            // 不投递 acquire → phase=pending
    eq(env.state.currentTaskToken.phase, "pending", "前置：pending");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    eq(env.state.appendQueue.length, 1, "pending 即活动任务 → 入队");
  });

  await test("Q7 Stop：清空追加队列并结束会话", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    eq(env.state.appendQueue.length, 1, "前置：已入队");
    env.click("stop");
    eq(env.state.appendQueue.length, 0, "Stop 清空队列");
    eq(env.state.readingSession, null, "Stop 结束会话");
  });

  await test("Q8 natural-end：进入续读转移；B acquire 前队列不消费、会话保留", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    const t = env.state.currentTaskToken;
    ok(t && t.phase === "pending" && t.origin === "append", "natural-end 后进入 B 的 pending acquire");
    eq(env.state.appendQueue.length, 1, "peek：acquire 前不消费队首");
    ok(env.state.readingSession !== null, "会话保留");
  });

  await test("Q9 替换：清空队列/旧会话；新任务建立时记录新的 sessionUserEditSeq", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    env.firePaste("PASTE-TEXT");
    eq(env.state.text, "PASTE-TEXT", "替换提交");
    eq(env.state.appendQueue.length, 0, "替换清空队列");
    eq(env.state.readingSession, null, "旧会话结束");
    env.inputText("USER-EDIT");
    const seq = env.state.userEditSeq;
    ok(seq > 0, "用户编辑递增 userEditSeq");
    env.task.startRead("manual");
    ok(env.state.readingSession !== null, "新任务建立会话");
    eq(env.state.readingSession.sessionUserEditSeq, seq, "记录当时的用户编辑基准");
  });

  // ------------------------------------------------------------------ G11
  console.log("\nG11 Phase 3：natural-end 续读 / 提交事务 / 代次保护（D1.5 §3.3）");

  async function armAppendPending(env, text) {
    env.state.autoAppend = true;
    const A = await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: text || "追加B。" }, 1);
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    ok(env.state.currentTaskToken && env.state.currentTaskToken.origin === "append",
      "前置：A natural-end → B pending");
    eq(env.state.appendQueue.length, 1, "前置：队列仍持有 B（未 shift）");
    return A;
  }

  await test("R1 B play true：提交文本、消费队首、B 成为当前任务", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    const B = env.state.currentTaskToken;
    const rev = env.state.textRevision;
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    eq(env.state.text, "第一句。第二句。追加B。", "B 文本提交到 state.text");
    eq(env.state.textRevision, rev + 1, "textRevision 提交一次");
    eq(env.state.appendQueue.length, 0, "提交后才消费队首");
    ok(env.state.currentTaskToken === B, "B 成为当前任务");
    eq(B.phase, "playing", "B 已起播");
    eq(env.state.appendTransition, null, "本次 transition 结束");
  });

  await test("R2 FIFO：B 结束后续读 C，队列逐段消费", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    env.fireEvent("clipboard.changed", { text: "追加C。" }, 2);
    eq(env.state.appendQueue.length, 1, "B 后 C 入队");
    await env.wait(150);
    env.speech.lastUtterance.onend();            // B 单句自然结束
    const C = env.state.currentTaskToken;
    ok(C && C.origin === "append", "B natural-end → C pending");
    eq(env.state.appendQueue.length, 1, "C acquire 前不消费");
    env.respond("lease.acquire", { held: true, epoch: 3 });
    await env.flush();
    eq(env.state.text, "第一句。第二句。追加B。追加C。", "C 提交");
    eq(env.state.appendQueue.length, 0, "队列清空");
  });

  await test("R3 B play false：不提交、不 shift、终止会话、保留 A、提示且不重试", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    env.reader.play = function () { return false; };
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    eq(env.state.text, "第一句。第二句。", "A 文本保留");
    eq(env.state.appendQueue.length, 0, "失败清空剩余队列");
    eq(env.state.readingSession, null, "终止追加会话");
    eq(env.state.currentTaskToken, null, "不遗留任务");
    eq(env.state.errorKey, "appendResumeFail", "续读失败提示");
    eq(env.pendingRpc("lease.acquire"), 0, "不自动重试");
  });

  await test("R4 Stop 在 B acquire 在途：失效续读；迟到 held 不提交、不误释放", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    const relBefore = env.rpcCount("lease.release");
    env.click("stop");
    eq(env.state.readingSession, null, "Stop 结束会话");
    eq(env.state.appendQueue.length, 0, "Stop 清空队列");
    eq(env.state.currentTaskToken, null, "B token 已终止");
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    eq(env.state.text, "第一句。第二句。", "迟到 held 不提交 B 文本");
    eq(env.rpcCount("lease.release"), relBefore, "无法证明归属 → 不释放（不误释放 C）");
    ok(env.state.leaseStaleUnresolved, "保留未释放证据");
  });

  await test("R5 续读前累计超限：丢弃候选、保留会话与后续、停止续读", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.maxInputChars = 1000;
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "乙".repeat(10) }, 1);
    env.state.text = "甲".repeat(995);           // 模拟 A 期间用户编辑导致超限
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.appendQueue.length, 0, "候选 B 被丢弃");
    eq(env.state.text, "甲".repeat(995), "不改文本");
    eq(env.state.errorKey, "appendResumeOverLimit", "续读超限提示");
    eq(env.pendingRpc("lease.acquire"), 0, "不发起 acquire");
    ok(env.state.readingSession !== null, "会话不结束");
  });

  await test("R6 同会话手动 Play：保留队列与会话，失效旧 transition", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    const oldT = env.state.appendTransition;
    env.click("play");
    ok(env.state.currentTaskToken && env.state.currentTaskToken.origin === "manual-play",
      "手动 Play 建立新任务");
    eq(env.state.appendQueue.length, 1, "同会话恢复保留队列");
    ok(env.state.readingSession !== null, "会话保留");
    ok(oldT && oldT.active === false, "旧 transition 失效");
    eq(env.state.appendTransition, null, "旧 transition 被清除");
  });

  // ------------------------------------------------------------------ G12
  console.log("\nG12 Phase 4：手动清除 / clearAfterRead / 恢复窗口（D1.5 §3.2/§4）");

  await test("S1 Clear 按钮就位（Stop 旁，data-action=clear）", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    const html = env.skeletonHtml();
    const stopAt = html.indexOf('id="btnStop"');
    const clearAt = html.indexOf('id="btnClear"');
    ok(stopAt >= 0 && clearAt > stopAt, "btnClear 位于 Stop 之后");
    ok(html.indexOf('data-action="clear"') >= 0, "data-action=clear");
    ok(html.indexOf("清除") >= 0, "中文文案");
  });

  await test("S2 手动清除（朗读中）：终止任务、清文本/队列/会话，迟到回调不复活", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    const A = await grantPlaying(env, "manual");
    await env.wait(150);
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    const releaseBefore = env.rpcCount("lease.release");
    env.click("clear");
    eq(env.state.text, "", "文本清空");
    eq(env.state.appendQueue.length, 0, "队列清空");
    eq(env.state.readingSession, null, "会话结束");
    eq(env.state.currentTaskToken, null, "任务终止");
    eq(A.active, false, "token 失效");
    ok(env.state.appendTransition === null, "续读转移失效");
    eq(env.rpcCount("lease.release"), releaseBefore + 1, "按归属释放一次");
    if (env.speech.lastUtterance) env.speech.lastUtterance.onend();
    eq(env.state.text, "", "迟到 onend 不恢复文本");
    eq(env.state.currentTaskToken, null, "迟到 onend 不重建任务");
  });

  await test("S3 手动清除（B acquire 在途）：清空后迟到 held 不提交", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    await armAppendPending(env, "追加B。");
    env.click("clear");
    eq(env.state.text, "", "清除后文本为空");
    env.respond("lease.acquire", { held: true, epoch: 2 });
    await env.flush();
    eq(env.state.text, "", "迟到 held 不提交 B");
    eq(env.state.currentTaskToken, null, "无任务");
    eq(env.state.appendQueue.length, 0, "队列仍为空");
    eq(env.state.readingSession, null, "会话仍为空");
  });

  await test("S4 故障态手动清除：清文本/队列，故障门控保持", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.text = "FAULT-TEXT";
    env.state.readerFault = { where: "test", message: "boom", at: Date.now() };
    env.reader.stop = function () { throw new Error("stop boom"); };
    env.click("clear");
    eq(env.state.text, "", "故障态仍清空文本");
    eq(env.state.appendQueue.length, 0, "队列清空");
    eq(env.state.readingSession, null, "会话结束");
    ok(env.state.readerFault, "故障门控保持，等待显式恢复");
  });

  await test("S5 clearAfterRead：natural-end + 队列空 + 未编辑 → 清空文本", async () => {
    const env = makeEnv();
    env.state.clearAfterRead = true;
    await grantPlaying(env, "manual");
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.currentTaskToken, null, "自然结束");
    eq(env.state.text, "", "文本清空");
    eq(env.state.readingSession, null, "会话结束");
    eq(env.state.appendQueue.length, 0, "队列空");
  });

  await test("S6 clearAfterRead 关闭：natural-end 保留文本", async () => {
    const env = makeEnv();
    env.state.clearAfterRead = false;
    await grantPlaying(env, "manual");
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.text, "第一句。第二句。", "文本保留");
    ok(env.state.readingSession !== null, "会话保留");
  });

  await test("S7 clearAfterRead：用户编辑过 → 跳过清空", async () => {
    const env = makeEnv();
    env.state.clearAfterRead = true;
    await grantPlaying(env, "manual");
    env.inputText("USER-EDIT");
    ok(env.state.userEditSeq > 0, "前置：userEditSeq 已递增");
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.text, "USER-EDIT", "不覆盖用户编辑");
    ok(env.state.readingSession !== null, "会话保留");
  });

  await test("S8 clearAfterRead：队列非空 → 不清空，进入续读", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.autoAppend = true;
    env.state.clearAfterRead = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "追加B。" }, 1);
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.text, "第一句。第二句。", "文本未清空");
    eq(env.state.appendQueue.length, 1, "队列保留");
    ok(env.state.currentTaskToken && env.state.currentTaskToken.origin === "append",
      "进入 B 续读");
  });

  await test("S9 Stop 不触发 clearAfterRead", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.clearAfterRead = true;
    await grantPlaying(env, "manual");
    env.click("stop");
    eq(env.state.text, "第一句。第二句。", "Stop 保留文本");
    eq(env.state.readingSession, null, "Stop 结束会话");
  });

  await test("S10 恢复窗口：超限停止续读后，AutoImport 替换结束旧会话/清旧队列", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.maxInputChars = 1000;
    env.state.autoAppend = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "乙".repeat(10) }, 1);
    env.fireEvent("clipboard.changed", { text: "丙".repeat(10) }, 2);
    env.state.text = "甲".repeat(995);
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.appendQueue.length, 1, "前置：候选 B1 丢弃，B2 保留");
    ok(env.state.readingSession !== null, "前置：会话保留");
    eq(env.state.currentTaskToken, null, "前置：无活动任务");
    env.fireEvent("clipboard.changed", { text: "RECOVER-TEXT" }, 3);
    eq(env.state.text, "RECOVER-TEXT", "AutoImport 替换成功");
    eq(env.state.appendQueue.length, 0, "旧队列清空");
    eq(env.state.readingSession, null, "旧会话结束");
  });

  await test("S11 恢复窗口：voices 未就绪只提交文本与 pendingStart，不建新会话", async () => {
    const env = makeEnv({ boot: true });
    env.boot();
    env.state.maxInputChars = 1000;
    env.state.autoAppend = true;
    env.state.timelyVoice = true;
    await grantPlaying(env, "manual");
    env.fireEvent("clipboard.changed", { text: "乙".repeat(10) }, 1);
    env.state.text = "甲".repeat(995);
    await env.wait(150);
    env.speech.lastUtterance.onend();
    env.speech.lastUtterance.onend();
    eq(env.state.appendQueue.length, 0, "前置：候选已丢弃");
    ok(env.state.readingSession !== null, "前置：会话保留");
    env.state.voices = [];
    env.fireEvent("clipboard.changed", { text: "RECOVER-TEXT" }, 2);
    eq(env.state.text, "RECOVER-TEXT", "替换提交成功");
    eq(env.state.readingSession, null, "不建立新阅读会话");
    eq(env.state.pendingStart, "auto", "voices 未就绪 → pendingStart");
    eq(env.state.currentTaskToken, null, "无 token");
  });

  // ------------------------------------------------------------------ G13
  // UI-2B 断言先行（设计基线：docs/STAGE-2-UI-SETTINGS-TRANSACTION-DESIGN.md 与
  // ...-IMPLEMENTATION-PLAN.md 的 v3 冻结稿）。提交状态机 U1~U14 只测可观察行为：
  // state / 反馈行 / DOM（disabled·骨架·checkbox）/ RPC 记账（条数·参数·投递顺序）。
  // 旧代码预期红：U2/U3/U4a/U4b/U5/U6/U7/U9/U12/U13/U14；
  // 保持/钉住（旧代码绿）：U1/U8/U10/U11（U8/U10 为 R-I4/L1/L4 钉住项）。
  // T-B「人工乱序」纵深防御测试（响应完成顺序由测试人为注入，仅验证状态机健壮性，
  // 不得表述为真实 Host 可发生的时序；真实 Host：请求序 = 处理序 = 响应序，设计 §4.3）：
  //   - U4b：完全反转同字段响应完成顺序；
  //   - U13：Save 响应先于在途 g2 响应到达（配置值合法，被注入的只是到达顺序）。
  // 其余 U 例均为 T-A 真实时序（含 U5：按请求序结算的过期成功）。
  console.log("\nG13 UI-2 设置事务提交状态机：U1~U14（R-C*/R-F*/R-I*/L*）");

  // 设计 §7 失败反馈文案（STRINGS zh/en 各一条，UI-2C 接入反馈行）
  const RF1_ZH = "保存失败，请检查设置。";
  const RF1_EN = "Save failed. Please check your settings.";
  const RF5_ZH = "无法确认保存状态，请检查连接。";

  // 受管 5 字段的完整 config 载荷（R-C3/R-C9：payload 为完整归正 config）
  function cfgUI2(over) {
    return Object.assign({
      autoImport: false, stripMarkdown: false, stripUrls: false,
      autoLock: false, autoAppend: false,
      maxInputChars: 20000, clearAfterRead: false, uiLang: "zh-CN"
    }, over || {});
  }
  // 反馈行当前显示文本（importFeedback；旧代码永远为空 → 失败反馈断言红）
  function fbUI2(env) {
    const el = env.el("importFeedback");
    return el ? String(el.textContent || "") : "";
  }
  // 连接并结算启动 config.get → confirmed 基线建立（R-C9-1）
  async function ui2Connect(env, cfg) {
    env.fireConn("connected");
    env.respond("config.get", cfg);
    await env.flush();
  }

  await test("U1 乐观生效：change 同步改 state/UI，恰 1 条单字段 config.set（R-C1/R-C2）", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.state.autoLock = false;
    env.state.autoAppend = false;
    env.changeOpt("autoAppend", true);
    eq(env.state.autoAppend, true, "state 同步变更（未 flush）");
    eq(env.state.autoLock, false, "无联动场景：autoLock 不动");
    eq(env.el("chkAutoAppend").checked, true, "UI 同步勾选");
    eq(env.rpcCount("config.set"), 1, "恰 1 条 config.set");
    const p = env.rpcParams("config.set");
    eq(Object.keys(p).length, 1, "单字段 patch");
    eq(p.autoAppend, true, "字段为 autoAppend");
  });

  await test("U2 成功响应采纳归正值：响应 config 与乐观值不同时以 Host 为准（R-C3）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.state.autoImport = false;
    env.changeOpt("autoImport", true);
    eq(env.state.autoImport, true, "前置：乐观值 true");
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: false }) });
    await env.flush();
    eq(env.state.autoImport, false, "Host 归正值覆盖乐观值");
    eq(env.el("inpAutoImport").checked, false, "UI 跟随 Host 值");
    eq(fbUI2(env), "", "R-F2：成功不提示");
  });

  await test("U3 失败回滚到 confirmed + 反馈行 R-F1 双语（R-C4/R-F1）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoImport: false }));
    eq(env.state.autoImport, false, "前置：启动恢复 false");
    env.changeOpt("autoImport", true);
    eq(env.state.autoImport, true, "前置：乐观 true");
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, false, "失败回滚到 confirmed");
    eq(env.el("inpAutoImport").checked, false, "UI 回滚");
    eq(fbUI2(env), RF1_ZH, "反馈行显示 R-F1（不描述回滚结果的文案）");
    eq(env.rpcCount("config.get"), 1, "confirmed 已知 → 不触发校准 config.get");
    // R-F1 双语：切 en 后再失败 → 英文文案
    env.state.uiLang = "en";
    env.changeOpt("autoImport", true);
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, false, "回滚");
    eq(fbUI2(env), RF1_EN, "R-F1 英文文案（按 uiLang）");
  });

  await test("U4a 真实时序（T-A）：同字段连续提交按序结算，最终 state/confirmed/config.get 一致（R-C2/R-C3）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoImport: false }));
    env.changeOpt("autoImport", true);    // g1
    env.changeOpt("autoImport", false);   // g2
    eq(env.rpcCount("config.set"), 2, "每次点击各发 1 条");
    eq(env.state.autoImport, false, "乐观值 = 最后一次点击");
    // 按请求序结算（真实 Host 时序）
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });   // g1
    await env.flush();
    eq(env.state.autoImport, false, "按序结算：第 1 条成功不覆盖第 2 条乐观值");
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: false }) });  // g2
    await env.flush();
    eq(env.state.autoImport, false, "第 2 条成功采纳");
    env.fireConn("connected");
    env.respond("config.get", cfgUI2({ autoImport: false }));
    await env.flush();
    eq(env.state.autoImport, false, "config.get 后 state 一致");
    // 探针：失败回滚基准 = confirmed（记账错误会在此暴露）
    env.changeOpt("autoImport", true);    // g3
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, false, "confirmed 记账正确：失败回滚到 false");
    eq(fbUI2(env), RF1_ZH, "R-F1");
  });

  await test("U4b 人工乱序（T-B 纵深防御，非真实 Host 场景）：过期失败不回滚新乐观值、过期成功不覆盖新乐观值（R-C3-2/R-C5）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoImport: false }));
    env.changeOpt("autoImport", true);    // g1
    env.changeOpt("autoImport", false);   // g2
    env.changeOpt("autoImport", true);    // g3（最新乐观值 true）
    eq(env.rpcCount("config.set"), 3, "3 条在途");
    // ---- 人为反转响应完成顺序（测试注入；真实 Host 不会出现该时序）----
    // ① 先投递第 2 条的成功（过期成功）——不得覆盖新乐观值
    env.respondAt("config.set", 1, { ok: true, config: cfgUI2({ autoImport: false }) });
    await env.flush();
    eq(env.state.autoImport, true, "过期成功不覆盖新乐观值（R-C3-2）");
    // ② 再投递第 1 条的失败（过期失败）——不得回滚新乐观值；反馈行仍显示 R-F1
    env.respondAt("config.set", 0, { ok: false });
    await env.flush();
    eq(env.state.autoImport, true, "过期失败不回滚新乐观值（R-C5）");
    eq(fbUI2(env), RF1_ZH, "R-C5 反馈行仍显示 R-F1");
    // ③ 最后投递第 3 条成功 → confirmed 收敛到 true
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });
    await env.flush();
    eq(env.state.autoImport, true, "最新成功采纳");
    // 探针：回滚基准应为 true（过期响应污染 confirmed 会在此暴露）
    env.changeOpt("autoImport", false);
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, true, "失败回滚到 confirmed=true");
    eq(fbUI2(env), RF1_ZH, "R-F1");
  });

  await test("U5 过期成功响应（latestSeq[g] > r）不更新 confirmed、不覆盖 state（R-C3-2，T-A 真实时序）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoImport: false }));   // confirmed=false
    env.changeOpt("autoImport", true);    // g1 → state true
    env.changeOpt("autoImport", false);   // g2 → state false
    // 真实请求序结算：g1 的响应先到，但 latestSeq[autoImport]=g2 > g1 → 过期成功
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });   // g1
    await env.flush();
    eq(env.state.autoImport, false, "过期成功不覆盖 state");
    // g3 接管字段，g2、g3 按真实请求序结算
    env.changeOpt("autoImport", true);    // g3 → state true
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: false }) });  // g2（已被 g3 接管）
    await env.flush();
    eq(env.state.autoImport, true, "被 g3 接管的 g2 成功不覆盖 g3 乐观值");
    env.respond("config.set", { ok: false });                                        // g3 失败
    await env.flush();
    // confirmed 未被 g1 的过期成功污染（仍为最初的 false）→ 回滚到 false
    eq(env.state.autoImport, false, "confirmed 未被过期成功更新 → 回滚到 false");
    eq(fbUI2(env), RF1_ZH, "R-F1");
    // 第二个探针（独立真实时序场景）：confirmed 先由 g1 成功确立为 true，
    // g2 的过期成功携带 false——只有「未写入 confirmed」时 g3 失败才会回滚到 true
    const envB = makeEnv({ boot: true, ui: true });
    envB.boot();
    await ui2Connect(envB, cfgUI2({ autoImport: false }));   // confirmed=false
    envB.changeOpt("autoImport", true);    // g1 → state true
    envB.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });   // g1 成功 → confirmed=true
    await envB.flush();
    eq(envB.state.autoImport, true, "探针2前置：g1 成功确立 confirmed=true");
    envB.changeOpt("autoImport", false);   // g2 → state false
    envB.changeOpt("autoImport", true);    // g3 → state true（g2 已被接管）
    // 真实请求序：先结算过期的 g2 成功（携带 false）；若被错误写入 confirmed，基准变为 false
    envB.respond("config.set", { ok: true, config: cfgUI2({ autoImport: false }) });  // g2
    await envB.flush();
    eq(envB.state.autoImport, true, "探针2：g2 过期成功不覆盖 g3 乐观值");
    envB.respond("config.set", { ok: false });                                        // g3 失败
    await envB.flush();
    eq(envB.state.autoImport, true, "探针2：g2 过期成功未污染 confirmed → 回滚到 true");
  });

  await test("U6 confirmed 未知失败 → config.get 校准；校准失败 → 保留显示值 + R-F5（R-C4/R-C7b）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    env.fireConn("connected");
    env.respond("config.get", new Error("startup-get-failed"), true);   // 启动恢复失败 → confirmed 全未知
    await env.flush();
    eq(env.state.autoImport, true, "前置：启动失败保持默认 true");
    env.changeOpt("autoImport", false);                                 // 乐观 false
    env.respond("config.set", new Error("set-failed"), true);           // 失败（reject 形态）
    await env.flush();
    eq(env.state.autoImport, false, "confirmed 未知 → 不盲目回滚（保留显示值）");
    eq(env.rpcCount("config.get"), 2, "失败触发 config.get 校准");
    env.respond("config.get", new Error("calibration-failed"), true);   // 校准也失败
    await env.flush();
    eq(env.state.autoImport, false, "R-C7b：保留当前显示值，不回退初始值");
    eq(fbUI2(env), RF5_ZH, "R-F5 状态未知文案（不伪称已还原）");
  });

  await test("U7 打开设置事务 → 5 个 data-textopt 控件 disabled；关闭后恢复（R-I1/R-I5）", () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    const ids = ["inpAutoImport", "chkStripMarkdown", "chkStripUrls", "chkAutoLock", "chkAutoAppend"];
    env.click("settings");
    eq(env.settingsOpen(), true, "前置：弹窗打开");
    ids.forEach(function (id) {
      const el = env.el(id);
      ok(!!el, id + " 存在");
      eq(el.disabled, true, id + " 事务期间 disabled");
    });
    eq(env.el("btnSettingsSave").disabled, false, "Save 按钮可用");
    env.click("settings-cancel");
    eq(env.settingsOpen(), false, "前置：弹窗关闭");
    ids.forEach(function (id) {
      eq(env.el(id).disabled, false, id + " 关闭后恢复可点");
    });
  });

  await test("U8 Cancel 不回滚事务打开前已完成的主窗口开关提交（R-I4，钉住项）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoImport: false }));
    env.changeOpt("autoImport", true);
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });
    await env.flush();
    const setsBefore = env.rpcCount("config.set");
    env.click("settings");
    env.changeSetting("clearAfterRead", true);
    env.click("settings-cancel");
    eq(env.settingsOpen(), false, "弹窗关闭");
    eq(env.state.autoImport, true, "已完成的提交不被 Cancel 回滚");
    eq(env.el("inpAutoImport").checked, true, "UI 不变");
    eq(env.state.clearAfterRead, false, "draft 丢弃");
    eq(env.rpcCount("config.set"), setsBefore, "Cancel 不发 RPC");
  });

  await test("U9 语言控件：draft 不改 state/不重建骨架；Save 采纳并 applyUiLang；Cancel 丢弃（L2/L3/L4）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    // 本批新增 markup（旧代码无控件 → 此断言红）
    ok(env.skeletonHtml().indexOf('data-setting="uiLang"') >= 0, "设置弹窗含语言控件 markup（L2）");
    env.click("settings");
    const htmlBefore = env.skeletonHtml();
    env.changeSetting("uiLang", "en");
    eq(env.state.uiLang, "zh", "draft 不改 state.uiLang");
    eq(env.skeletonHtml(), htmlBefore, "draft 不重建骨架");
    eq(env.settingsOpen(), true, "弹窗保持可见");
    env.el("inpMaxChars").value = "20000";
    env.click("settings-save");
    const p = env.rpcParams("config.set");
    eq(p.uiLang, "en", "Save patch 含 uiLang");
    env.respond("config.set", { ok: true, config: cfgUI2({ uiLang: "en" }) });
    await env.flush();
    eq(env.state.uiLang, "en", "Save 成功后采纳 Host 归正值");
    eq(env.state.uiLangBuilt, "en", "applyUiLang 重建骨架");
    eq(env.settingsOpen(), false, "Save 关闭弹窗");

    // Cancel 丢弃 draft
    const env2 = makeEnv({ boot: true, ui: true });
    env2.boot();
    env2.click("settings");
    const html2 = env2.skeletonHtml();
    env2.changeSetting("uiLang", "en");
    env2.click("settings-cancel");
    eq(env2.settingsOpen(), false, "Cancel 关闭弹窗");
    eq(env2.state.uiLang, "zh", "Cancel 丢弃 draft 语言");
    eq(env2.state.uiLangBuilt, "zh", "不重建骨架");
    eq(env2.skeletonHtml(), html2, "骨架不变");
  });

  await test("U10 标题旁按钮：事务期间不可用；按钮切换的语言不被 Cancel 覆盖（L1/L4，钉住项）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    // 事务期间按钮不可用（现状 app.js toggleUiLang 早退）
    env.click("settings");
    const html0 = env.skeletonHtml();
    const sets0 = env.rpcCount("config.set");
    env.click("uilang");
    eq(env.state.uiLang, "zh", "事务期间按钮切换无效");
    eq(env.rpcCount("config.set"), sets0, "不发 config.set");
    eq(env.skeletonHtml(), html0, "骨架不重建");
    env.click("settings-cancel");
    // 按钮切换立即生效 + 立即持久化（L1）
    env.click("uilang");
    eq(env.state.uiLang, "en", "按钮切换生效");
    eq(env.state.uiLangBuilt, "en", "立即重建骨架");
    const p = env.rpcParams("config.set");
    eq(p.uiLang, "en", "立即持久化 {uiLang}");
    // 事务内改 draft 语言 → Cancel → 不回退按钮已生效的语言（L4）
    env.click("settings");
    env.changeSetting("uiLang", "zh");
    env.click("settings-cancel");
    eq(env.state.uiLang, "en", "Cancel 不回退 L1 已生效语言");
    eq(env.state.uiLangBuilt, "en", "骨架保持");
  });

  await test("U11 保持项：P1-1 data-textopt 计数 = 5、P1-4 Save patch 字段数 = 2（D1/D3）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    eq((env.skeletonHtml().match(/data-textopt="/g) || []).length, 5, "P1-1：5 个即时开关");
    env.click("settings");
    env.el("inpMaxChars").value = "5000";
    env.click("settings-save");
    const p = env.rpcParams("config.set");
    eq(Object.keys(p).length, 2, "P1-4：字段级 patch 2 字段");
    eq(p.maxInputChars, 5000, "maxInputChars");
    eq(p.clearAfterRead, false, "clearAfterRead");
  });

  await test("U12 config.get 迟到响应：textOptionTouched 挡 state、confirmed 按 gseq 门控（R-C9-1/2/3）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    // 启动恢复：confirmed=false 基线
    await ui2Connect(env, cfgUI2({ autoImport: false }));
    eq(env.state.autoImport, false, "前置：启动恢复 false");
    // 迟到快照在途（s1）→ 用户先操作（g1）→ 提交成功 → 再投递过期快照
    env.fireConn("connected");                                   // s1 在途
    env.changeOpt("autoImport", true);                           // g1
    env.respond("config.set", { ok: true, config: cfgUI2({ autoImport: true }) });
    await env.flush();
    env.respond("config.get", cfgUI2({ autoImport: false }));    // 过期快照 s1 < g1
    await env.flush();
    eq(env.state.autoImport, true, "R-C9-2：textOptionTouched 阻止迟到 config.get 覆盖 state");
    // 探针1：失败回滚基准 = confirmed（过期快照若错误更新 confirmed → 回滚成 false）
    env.changeOpt("autoImport", false);                          // g2
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, true, "R-C9-1：latestSeq > s 的字段不更新 confirmed → 回滚到 true");
    eq(fbUI2(env), RF1_ZH, "R-F1");
    // R-C9-3：latestSeq ≤ s 的 config.get 更新 confirmed（touched 不挡 confirmed）
    env.fireConn("connected");                                   // s2 > g2
    env.respond("config.get", cfgUI2({ autoImport: false }));
    await env.flush();
    eq(env.state.autoImport, true, "R-C9-2：state 仍不被覆盖");
    // 探针2：回滚基准应为被迟到 config.get 更新后的 confirmed=false
    env.changeOpt("autoImport", false);                          // g3
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoImport, false, "R-C9-3：confirmed 已更新 → 回滚到 false");
    eq(fbUI2(env), RF1_ZH, "R-F1");
  });

  await test("U13 互斥持久化采纳 + Save 完整 config 按 gseq 门控刷新 confirmed（R-C6/R-C9-5，T-B 人工乱序）", async () => {
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoLock: true }));
    eq(env.state.autoLock, true, "前置：启动恢复 autoLock=true");
    // ① 单字段提交 + 联动 + 采纳 Host 归正值（页面不复制互斥规则：只发 1 条）
    env.changeOpt("autoAppend", true);
    eq(env.state.autoAppend, true, "乐观开启 autoAppend");
    eq(env.state.autoLock, false, "乐观联动关闭 autoLock");
    eq(env.rpcCount("config.set"), 1, "只发 1 条单字段 config.set（不为联动字段发第二条）");
    eq(env.rpcParams("config.set").autoAppend, true, "只提交 primaryField");
    env.respond("config.set", { ok: true, config: cfgUI2({ autoAppend: true, autoLock: false }) });
    await env.flush();
    eq(env.state.autoAppend, true, "采纳响应中的 autoAppend");
    eq(env.state.autoLock, false, "采纳响应中 Host 归正的 autoLock=false");
    // ② 在途提交期间打开事务（R-I2）：Save 的完整 config 按 gseq 门控刷新 confirmed
    env.changeOpt("autoLock", true);          // g2：乐观 true；其响应不投递（超时/未达场景）
    eq(env.state.autoLock, true, "前置：乐观 true");
    env.click("settings");
    env.el("inpMaxChars").value = "20000";
    env.click("settings-save");               // Save = g3（s）
    const sp = env.rpcParams("config.set");
    eq(Object.keys(sp).length, 2, "Save patch 不含 5 开关字段（R-I2）");
    // ---- T-B 人工乱序（测试注入；真实 Host 单连接响应按请求序，不会出现该到达顺序）----
    // 人为让 Save 的响应先于在途 g2 的响应到达。Host 已按请求序处理过 g2，
    // 因此 Save 返回的完整 config 含 autoLock=true——该配置值本身合法，被注入的只是「到达顺序」。
    // 边界：本段只证明 R-C9-5 的 gseq 门控在乱序下健壮，不得表述为真实 Host 时序下
    // R-C9-5 的证明；真实时序下 g2 的成功会先写入同一个 autoLock=true，无法独立区分 Save 的贡献。
    env.respondAt("config.set", 1, { ok: true, config: cfgUI2({ autoLock: true, autoAppend: false }) });
    await env.flush();
    eq(env.state.autoLock, true, "Save 不改 5 开关 state");
    // 探针：失败回滚基准应为 Save 刷新后的 confirmed=true
    //（若 Save 未按 R-C9-5 刷新 confirmed，基准停留在 g1 后的 false，这里会回滚成 false）
    env.changeOpt("autoLock", false);         // g4 → queue [g2, g4]
    env.respondAt("config.set", 1, { ok: false });
    await env.flush();
    eq(env.state.autoLock, true, "R-C9-5：Save 完整 config 刷新 confirmed → 回滚到 true");
    eq(fbUI2(env), RF1_ZH, "R-F1");
    // 遗留的 g2 成功（已被 g4 接管，本次为剩余 T-B 注入）：投递后不覆盖状态
    env.respond("config.set", { ok: true, config: cfgUI2({ autoLock: true, autoAppend: false }) });
    await env.flush();
    eq(env.state.autoLock, true, "被接管的旧成功不覆盖状态");
  });

  await test("U14 互斥联动提交失败回滚（三例，R-C4/R-C5/I4/R-C7b）", async () => {
    // 例①：autoLock=true 时开 autoAppend → 提交失败 → 两字段各自回滚到自己的 confirmed + R-F1
    const env = makeEnv({ boot: true, ui: true });
    env.boot();
    await ui2Connect(env, cfgUI2({ autoLock: true }));
    env.changeOpt("autoAppend", true);   // 两字段均实际乐观变化 → affectedFields={autoAppend,autoLock}
    eq(env.state.autoAppend, true, "①前置：乐观 true");
    eq(env.state.autoLock, false, "①前置：联动关闭");
    env.respond("config.set", { ok: false });
    await env.flush();
    eq(env.state.autoAppend, false, "①autoAppend 回滚到自己的 confirmed=false");
    eq(env.state.autoLock, true, "①联动字段 autoLock 一并回滚到自己的 confirmed=true");
    eq(env.el("chkAutoAppend").checked, false, "①UI autoAppend");
    eq(env.el("chkAutoLock").checked, true, "①UI autoLock");
    eq(fbUI2(env), RF1_ZH, "①R-F1");
    eq(env.rpcCount("config.get"), 1, "①confirmed 已知 → 不触发校准");
    eq(env.rpcCount("config.set"), 1, "①恰 1 条 config.set（联动不发第二条）");

    // 例②：旧操作 g1 同时影响主字段与联动字段；后续 g2 只接管主字段 →
    // g1 失败时只回滚仍归 g1 所有的联动字段，不回滚已被 g2 接管的主字段（R-C5 核心）
    const env2 = makeEnv({ boot: true, ui: true });
    env2.boot();
    await ui2Connect(env2, cfgUI2({ autoLock: true }));   // confirmed：autoLock=true, autoAppend=false
    env2.changeOpt("autoAppend", true);    // g1：开 autoAppend 联动关 autoLock
    //   affectedFields = { autoAppend:true, autoLock:false }
    eq(env2.state.autoAppend, true, "②前置：g1 后 autoAppend=true");
    eq(env2.state.autoLock, false, "②前置：g1 联动 autoLock=false");
    env2.changeOpt("autoAppend", false);   // g2：只改 autoAppend（autoLock 已 false，不再联动）
    eq(env2.state.autoAppend, false, "②前置：g2 后 autoAppend=false");
    eq(env2.state.autoLock, false, "②前置：autoLock 仍为 g1 的乐观值");
    eq(env2.rpcCount("config.set"), 2, "②两次点击各 1 条 config.set");
    eq(Object.keys(env2.rpcParams("config.set")).length, 1, "②仍为单字段 patch");
    // g1 失败（真实请求序：g1 先结算）：主字段 autoAppend 已被 g2 接管 → 不回滚；
    // 联动字段 autoLock 仍归 g1（latestSeq[autoLock]===g1）→ 回滚到自己的 confirmed=true
    env2.respond("config.set", { ok: false });   // g1
    await env2.flush();
    eq(env2.state.autoAppend, false, "②主字段已被 g2 接管，旧失败不触碰");
    eq(env2.state.autoLock, true, "②联动字段仍归 g1 → 回滚到 confirmed=true");
    eq(env2.el("chkAutoAppend").checked, false, "②UI autoAppend 保持 g2 值");
    eq(env2.el("chkAutoLock").checked, true, "②UI autoLock 已回滚");
    eq(fbUI2(env2), RF1_ZH, "②R-C5 反馈行仍显示 R-F1");
    eq(env2.rpcCount("config.get"), 1, "②confirmed 已知 → 不触发校准");
    // g2 成功（Host 归正的完整 config）→ 收敛一致
    env2.respond("config.set", { ok: true, config: cfgUI2({ autoAppend: false, autoLock: true }) });
    await env2.flush();
    eq(env2.state.autoAppend, false, "②g2 成功采纳 autoAppend=false");
    eq(env2.state.autoLock, true, "②g2 成功采纳 autoLock=true");

    // 例③：两字段 confirmed 均未知 + 校准失败 → 逐字段保留显示值 + R-F5，不盲目恢复初始值
    const env3 = makeEnv({ boot: true, ui: true });
    env3.boot();
    env3.fireConn("connected");
    env3.respond("config.get", new Error("startup-get-failed"), true);   // confirmed 全未知
    await env3.flush();
    env3.changeOpt("autoLock", true);       // g1（响应不投递）→ state (T,F)
    env3.changeOpt("autoAppend", true);     // g2 联动 → state (F,T); affected={autoAppend,autoLock}
    env3.respond("config.set", { ok: false });
    await env3.flush();
    eq(env3.state.autoAppend, true, "③保留显示值：autoAppend 不回退");
    eq(env3.state.autoLock, false, "③保留显示值：autoLock 不回退到操作前的 true");
    eq(env3.rpcCount("config.get"), 2, "③confirmed 未知 → 触发校准 config.get");
    env3.respond("config.get", new Error("calibration-failed"), true);
    await env3.flush();
    eq(env3.state.autoAppend, true, "③R-C7b：保留当前显示值");
    eq(env3.state.autoLock, false, "③R-C7b：保留当前显示值");
    eq(fbUI2(env3), RF5_ZH, "③R-F5 状态未知文案（不伪称已还原）");
  });

  // ---------------------------------------------------------------- 汇总
  console.log("\nUNIT TESTS COMPLETED: " + pass + "/" + (pass + fail) + " PASS");
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
