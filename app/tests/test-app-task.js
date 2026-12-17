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
function makeEnv() {
  const rpcCalls = [];                       // 记账：{method, params}
  const rpcPending = Object.create(null);    // method → [{resolve, reject}]（FIFO）
  const docHandlers = Object.create(null);   // document 事件委托表

  function makeEl(id) {
    return {
      id: id || "", innerHTML: "", textContent: "", value: "",
      style: {}, disabled: false, checked: false, className: "",
      parentNode: null,
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
      getAttribute() { return null; }, setAttribute() {}, addEventListener() {},
      appendChild() {}, removeChild() {},
      selectionStart: 0, selectionEnd: 0
    };
  }
  const appEl = makeEl("app");
  const selVoiceEl = makeEl("selVoice");   // refreshVoices 的下拉守卫（E8 消费 pendingStart 需要）

  const documentStub = {
    readyState: "loading",   // boot() 挂起：DOMContentLoaded 永不触发
    body: null,
    getElementById(id) { return id === "app" ? appEl : (id === "selVoice" ? selVoiceEl : null); },
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    createElement() { return makeEl(""); }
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
    on() {}, onStateChange() {}, connect() {}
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
    wait(ms) { return new Promise(r => setTimeout(r, ms)); }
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

  // ---------------------------------------------------------------- 汇总
  console.log("\nUNIT TESTS COMPLETED: " + pass + "/" + (pass + fail) + " PASS");
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
