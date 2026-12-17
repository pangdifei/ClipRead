"use strict";
// ClipRead 调度状态机与语音调度确定性单元测试（Stage 1 部分 4 验收 #5、#6、#8 证据）
// 测试内容：
//   1. 句子切分与多语言标点规范化
//   2. 快速替换（×5 任务替换风暴）：仅最后任务存活
//   3. 100ms 窗口 pause/resume：speak() 提交次数=1 且 onstart=1（双指标断言，实施定义 4）
//   4. 确定性触发旧 callback：捕获为 onend-stale 归属旧 rev，不污染新任务（实施定义 1）
//   5. onerror 显式状态转移：网络错误立即退出 PLAYING 转为 ERROR，可再次发起
//   6. 需求 2.2 R1：朗读中切换音色中断当前句续播，旧音色迟到回调 stale 隔离（T14 单元层）
//   7. 需求 2.2 §4.3：not-allowed 终止任务清空队列，旧回调失效，可重新发起
// R1.2 第一批追加（设计基线 bf743c9；不改上方断言语义）：
//   8. meta 四元组（ownerToken 同一性 / rev 同步 / status / reason）
//   9. play 失败起播（empty-text vs no-speech 可区分 + rev++ 作废旧代次）
//  10. 全异步入口过期（场景 A 清除 / 场景 B 已入队手动执行）
//  11. 过期 utterance 不发状态、不泄漏新任务 ownerToken

const assert = require("assert");
const fs = require("fs");
const path = require("path");

// 加载 reader.js
const readerCode = fs.readFileSync(path.join(__dirname, "../web/js/reader.js"), "utf8");
const sandbox = { console, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
const vm = require("vm");
vm.createContext(sandbox);
vm.runInContext(readerCode, sandbox);
const ClipReader = sandbox.ClipReader;

// ============================================================================
// Mock SpeechSynthesis
// ============================================================================
class MockUtterance {
  constructor(text) {
    this.text = text;
    this.voice = null;
    this.rate = 1.0;
    this.pitch = 1.0;
    this.volume = 1.0;
    this.onstart = null;
    this.onend = null;
    this.onerror = null;
  }
}

class MockSpeechSynthesis {
  constructor() {
    this.queue = [];
    this.speaking = false;
    this.paused = false;
    this.speakHistory = [];
    this.canceledCount = 0;
  }

  speak(u) {
    this.queue.push(u);
    this.speakHistory.push(u);
    this.speaking = true;
  }

  cancel() {
    this.canceledCount++;
    this.queue = [];
    this.speaking = false;
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }
}

// ============================================================================
// R1.2 可控假时钟：模拟"已入队未执行"的过期 timer 回调（场景 A/B）
//   - 场景 A：timer 被 clearTimeout 标记清除后不再自动触发
//   - 场景 B：回调已入队，清除无效时仍可手动执行（fireQueuedEvenIfCleared）
// ============================================================================
function makeFakeClock() {
  let seq = 1;
  const timers = new Map();
  return {
    setTimeout(fn, delay) {
      const id = seq++;
      timers.set(id, { id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.get(id);
      if (t) t.cleared = true;
    },
    countActive(delay) {
      let n = 0;
      for (const t of timers.values()) {
        if (!t.cleared && (delay === undefined || t.delay === delay)) n++;
      }
      return n;
    },
    // 场景 A：仅触发未被清除的 timer
    fireActive(delay) {
      for (const t of [...timers.values()]) {
        if (!t.cleared && t.delay === delay) {
          timers.delete(t.id);
          t.fn();
          return true;
        }
      }
      return false;
    },
    // 场景 B：即使已被 clearTimeout，仍手动执行回调（模拟已入队无法撤销）
    fireQueuedEvenIfCleared(delay) {
      for (const t of [...timers.values()]) {
        if (t.delay === delay) {
          t.fn();
          return true;
        }
      }
      return false;
    },
    // 跨任务交叉：取最近一次该 delay 入队的 timer id
    latestId(delay) {
      let found = null;
      for (const t of timers.values()) {
        if (t.delay === delay) found = t.id;
      }
      return found;
    },
    // 按 id 手动执行指定回调（含已被 clear 标记的旧任务 timer）
    fireById(id) {
      const t = timers.get(id);
      if (!t) return false;
      timers.delete(id);
      t.fn();
      return true;
    }
  };
}

// ============================================================================
// 测试用例
// ============================================================================
const results = [];
function test(name, fn) {
  return new Promise((resolve) => {
    try {
      const res = fn((err) => {
        if (err) {
          console.error(`FAIL: ${name} ->`, err.message);
          results.push({ name, ok: false, err: err.message });
        } else {
          console.log(`PASS: ${name}`);
          results.push({ name, ok: true });
        }
        resolve();
      });
      if (res && typeof res.then === "function") {
        res.then(() => {
          console.log(`PASS: ${name}`);
          results.push({ name, ok: true });
          resolve();
        }).catch((err) => {
          console.error(`FAIL: ${name} ->`, err.message);
          results.push({ name, ok: false, err: err.message });
          resolve();
        });
      }
    } catch (e) {
      console.error(`FAIL: ${name} ->`, e.message);
      results.push({ name, ok: false, err: e.message });
      resolve();
    }
  });
}

async function runAll() {
  console.log("=== ClipRead 部分 4 单元测试（确定性两层证据第一层） ===");

  // 1. 句子切分测试
  await test("splitSentences: 标点切分与清洗", (done) => {
    const text = "第一句话！第二句话？第三句话；这是第四句话。换行\n第五句。";
    const s = ClipReader.splitSentences(text);
    assert.strictEqual(s.length, 6);
    assert.strictEqual(s[0], "第一句话！");
    assert.strictEqual(s[1], "第二句话？");
    assert.strictEqual(s[2], "第三句话；");
    assert.strictEqual(s[3], "这是第四句话。");
    assert.strictEqual(s[4], "换行");
    assert.strictEqual(s[5], "第五句。");
    done();
  });

  // 2. 快速连续 ×5 play：只有最后一次任务存活
  await test("play storm: 连续 x5 play，只有最后任务存活提交", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    reader.setText("第一句。第二句。");
    const revBase = reader.rev;   // setText 内部 stop() 已 +1，以此为基线

    // 连续触发 5 次 play
    reader.play();
    reader.play();
    reader.play();
    reader.play();
    reader.play();

    assert.strictEqual(reader.rev, revBase + 5, "rev 必须单调递增（基线上 +5）");
    assert.strictEqual(mockSpeech.speakHistory.length, 0, "100ms 延迟窗口内不应立即提交");

    // 等待 150ms 超出延迟窗口
    await new Promise((r) => setTimeout(r, 150));

    // 断言只有 rev 5 提交了一次首句
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "最终 speak 提交次数恰好为 1");
    assert.strictEqual(reader.metrics.speakCalls, 1);
  });

  // 3. 100ms 窗口 pause/resume 双指标断言（P0-3 实施定义 4）
  await test("pause/resume in 100ms window: speak() 提交次数=1 且 onstart=1", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    reader.setText("测试句子。");

    reader.play(); // 启动，进入 100ms 排队
    assert.strictEqual(reader.isPendingStart, true);

    // 50ms 时在排队窗口内触发 pause()
    await new Promise((r) => setTimeout(r, 50));
    reader.pause();
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);
    assert.strictEqual(reader.isPendingStart, false);
    assert.strictEqual(mockSpeech.speakHistory.length, 0, "pause 后不得向底层 speak 提交");

    // 80ms 后超出原定 100ms 窗口，确认依然未提交
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(mockSpeech.speakHistory.length, 0);

    // 此时触发 resume()，重新进入 100ms 延迟排队并成功提交
    reader.resume();
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);

    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "resume 后 speak 恰好提交 1 次");

    // 触发底层 onstart
    const u = mockSpeech.speakHistory[0];
    u.onstart();
    assert.strictEqual(reader.metrics.onstartEvents, 1, "onstart 次数恰好为 1，无重复 utterance");
  });

  // 4. 确定性旧 callback 污染测试（P0-2 实施定义 1）
  await test("stale callback isolation: 确定性触发旧 onend 记录为 onend-stale，不污染新任务", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    let staleRecord = null;
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStaleCallback: (type, rev, idx) => {
        staleRecord = { type, rev, idx };
      }
    });

    // 任务 A
    reader.setText("任务A第一句。任务A第二句。");
    reader.play();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);
    const uA = mockSpeech.speakHistory[0];
    const revA = reader.rev;

    // 立即以任务 B 替换
    reader.setText("任务B第一句。任务B第二句。");
    reader.play();
    const revB = reader.rev;
    assert.notStrictEqual(revA, revB);

    // 人工确定性触发旧任务 A 的 onend 回调！
    uA.onend();

    // 验证：旧回调被精准捕获为 stale，归属旧 revA
    assert.ok(staleRecord, "必须记录 stale 回调");
    assert.strictEqual(staleRecord.type, "onend-stale");
    assert.strictEqual(staleRecord.rev, revA);
    assert.strictEqual(staleRecord.idx, 0);

    // 关键状态断言：新任务 B 的 currentIndex 绝不能被递增或推进！
    assert.strictEqual(reader.currentIndex, 0, "新任务 B 的当前索引保持为 0，未受污染");
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);

    // 等待任务 B 首句延迟提交并完成
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 2);
    const uB = mockSpeech.speakHistory[1];
    assert.strictEqual(uB.text, "任务B第一句。");
    uB.onstart();
    uB.onend();
    // 正常推进到任务 B 第二句
    assert.strictEqual(reader.currentIndex, 1);
  });

  // 5. onerror 显式状态转移（验收 #8）
  await test("onerror explicit state transition: 错误显式转移至 ERROR，不卡在 PLAYING", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    reader.setText("发生网络错误的句子。");
    reader.play();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);

    const u = mockSpeech.speakHistory[0];
    // 模拟黑洞断网超时的 synthesis-failed 错误
    u.onerror({ error: "synthesis-failed" });

    assert.strictEqual(reader.state, ClipReader.State.ERROR, "状态必须转移至 ERROR");
    assert.strictEqual(reader.lastError, "synthesis-failed");

    // 用户恢复并再次点击 play，能够成功重新发起
    reader.play();
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 2);
  });

  // 6. 同一会话内已有任务提交过后，pause/resume 仍须按「本任务」计数重排队
  //    （集成测试暴露的真实缺陷回归锁：不能用全局累计 speakCalls 判断）
  await test("resume after prior tasks: per-task counter requeues first sentence", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });

    // 任务 1 正常提交并结束
    reader.setText("第一任务。");
    reader.play();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(reader.metrics.speakCalls, 1, "任务 1 已提交");

    // 任务 2：在 100ms 窗口内 pause → resume
    reader.stop();                       // 全局累计 speakCalls 仍为 1
    reader.setText("第二任务。");
    reader.play();
    await new Promise((r) => setTimeout(r, 50));
    reader.pause();
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "窗口内 pause 不得提交");
    await new Promise((r) => setTimeout(r, 80));

    reader.resume();
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "resume 必须为任务 2 重新提交首句");

    const u2 = mockSpeech.speakHistory[1];
    u2.onstart();
    assert.strictEqual(reader.metrics.onstartEvents, 1);
  });

  // 7. R1/T14（单元层）：朗读中切换音色 → 中断当前句、新音色续播；
  //    旧音色迟到 onend 记为 stale、不推进新任务、不重复提交后续句子
  await test("voice switch mid-play: restart current sentence, stale old voice callbacks", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    reader.setVoice({ voiceURI: "voice-A", name: "Voice A" });   // 待机时设置：不重启
    reader.setText("第一句。第二句。");
    reader.play();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);
    const uOld = mockSpeech.speakHistory[0];
    assert.strictEqual(uOld.voice.voiceURI, "voice-A");
    uOld.onstart();

    // 朗读中切换音色（R1）：中断当前句，从当前句起用新音色续播
    reader.setVoice({ voiceURI: "voice-B", name: "Voice B" });
    const revAfter = reader.rev;
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "新任务恰好补提交 1 次（当前句）");
    const uNew = mockSpeech.speakHistory[1];
    assert.strictEqual(uNew.text, "第一句。", "从当前句续播，不跳句");
    assert.strictEqual(uNew.voice.voiceURI, "voice-B", "新音色开口");

    // 旧音色迟到回调：必须记 stale，绝不推进新任务、绝不重复提交
    const staleBefore = reader.metrics.staleEvents;
    uOld.onend();
    assert.strictEqual(reader.metrics.staleEvents, staleBefore + 1, "旧 onend 记为 stale");
    assert.strictEqual(reader.currentIndex, 0, "新任务 currentIndex 不被旧回调推进");
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "旧回调不触发任何额外提交");

    // 新任务正常推进：仅 1 次后续提交（第二句），无重复
    uNew.onstart();
    uNew.onend();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 3, "后续句子恰好提交 1 次");
    assert.strictEqual(mockSpeech.speakHistory[2].text, "第二句。");
    assert.strictEqual(mockSpeech.speakHistory[2].voice.voiceURI, "voice-B");
  });

  // 8. §4.3（单元层）：not-allowed → 立即终止任务并清空已排队后续句子；
  //    旧回调全部失效（补读是唯一调度链），且可重新发起
  await test("not-allowed terminates task: queue cleared, stale callbacks, restartable", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    reader.setText("一句。二句。三句。");
    reader.play();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);
    const u = mockSpeech.speakHistory[0];

    u.onerror({ error: "not-allowed" });
    assert.strictEqual(reader.state, ClipReader.State.ERROR);
    assert.strictEqual(reader.lastError, "not-allowed");

    // 任务已终止：旧句的迟到 onend 不得推进队列，无任何新提交
    u.onend();
    assert.ok(reader.metrics.staleEvents >= 1, "终止后的旧回调记为 stale");
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "后续句子提交 0 次（队列已清空）");

    // 可再次发起（唤醒补读/手动重试共用同一起播入口）
    reader.play();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "重新 play 可正常提交");
    assert.strictEqual(reader.state, ClipReader.State.PLAYING);
  });

  // ==========================================================================
  // R1.2 第一批追加（设计基线 bf743c9）：ownerToken 归属、同步 meta、
  // play 失败起播顺序、全异步入口过期（场景 A/B）、setVoice 边界
  // 不修改上方 8 例任何断言语义
  // ==========================================================================

  // 9. meta 完整性与 ownerToken 对象同一性（play / 自然结束 / stop）
  await test("R1.2 meta: ownerToken identity, rev sync, status/reason on play/natural/stop", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); }
    });
    const token = { id: 42, active: true, phase: "pending" };

    assert.strictEqual(reader.getExecutionRev(), reader.rev, "getExecutionRev 与内部 rev 同源");
    const ok = reader.play("唯一一句话。", { ownerToken: token });
    assert.strictEqual(ok, true, "成功起播返回 true");
    assert.strictEqual(reader.ownerToken, token, "ownerToken 保存为传入对象同一性");

    const playEv = events.find((e) => e.s === "playing");
    assert.ok(playEv, "必须发出 playing");
    assert.ok(playEv.meta, "onStateChange 必须携带 meta");
    assert.strictEqual(playEv.meta.ownerToken, token, "PLAYING meta.ownerToken 对象同一性");
    assert.strictEqual(playEv.meta.rev, reader.getExecutionRev(), "PLAYING meta.rev === getExecutionRev()");
    assert.strictEqual(playEv.meta.status, "playing");
    assert.strictEqual(playEv.meta.reason, "playing");

    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);
    const u = mockSpeech.speakHistory[0];
    u.onstart();
    u.onend(); // 自然结束 → IDLE

    const idleEv = events.filter((e) => e.s === "idle").pop();
    assert.ok(idleEv, "自然结束必须发出 idle");
    assert.strictEqual(idleEv.meta.ownerToken, token, "自然结束 meta 保留本次 ownerToken");
    assert.strictEqual(idleEv.meta.rev, reader.getExecutionRev(), "自然结束 meta.rev 同步");
    assert.strictEqual(idleEv.meta.status, "idle");
    assert.strictEqual(idleEv.meta.reason, "natural");

    // stop → ownerToken=null
    reader.play("第二句。", { ownerToken: token });
    reader.stop();
    const stopEv = events.filter((e) => e.s === "idle").pop();
    assert.strictEqual(stopEv.meta.ownerToken, null, "stop IDLE meta.ownerToken 必须为 null");
    assert.strictEqual(stopEv.meta.reason, "stopped");
    assert.strictEqual(reader.ownerToken, null, "stop 后内部归属清空");
  });

  // 10. not-allowed：rev 先递增再发 ERROR，meta.rev 为自增后值，ownerToken 保留
  await test("R1.2 not-allowed: post-increment rev in meta, ownerToken preserved", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); }
    });
    const token = { id: 7, active: true, phase: "playing" };
    reader.play("一句。二句。", { ownerToken: token });
    await new Promise((r) => setTimeout(r, 120));
    const u = mockSpeech.speakHistory[0];
    const revBefore = reader.getExecutionRev();

    u.onerror({ error: "not-allowed" });
    assert.strictEqual(reader.state, ClipReader.State.ERROR);
    const errEv = events.filter((e) => e.s === "error").pop();
    assert.strictEqual(errEv.meta.reason, "not-allowed", "reason 区分 not-allowed");
    assert.strictEqual(errEv.meta.ownerToken, token, "not-allowed 前保留 ownerToken");
    assert.ok(errEv.meta.rev > revBefore, "meta.rev 为 rev++ 之后的自增后值");
    assert.strictEqual(errEv.meta.rev, reader.getExecutionRev(), "meta.rev === getExecutionRev()");
    assert.strictEqual(errEv.meta.status, "error");
  });

  // 11. 真实错误 meta 携带本任务 ownerToken
  await test("R1.2 real error meta: ownerToken captured for current task", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); }
    });
    const token = { id: 11, active: true };
    reader.play("错误句。", { ownerToken: token });
    await new Promise((r) => setTimeout(r, 120));
    const u = mockSpeech.speakHistory[0];
    u.onerror({ error: "synthesis-failed" }); // 无重试 → ERROR
    const errEv = events.filter((e) => e.s === "error").pop();
    assert.strictEqual(errEv.meta.reason, "error");
    assert.strictEqual(errEv.meta.ownerToken, token, "真实错误 meta 携带本任务归属");
    assert.strictEqual(errEv.meta.rev, reader.getExecutionRev());
    assert.strictEqual(errEv.err, "synthesis-failed");
  });

  // 12. play 失败起播：empty-text 与 no-speech 可区分，且 rev++ 已作废旧代次
  await test("R1.2 play failure: empty-text vs no-speech distinguishable, old gen invalidated", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const eventsA = [];
    const readerA = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { eventsA.push({ s, err, meta }); }
    });
    const tokenOld = { id: 1, active: true };
    const tokenNew = { id: 2, active: true };
    readerA.play("有效句子。", { ownerToken: tokenOld });
    await new Promise((r) => setTimeout(r, 120));
    const uOld = mockSpeech.speakHistory[0];
    const revBeforeFail = readerA.getExecutionRev();

    // 空文本失败：rev++ 已发生，旧 utterance 已作废
    const okEmpty = readerA.play("", { ownerToken: tokenNew });
    assert.strictEqual(okEmpty, false, "空文本 play 返回 false");
    assert.ok(readerA.getExecutionRev() > revBeforeFail, "失败起播同样 rev++ 作废旧代次");
    const emptyEv = eventsA.filter((e) => e.s === "error").pop();
    assert.strictEqual(emptyEv.meta.reason, "empty-text", "空文本失败原因 empty-text");
    assert.strictEqual(emptyEv.err, "empty-text");
    assert.strictEqual(emptyEv.meta.ownerToken, tokenNew, "失败 meta 携带新 ownerToken");

    // 旧 A 回调不得再影响状态
    const stateAfterFail = readerA.state;
    const eventsAfter = eventsA.length;
    uOld.onend();
    assert.strictEqual(eventsA.length, eventsAfter, "过期 onend 不发状态回调");
    assert.strictEqual(readerA.state, stateAfterFail, "过期 onend 不改状态");

    // no-speech 失败：与 empty-text 可区分
    const eventsB = [];
    const readerB = new ClipReader.Reader({
      speechSynthesis: null,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { eventsB.push({ s, err, meta }); }
    });
    readerB.setText("有句子。");
    const okNoSpeech = readerB.play();
    assert.strictEqual(okNoSpeech, false, "无 speech API play 返回 false");
    const noSpEv = eventsB.filter((e) => e.s === "error").pop();
    assert.strictEqual(noSpEv.meta.reason, "no-speech", "无语音失败原因 no-speech");
    assert.notStrictEqual(noSpEv.meta.reason, "empty-text", "两种失败原因必须可区分");
    assert.strictEqual(noSpEv.err, "no speechSynthesis available", "保留既有 no-speech err 文案");
  });

  // 13. 场景 B：首句 100ms timer 已入队、被清除后仍手动执行 → 不得提交 speak
  await test("R1.2 stale timer B: queued first-sentence timer fired after stop does not speak", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const token = { id: 10, active: true };
    reader.play("第一句。第二句。", { ownerToken: token });
    assert.strictEqual(clock.countActive(100), 1, "首句 timer 已入队");

    reader.stop(); // clearTimeout 标记清除 + rev++
    assert.strictEqual(clock.countActive(100), 0, "stop 后 timer 已被清除");
    const eventsAfterStop = events.length;
    const stateAfterStop = reader.state;
    const speakBefore = reader.metrics.speakCalls;
    const staleDropsBefore = reader.metrics.staleDrops;

    // 场景 B：回调已入队，清除无效，手动执行
    clock.fireQueuedEvenIfCleared(100);

    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "过期首句 timer 不得提交 speak");
    assert.strictEqual(mockSpeech.speakHistory.length, 0, "底层无 speak");
    assert.strictEqual(reader.state, stateAfterStop, "过期 timer 不改状态");
    assert.strictEqual(events.length, eventsAfterStop, "过期 timer 不发 onStateChange");
    assert.ok(reader.metrics.staleDrops > staleDropsBefore, "过期 timer 计入 staleDrops");
  });

  // 14. 场景 B：setVoice 重启 timer 在 stop 后手动执行不得提交
  await test("R1.2 stale timer B: setVoice restart timer after stop does not speak", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.setVoice({ voiceURI: "A", name: "A" });
    reader.play("第一句。第二句。");
    assert.ok(clock.fireActive(100), "首句 timer 应可触发");
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    // 朗读中切音色 → 重启 timer 入队（100ms）
    reader.setVoice({ voiceURI: "B", name: "B" });
    assert.strictEqual(clock.countActive(100), 1, "setVoice 重启 timer 入队");

    reader.stop();
    const speakBefore = reader.metrics.speakCalls;
    const stateAfterStop = reader.state;
    const eventsAfterStop = events.length;
    const staleDropsBefore = reader.metrics.staleDrops;

    clock.fireQueuedEvenIfCleared(100);
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "过期重启 timer 不得提交");
    assert.strictEqual(reader.state, stateAfterStop, "过期重启 timer 不改状态");
    assert.strictEqual(events.length, eventsAfterStop, "过期重启 timer 不发状态回调");
    assert.ok(reader.metrics.staleDrops > staleDropsBefore, "计入 staleDrops");
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "无额外 speak");
  });

  // 15. 场景 A+B：setVoice 重启期间 pause 清除 timer；即使手动执行也不提交
  await test("R1.2 setVoice restart: pause in window clears timer (A), manual fire still blocked (B)", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.setVoice({ voiceURI: "A", name: "A" });
    reader.play("第一句。第二句。");
    assert.ok(clock.fireActive(100));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    reader.setVoice({ voiceURI: "B", name: "B" });
    assert.strictEqual(clock.countActive(100), 1, "重启 timer 入队");

    // 窗口内 pause：isPendingStart=true → clearPendingTimer（场景 A）
    reader.pause();
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);
    assert.strictEqual(clock.countActive(100), 0, "pause 清除重启 timer");

    const speakBefore = reader.metrics.speakCalls;
    // 场景 B 兜底：手动执行已清除回调，state=PAUSED 拦截
    clock.fireQueuedEvenIfCleared(100);
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "清除后无提交");
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "无额外 speak");
  });

  // 16. 场景 B：暂停 200ms 验证 timer 在 resume 后手动执行被 guard 拦截
  await test("R1.2 stale timer B: pause 200ms validation after resume discarded", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("句子内容。");
    assert.ok(clock.fireActive(100));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    reader.pause(); // PAUSED + 200ms 验证 timer 入队（不在 pendingTimer 字段）
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);
    assert.strictEqual(clock.countActive(200), 1, "200ms 验证 timer 入队");

    reader.resume(); // opToken++ 使 pause guard 失配
    const eventsAfterResume = events.length;
    const stateAfterResume = reader.state;
    const pauseNativeBefore = reader.metrics.pauseNative;
    const pauseBpBefore = reader.metrics.pauseBreakpoint;
    const revBeforeFire = reader.rev;
    const staleDropsBefore = reader.metrics.staleDrops;

    // 场景 B：200ms 回调已入队，手动执行
    clock.fireQueuedEvenIfCleared(200);

    assert.strictEqual(reader.state, stateAfterResume, "过期 200ms 验证不改状态");
    assert.strictEqual(events.length, eventsAfterResume, "过期 200ms 验证不发 onStateChange");
    assert.strictEqual(reader.metrics.pauseNative, pauseNativeBefore, "不置 native");
    assert.strictEqual(reader.metrics.pauseBreakpoint, pauseBpBefore, "不置 breakpoint");
    assert.strictEqual(reader.rev, revBeforeFire, "不 rev++");
    assert.ok(reader.metrics.staleDrops > staleDropsBefore, "guard 失配计入 staleDrops");
  });

  // 17. 场景 B：恢复重排队 timer 在 stop 后手动执行不得提交
  await test("R1.2 stale timer B: resume requeue timer after stop does not speak", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("甲句。乙句。");
    // 首句窗口内 pause → 不提交，submittedInTask=0
    reader.pause();
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);
    reader.resume(); // 重排队 100ms timer
    assert.strictEqual(clock.countActive(100), 1, "重排队 timer 入队");

    const speakBefore = reader.metrics.speakCalls;
    reader.stop();
    const stateAfterStop = reader.state;
    const eventsAfterStop = events.length;

    clock.fireQueuedEvenIfCleared(100);
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "过期重排队不得提交");
    assert.strictEqual(reader.state, stateAfterStop, "过期重排队不改状态");
    assert.strictEqual(events.length, eventsAfterStop, "过期重排队不发状态回调");
    assert.strictEqual(mockSpeech.speakHistory.length, 0, "无 speak");
  });

  // 18. 场景 B：断点续读 timer 在 stop 后手动执行不得提交
  await test("R1.2 stale timer B: breakpoint resume timer after stop does not speak", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("一句。二句。");
    assert.ok(clock.fireActive(100));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    reader.pause();
    mockSpeech.paused = false; // 模拟在线语音 pause() 无效 → 断点路径
    assert.ok(clock.fireActive(200), "200ms 验证可触发");
    assert.strictEqual(reader.metrics.pauseBreakpoint, 1, "走断点路径");
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);

    reader.resume(); // 断点续读 100ms timer
    assert.strictEqual(clock.countActive(100), 1, "断点续读 timer 入队");

    const speakBefore = reader.metrics.speakCalls;
    reader.stop();
    const eventsAfterStop = events.length;
    const stateAfterStop = reader.state;

    clock.fireQueuedEvenIfCleared(100);
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "过期断点续读不得提交");
    assert.strictEqual(reader.state, stateAfterStop, "过期断点续读不改状态");
    assert.strictEqual(events.length, eventsAfterStop, "过期断点续读不发状态回调");
  });

  // 19. 场景 B：2s 瞬态重试 timer 在 stop 后手动执行不得重试
  await test("R1.2 stale timer B: 2s retry timer after stop does not retry", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      retryOnTransientError: true,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("重试句子。");
    assert.ok(clock.fireActive(100));
    const u = mockSpeech.speakHistory[0];
    const speakBefore = reader.metrics.speakCalls;

    u.onerror({ error: "synthesis-failed" }); // 首次瞬态 → 2s 重试 timer
    assert.strictEqual(reader.state, ClipReader.State.PLAYING, "首次瞬态保持 PLAYING");
    assert.strictEqual(reader.metrics.retries, 1);
    assert.strictEqual(clock.countActive(2000), 1, "2s 重试 timer 入队");

    reader.stop(); // rev++ 作废；2s timer 不在 pendingTimer
    const stateAfterStop = reader.state;
    const eventsAfterStop = events.length;
    const staleDropsBefore = reader.metrics.staleDrops;

    clock.fireQueuedEvenIfCleared(2000);
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "过期重试不得 speak");
    assert.strictEqual(reader.state, stateAfterStop, "过期重试不改状态");
    assert.strictEqual(events.length, eventsAfterStop, "过期重试不发状态回调");
    assert.ok(reader.metrics.staleDrops > staleDropsBefore, "guard 失配计入 staleDrops");
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "无额外 utterance");
  });

  // 20. 过期 utterance 回调不发状态、不把新任务令牌附到旧回调
  await test("R1.2 stale utterance: no state emit, no newer ownerToken on old callbacks", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); }
    });
    const tokenA = { id: "A", active: true };
    const tokenB = { id: "B", active: true };

    reader.play("A句。A二句。", { ownerToken: tokenA });
    await new Promise((r) => setTimeout(r, 120));
    const uA = mockSpeech.speakHistory[0];
    const revA = reader.getExecutionRev();

    reader.play("B句。B二句。", { ownerToken: tokenB });
    const revB = reader.getExecutionRev();
    assert.notStrictEqual(revA, revB);

    const eventsAfterB = events.length;
    const staleBefore = reader.metrics.staleEvents;

    uA.onend();
    assert.strictEqual(reader.metrics.staleEvents, staleBefore + 1, "A onend 记 stale");
    assert.strictEqual(events.length, eventsAfterB, "过期 onend 不发 onStateChange");

    uA.onerror({ error: "network" });
    assert.strictEqual(reader.metrics.staleEvents, staleBefore + 2, "A onerror 记 stale");
    assert.strictEqual(events.length, eventsAfterB, "过期 onerror 不发 onStateChange");

    // B 的 PLAYING meta 必须是 tokenB
    const playB = events.find((e) => e.s === "playing" && e.meta && e.meta.ownerToken === tokenB);
    assert.ok(playB, "B 的 PLAYING meta 携带 tokenB");
    // A 不得在 B 期间发出 idle/error（终止事件）
    const aLeak = events.filter(
      (e) => e.meta && e.meta.ownerToken === tokenA && (e.s === "idle" || e.s === "error")
    );
    assert.strictEqual(aLeak.length, 0, "不得用 A 归属发出 B 期间的终止事件");
  });

  // 21. getExecutionRev 跟踪断点 rev++，resume meta.rev 仍对齐且 ownerToken 不变
  await test("R1.2 getExecutionRev tracks breakpoint rev++, resume meta stays aligned", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const token = { id: 9, active: true };
    reader.play("断点测试句。下一句。", { ownerToken: token });
    assert.ok(clock.fireActive(100));
    reader.pause();
    mockSpeech.paused = false; // 在线语音
    const revBeforeBp = reader.getExecutionRev();
    assert.ok(clock.fireActive(200));
    assert.strictEqual(reader.metrics.pauseBreakpoint, 1);
    assert.ok(reader.getExecutionRev() > revBeforeBp, "断点路径 rev++");
    assert.strictEqual(reader.getExecutionRev(), reader.rev, "getExecutionRev 同步");

    const eventsBefore = events.length;
    reader.resume();
    const playEv = events.slice(eventsBefore).find((e) => e.s === "playing");
    assert.ok(playEv, "resume 发出 playing");
    assert.strictEqual(playEv.meta.rev, reader.getExecutionRev(), "resume meta.rev 同步");
    assert.strictEqual(playEv.meta.ownerToken, token, "同任务 ownerToken 不变");
    assert.strictEqual(playEv.meta.reason, "resumed");
  });

  // 22. setText 经 stop 清归属：IDLE meta.ownerToken=null，与 play 可再绑定
  await test("R1.2 setText via stop: IDLE meta ownerToken null, replay rebinds", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); }
    });
    const token1 = { id: 1, active: true };
    const token2 = { id: 2, active: true };
    reader.play("旧文本。", { ownerToken: token1 });
    reader.setText("新文本。");
    const stopEv = events.filter((e) => e.s === "idle").pop();
    assert.strictEqual(stopEv.meta.ownerToken, null, "setText→stop 的 IDLE ownerToken=null");
    assert.strictEqual(stopEv.meta.reason, "stopped");
    assert.strictEqual(reader.ownerToken, null);

    reader.play(undefined, { ownerToken: token2 }); // 兼容：无 text 参数沿用 setText 结果
    const playEv = events.filter((e) => e.s === "playing").pop();
    assert.strictEqual(playEv.meta.ownerToken, token2, "再次 play 重新绑定 ownerToken");
    assert.strictEqual(reader.ownerToken, token2);
  });

  // ==========================================================================
  // 复审退回修正（跨任务交叉 + 归属终态生命周期）
  // ==========================================================================

  // 23. A→B：旧首句 timer 迟到不得清除 B 的 timer / 改 B 等待状态；B 仍正常播一次
  await test("R1.2 cross-task A→B: stale first-sentence timer cannot clobber B pending state", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const tokenA = { id: "A", active: true };
    const tokenB = { id: "B", active: true };

    reader.play("A第一句。A第二句。", { ownerToken: tokenA });
    const idA = clock.latestId(100);
    assert.ok(idA, "A 首句 timer 已入队");

    // B 在 A 的 100ms 窗口内替换
    reader.play("B第一句。B第二句。", { ownerToken: tokenB });
    const idB = reader.pendingTimer;
    assert.ok(idB && idB !== idA, "B 获得新 timer 引用");
    assert.strictEqual(reader.isPendingStart, true, "B 处于等待窗口");
    const eventsAfterB = events.length;
    const speakBefore = reader.metrics.speakCalls;
    const stateAfterB = reader.state;

    // A 的过期回调迟到执行（已入队、clear 无效）
    const currentIndexAfterB = reader.currentIndex;
    const staleDropsBefore = reader.metrics.staleDrops;

    assert.ok(clock.fireById(idA), "A 的旧回调可被手动执行");
    assert.strictEqual(reader.currentIndex, currentIndexAfterB, "A 不得改变 B 的 currentIndex");
    assert.strictEqual(reader.metrics.staleDrops, staleDropsBefore + 1, "A 失效触发一次 staleDrops");
    assert.strictEqual(reader.pendingTimer, idB, "A 不得清除 B 的 pendingTimer");
    assert.strictEqual(reader.isPendingStart, true, "A 不得改 B 的 isPendingStart");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "A 不得触发 speak");
    assert.strictEqual(events.length, eventsAfterB, "A 不得发状态回调");
    assert.strictEqual(reader.state, stateAfterB, "A 不得改状态");

    // B 正常执行恰好一次
    assert.ok(clock.fireById(idB), "B 的 timer 可执行");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore + 1, "B 恰好提交一次");
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "底层恰好一次 speak");
    assert.strictEqual(reader.pendingTimer, null, "B 执行后清空自己的 timer");
    assert.strictEqual(reader.isPendingStart, false, "B 执行后退出等待窗口");
  });

  // 24. A→B：旧 setVoice 重启 timer 迟到不得影响 B；B 仍正常播一次
  await test("R1.2 cross-task A→B: stale setVoice restart timer cannot affect B", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const tokenA = { id: "A", active: true };
    const tokenB = { id: "B", active: true };

    reader.setVoice({ voiceURI: "VA", name: "VA" });
    reader.play("A句。A二句。", { ownerToken: tokenA });
    assert.ok(clock.fireActive(100));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    // 朗读中切音色 → 重启 timer；在窗口内被 B 替换
    reader.setVoice({ voiceURI: "VB", name: "VB" });
    const idVoiceA = clock.latestId(100);
    assert.ok(idVoiceA, "A 的 setVoice 重启 timer 已入队");

    reader.play("B第一句。B第二句。", { ownerToken: tokenB });
    const idB = reader.pendingTimer;
    assert.ok(idB && idB !== idVoiceA, "B 获得新 timer 引用");
    const eventsAfterB = events.length;
    const speakBefore = reader.metrics.speakCalls;

    assert.ok(clock.fireById(idVoiceA), "A 的旧重启回调可被手动执行");
    assert.strictEqual(reader.pendingTimer, idB, "A 不得清除 B 的 pendingTimer");
    assert.strictEqual(reader.isPendingStart, true, "A 不得改 B 的 isPendingStart");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "A 不得触发 speak");
    assert.strictEqual(events.length, eventsAfterB, "A 不得发状态回调");

    assert.ok(clock.fireById(idB), "B 的 timer 可执行");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore + 1, "B 恰好提交一次");
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "底层共两次 speak（A 已开口 + B 一次）");
    assert.strictEqual(mockSpeech.speakHistory[1].text, "B第一句。", "B 从首句开始");
  });

  // 25. A→B：旧恢复重排队 timer 迟到不得影响 B；B 仍正常播一次
  await test("R1.2 cross-task A→B: stale resume requeue timer cannot affect B", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const tokenA = { id: "A", active: true };
    const tokenB = { id: "B", active: true };

    reader.play("甲句。乙句。", { ownerToken: tokenA });
    reader.pause(); // 窗口内 pause：submittedInTask=0
    assert.strictEqual(reader.state, ClipReader.State.PAUSED);
    reader.resume(); // 重排队 100ms timer
    const idQ = clock.latestId(100);
    assert.ok(idQ, "A 的重排队 timer 已入队");

    reader.play("B第一句。B第二句。", { ownerToken: tokenB });
    const idB = reader.pendingTimer;
    assert.ok(idB && idB !== idQ, "B 获得新 timer 引用");
    assert.strictEqual(reader.isPendingStart, true);
    const eventsAfterB = events.length;
    const speakBefore = reader.metrics.speakCalls;

    assert.ok(clock.fireById(idQ), "A 的旧重排队回调可被手动执行");
    assert.strictEqual(reader.pendingTimer, idB, "A 不得清除 B 的 pendingTimer");
    assert.strictEqual(reader.isPendingStart, true, "A 不得改 B 的 isPendingStart");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "A 不得触发 speak");
    assert.strictEqual(events.length, eventsAfterB, "A 不得发状态回调");
    assert.strictEqual(mockSpeech.speakHistory.length, 0, "尚无 speak");

    assert.ok(clock.fireById(idB), "B 的 timer 可执行");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore + 1, "B 恰好提交一次");
    assert.strictEqual(mockSpeech.speakHistory.length, 1, "底层恰好一次 speak");
  });

  // 26. A→B：旧断点续读 timer 迟到不得影响 B；B 仍正常播一次
  await test("R1.2 cross-task A→B: stale breakpoint resume timer cannot affect B", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const events = [];
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events.push({ s, err, meta }); },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    const tokenA = { id: "A", active: true };
    const tokenB = { id: "B", active: true };

    reader.play("一句。二句。", { ownerToken: tokenA });
    assert.ok(clock.fireActive(100));
    assert.strictEqual(mockSpeech.speakHistory.length, 1);

    reader.pause();
    mockSpeech.paused = false; // 在线语音 → 断点路径
    assert.ok(clock.fireActive(200));
    assert.strictEqual(reader.metrics.pauseBreakpoint, 1);
    reader.resume(); // 断点续读 100ms timer
    const idBP = clock.latestId(100);
    assert.ok(idBP, "A 的断点续读 timer 已入队");

    reader.play("B第一句。B第二句。", { ownerToken: tokenB });
    const idB = reader.pendingTimer;
    assert.ok(idB && idB !== idBP, "B 获得新 timer 引用");
    const eventsAfterB = events.length;
    const speakBefore = reader.metrics.speakCalls;

    assert.ok(clock.fireById(idBP), "A 的旧断点续读回调可被手动执行");
    assert.strictEqual(reader.pendingTimer, idB, "A 不得清除 B 的 pendingTimer");
    assert.strictEqual(reader.isPendingStart, true, "A 不得改 B 的 isPendingStart");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "A 不得触发 speak");
    assert.strictEqual(events.length, eventsAfterB, "A 不得发状态回调");

    assert.ok(clock.fireById(idB), "B 的 timer 可执行");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore + 1, "B 恰好提交一次");
    assert.strictEqual(mockSpeech.speakHistory.length, 2, "底层共两次 speak");
    assert.strictEqual(mockSpeech.speakHistory[1].text, "B第一句。", "B 从首句开始");
  });

  // 27. 归属终态生命周期：自然结束/错误在 meta 发出后条件清理；同步新任务不被误清
  await test("R1.2 ownership lifecycle: terminal clear after meta; sync new play preserved", async () => {
    // 部分 1：自然结束 → meta 带 token，发出后 reader.ownerToken 清空
    const mock1 = new MockSpeechSynthesis();
    const events1 = [];
    const reader1 = new ClipReader.Reader({
      speechSynthesis: mock1,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events1.push({ s, err, meta }); }
    });
    const token1 = { id: 1, active: true };
    reader1.play("唯一句。", { ownerToken: token1 });
    await new Promise((r) => setTimeout(r, 120));
    const u1 = mock1.speakHistory[0];
    u1.onstart();
    u1.onend();
    const idle1 = events1.filter((e) => e.s === "idle").pop();
    assert.strictEqual(idle1.meta.ownerToken, token1, "自然结束 meta 仍带原 token");
    assert.strictEqual(reader1.ownerToken, null, "发出后内部归属条件清理，不无期限残留");

    // 部分 2：真实错误同样在 meta 发出后清理
    const mock2 = new MockSpeechSynthesis();
    const events2 = [];
    const reader2 = new ClipReader.Reader({
      speechSynthesis: mock2,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => { events2.push({ s, err, meta }); }
    });
    const token2 = { id: 2, active: true };
    reader2.play("错误句。", { ownerToken: token2 });
    await new Promise((r) => setTimeout(r, 120));
    mock2.speakHistory[0].onerror({ error: "synthesis-failed" });
    const err2 = events2.filter((e) => e.s === "error").pop();
    assert.strictEqual(err2.meta.ownerToken, token2, "错误 meta 仍带原 token");
    assert.strictEqual(reader2.ownerToken, null, "错误发出后内部归属条件清理");

    // 部分 3：onStateChange 内同步启动新任务 → 不得被终态清理误清
    const mock3 = new MockSpeechSynthesis();
    const events3 = [];
    const tokenOld = { id: "old", active: true };
    const tokenNew = { id: "new", active: true };
    const reader3 = new ClipReader.Reader({
      speechSynthesis: mock3,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => {
        events3.push({ s, err, meta });
        if (s === "idle" && meta && meta.reason === "natural") {
          // 模拟应用层在自然结束回调里同步起新任务
          reader3.play("新任务句。", { ownerToken: tokenNew });
        }
      }
    });
    reader3.play("旧任务句。", { ownerToken: tokenOld });
    await new Promise((r) => setTimeout(r, 120));
    const u3 = mock3.speakHistory[0];
    u3.onstart();
    u3.onend(); // 自然结束 → 同步 play 新任务
    assert.strictEqual(reader3.ownerToken, tokenNew, "同步新任务的 ownerToken 不被误清");
    assert.strictEqual(reader3.state, ClipReader.State.PLAYING, "新任务已起播");
    const playNew = events3.find((e) => e.s === "playing" && e.meta && e.meta.ownerToken === tokenNew);
    assert.ok(playNew, "新任务 PLAYING meta 携带 tokenNew");
  });

  // ==========================================================================
  // 补充测试（针对附条件通过审查意见）：
  //   1. 验证 stale timer 只增加 staleDrops、不修改 currentIndex/state/speakCalls
  //   2. 独立验证同一代次内的 timer 身份检查 (`pendingTimer !== timerId`)
  //   3. 补充真实错误路径下同步启动新任务的归属保护（error reason）
  // ==========================================================================

  // 28. A→B 验证 stale timer 仅增 staleDrops 且不改 currentIndex
  await test("R1.2 stale timer metrics: increments staleDrops, preserves currentIndex", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("句子零。句子一。句子二。");
    const idA = clock.latestId(100);
    reader.play("新任务。");
    const idB = reader.pendingTimer;

    const idxBefore = reader.currentIndex;
    const staleDropsBefore = reader.metrics.staleDrops;

    assert.ok(clock.fireById(idA));
    assert.strictEqual(reader.currentIndex, idxBefore, "stale timer 不得改 currentIndex");
    assert.strictEqual(reader.metrics.staleDrops, staleDropsBefore + 1, "stale timer 记入 staleDrops");

    clock.clearTimeout(idB);
  });

  // 29. 同一执行代次内 timer 身份检查：rev 虽匹配但 pendingTimer 被替换，旧 timer 不得清除新 timer
  await test("R1.2 same-rev timer identity guard: stale timer with matching rev but old id cannot clobber newer timer", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const clock = makeFakeClock();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    });
    reader.play("第一句。第二句。");
    const idFirst = reader.pendingTimer;
    assert.ok(idFirst, "首句 timer 入队");

    const idSecond = reader._setTimeout(() => {}, 100);
    reader.pendingTimer = idSecond; // 模拟 pendingTimer 指向新 id，而老闭包持有 idFirst

    const staleDropsBefore = reader.metrics.staleDrops;
    const speakBefore = reader.metrics.speakCalls;
    const stateBefore = reader.state;

    assert.ok(clock.fireById(idFirst), "执行旧 idFirst 回调");

    // 三元组仍匹配 → guardValid 不计数；身份层是静默二道防线：
    // 只要求不改任何业务状态，不要求 staleDrops（计数以 guardValid 实现为准）
    assert.strictEqual(reader.pendingTimer, idSecond, "身份校验失败：旧 timer 不得清空或改写当前 pendingTimer");
    assert.strictEqual(reader.metrics.speakCalls, speakBefore, "身份校验失败：不得触发 speak");
    assert.strictEqual(reader.state, stateBefore, "身份校验失败：不得改状态");
    assert.strictEqual(reader.metrics.staleDrops, staleDropsBefore, "身份层静默返回，不计 staleDrops");

    clock.clearTimeout(idSecond);
  });

  // 30. 真实错误路径下同步启动新任务：ERROR 回调中起新 play，旧终态清理不得误清
  await test("R1.2 ownership lifecycle error path: sync new play in onerror preserved", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const events = [];
    const tokenOld = { id: "err-old", active: true };
    const tokenNew = { id: "err-new", active: true };
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t),
      onStateChange: (s, err, meta) => {
        events.push({ s, err, meta });
        if (s === "error" && meta && meta.reason === "error") {
          reader.play("错误后新任务句。", { ownerToken: tokenNew });
        }
      }
    });
    reader.play("错误句。", { ownerToken: tokenOld });
    await new Promise((r) => setTimeout(r, 120));
    mockSpeech.speakHistory[0].onerror({ error: "synthesis-failed" });

    assert.strictEqual(reader.ownerToken, tokenNew, "错误回调中同步起新任务的 ownerToken 不被误清");
    assert.strictEqual(reader.state, ClipReader.State.PLAYING, "新任务已起播");
    const playNew = events.find((e) => e.s === "playing" && e.meta && e.meta.ownerToken === tokenNew);
    assert.ok(playNew, "新任务 PLAYING meta 携带 tokenNew");
  });

  // 31. 默认 timer 必须绑定到全局：真实 Edge 以 Reader 为 this 调用 window.setTimeout
  //     会抛 "Illegal invocation"（159.0.4402.55 实测），导致首句永不提交 speak。
  await test("R1.2 default timers bound to global (browser Illegal invocation guard)", async () => {
    const mockSpeech = new MockSpeechSynthesis();
    const reader = new ClipReader.Reader({
      speechSynthesis: mockSpeech,
      utteranceFactory: (t) => new MockUtterance(t)
    });
    assert.notStrictEqual(reader._setTimeout, sandbox.setTimeout,
      "默认 setTimeout 必须是绑定到全局的函数，不能是裸 window.setTimeout");
    assert.notStrictEqual(reader._clearTimeout, sandbox.clearTimeout,
      "默认 clearTimeout 必须是绑定到全局的函数");
    let fired = false;
    const id = reader._setTimeout(() => { fired = true; }, 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(fired, true, "绑定后的 timer 仍可正常触发");
    reader._clearTimeout(id);
  });

  console.log("\n==========================================");
  const pass = results.filter((r) => r.ok).length;
  console.log(`UNIT TESTS COMPLETED: ${pass}/${results.length} PASS`);
  if (pass !== results.length) {
    process.exit(1);
  }
}

runAll();
