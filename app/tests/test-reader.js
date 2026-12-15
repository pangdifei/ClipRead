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

  console.log("\n==========================================");
  const pass = results.filter((r) => r.ok).length;
  console.log(`UNIT TESTS COMPLETED: ${pass}/${results.length} PASS`);
  if (pass !== results.length) {
    process.exit(1);
  }
}

runAll();
