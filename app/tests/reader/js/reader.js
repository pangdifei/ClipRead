"use strict";
// ClipRead 语音与句子调度器（Stage 1 部分 4 + Stage 2.x AutoLock R1.2 第一批 Reader 契约）
// 核心架构约束（冻结）：
//   1. 调度状态全在前端内存（C++ Host 不参与句子级调度）。
//   2. 每个任务拥有单调递增的 rev（版本代号），utterance 回调闭包携带 (rev, idx)。
//   3. 旧任务迟到的回调（stale callback）被过滤并标记为 stale，绝不污染新任务。
//   4. pause/resume 修复：首句 100ms 延迟窗口内的 pause/resume 确保 speak 提交次数=1、onstart=1。
//   5. onerror 显式状态转移：网络超时/错误立即退出朗读态，允许再次发起。
// R1.2 Reader 契约（第一批，设计基线 bf743c9）：
//   6. ownerToken 任务归属：play(text,{ownerToken}) 保存；stop/setText 清空；
//      自然结束/错误/not-allowed 在清理归属前用创建时捕获的令牌构造 meta。
//   7. getExecutionRev() 只读暴露当前代次；setState 同步发出
//      meta={ownerToken,rev,status,reason}，meta.rev 恒等于发出时点 getExecutionRev()。
//   8. 全部异步入口创建时捕获 rev/三元组 guard，执行前校验；失效操作不 setState、
//      不发 onStateChange、不提交 speak，仅记 stale 诊断。
//   9. play() 先 rev++ 作废旧代次再判空句/无语音；失败原因可区分
//      （empty-text / no-speech），失败也发带 ownerToken 的回调。
(function (global) {
  var State = {
    IDLE: "idle",
    PLAYING: "playing",
    PAUSED: "paused",
    ERROR: "error"
  };

  // 标点断句正则表达式（中文标点、英文标点、换行；含英文句点以支持英文文本）
  var SENTENCE_REGEX = /[^。．！？!?；;\n\r]+[。．！？!?；;\n\r]?/g;

  function splitSentences(text) {
    if (!text || typeof text !== "string") return [];
    var matches = text.match(SENTENCE_REGEX);
    if (!matches) return [];
    var res = [];
    for (var i = 0; i < matches.length; i++) {
      var s = matches[i].trim();
      if (s.length > 0) {
        // 如果单句过长（> 150 字符），按逗号或空格进一步拆分兜底
        if (s.length > 150) {
          var subs = s.split(/([，,、 ])/);
          var cur = "";
          for (var j = 0; j < subs.length; j++) {
            cur += subs[j];
            if (cur.length >= 60 || j === subs.length - 1) {
              if (cur.trim().length > 0) res.push(cur.trim());
              cur = "";
            }
          }
        } else {
          res.push(s);
        }
      }
    }
    return res;
  }

  function Reader(options) {
    options = options || {};
    this.speech = options.speechSynthesis || (typeof window !== "undefined" ? window.speechSynthesis : null);
    this.utteranceFactory = options.utteranceFactory || function (txt) {
      return new (typeof window !== "undefined" && window.SpeechSynthesisUtterance ? window.SpeechSynthesisUtterance : Object)(txt);
    };

    this.onStateChange = options.onStateChange || null;
    this.onSentence = options.onSentence || null;
    this.onStaleCallback = options.onStaleCallback || null;   // stale 回调监控通知
    this.onSpeakSubmit = options.onSpeakSubmit || null;       // speak() 提交监控通知
    this.onSpeakStart = options.onSpeakStart || null;         // utterance onstart（当前任务，非 stale）
    this.onRetry = options.onRetry || null;                   // 首次瞬态失败（§8.2：通道 C"重试中"）

    // Stage 2.3 §8.1（G1）：opToken 独立于 taskRev——taskRev 识别"任务"是否被
    // 替换/终止，opToken 识别"某一次异步操作"是否仍有效（同一任务内连续两次
    // pause/状态转换得到不同 token，首次暂停的 200ms 验证才能被识别为过期）。
    this.opToken = 0;
    this.pauseMode = "";              // "" | "native" | "breakpoint"（§8.1 能力验证分流）
    // 页面提供当前持有 epoch（§6.2 页面侧 fencing）；缺省恒 0（单元测试/夹具）
    this.getLeaseEpoch = options.getLeaseEpoch || function () { return 0; };
    // §8.2/F3：同句瞬态 synthesis-failed 重试仅产品页开启（retryOnTransientError）。
    // 既有单元测试（tests/test-reader.js，断言冻结）不带该选项 → 保持 Stage 1
    // 立即 ERROR 语义。
    this.retryOnTransient = options.retryOnTransientError === true;
    this.retryTaskRev = -1;           // 已用过重试额度的任务/句（每任务每句至多 1 次）
    this.retryIdx = -1;

    this.state = State.IDLE;
    this.rev = 0;                     // 单调递增的任务版本号
    this.ownerToken = null;           // R1.2：当前任务归属（play 设置；stop/setText 清空）
    this.sentences = [];
    this.currentIndex = 0;
    this.pendingTimer = null;         // 100ms 初始延迟定时器
    this.isPendingStart = false;      // 是否正处于 100ms 首句排队窗口
    this.submittedInTask = 0;         // 当前任务已向底层 speak() 提交的次数（每任务清零）
    this.lastError = null;

    // R1.2：可注入 timer（单元测试用假时钟模拟"已入队未执行"的过期回调）
    // 默认 timer 必须绑定到全局：浏览器（Edge 159 实测）以 Reader 为 this 调用
    // window.setTimeout 会抛 "Illegal invocation"，导致首句永不提交 speak。
    this._setTimeout = options.setTimeout || global.setTimeout.bind(global);
    this._clearTimeout = options.clearTimeout || global.clearTimeout.bind(global);

    // 播放配置
    this.voice = options.voice || null;
    this.rate = options.rate || 1.0;
    this.pitch = options.pitch || 1.0;
    this.volume = options.volume || 1.0;

    // 统计指标（支持精确测试断言）
    this.metrics = {
      speakCalls: 0,
      onstartEvents: 0,
      onendEvents: 0,
      onerrorEvents: 0,
      staleEvents: 0,
      // Stage 2.3 §8.1/§15：pause 能力验证路径与三元组过期丢弃计数
      pauseNative: 0,        // 200ms 验证：paused=true → native 暂停路径
      pauseBreakpoint: 0,    // 200ms 验证：paused=false（在线语音）→ 断点路径
      retries: 0,            // 瞂态 synthesis-failed 同句重试次数（F3）
      staleDrops: 0          // {taskRev, leaseEpoch, opToken} 三元组失配丢弃的操作数
    };
  }

  // -----------------------------------------------------------------------
  // Stage 2.3 §8.1（G1）：异步操作三元组守卫
  //   taskRev     —— 任务是否被替换/终止（stop/替换/切音色/抢占均 rev++）
  //   leaseEpoch  —— 朗读权是否仍归本页（页面缓存的当前 epoch；被抢/撤销即前进）
  //   opToken     —— 本操作之后是否又发起过新操作（pause/resume/重试各自 ++）
  // 三项全部匹配 → 操作仍有效；任一失配 → 直接丢弃（不 cancel、不改 state）。
  // -----------------------------------------------------------------------
  Reader.prototype.captureGuard = function () {
    return { taskRev: this.rev, leaseEpoch: this.getLeaseEpoch(), opToken: this.opToken };
  };

  Reader.prototype.guardValid = function (g) {
    var ok = g.taskRev === this.rev &&
             g.leaseEpoch === this.getLeaseEpoch() &&
             g.opToken === this.opToken;
    if (!ok) this.metrics.staleDrops++;
    return ok;
  };

  // §5.1/§15 第 5 步：任务版本的对外语义名（与页面 textRevision 双版本隔离——
  // 单纯编辑只动 textRevision，不动 readerTaskRevision → 在飞朗读的 onend/onerror
  // 链不因编辑被判 stale）。存储仍是 this.rev；单元测试直接用 reader.rev。
  Object.defineProperty(Reader.prototype, "readerTaskRevision", {
    get: function () { return this.rev; }
  });

  // R1.2 §2.2.2：当前执行代次的只读权威暴露（应用层 isCurrentReaderMeta 三重校验用）
  Reader.prototype.getExecutionRev = function () { return this.rev; };

  // R1.2 §2.2.2：同步发出完整 meta { ownerToken, rev, status, reason }。
  //   - meta.rev 取发出时点 this.rev（not-allowed 路径为 rev++ 之后的值）。
  //   - 异步回调必须显式传入创建时捕获的 ownerToken（第 4 参），不得读到新任务令牌；
  //     同步命令入口未传第 4 参时取当前 this.ownerToken。
  //   - onStateChange 在同一调用栈同步调用，回调期间 rev 不变。
  Reader.prototype.setState = function (s, err, reason, ownerToken) {
    this.state = s;
    if (err) this.lastError = err;
    if (typeof this.onStateChange === "function") {
      var token = arguments.length >= 4 ? ownerToken : this.ownerToken;
      var meta = {
        ownerToken: token === undefined ? null : token,
        rev: this.rev,
        status: s,
        reason: reason || null
      };
      try { this.onStateChange(s, err, meta); } catch (e) { console.error(e); }
    }
  };

  // R1 音色联动：朗读中切换音色 → 中断当前句，从当前句起用新音色续播。
  // 新 rev 使旧音色的迟到 onend/onerror 全部记为 stale：绝不推进新任务、
  // 绝不重复提交后续句子（T14 断言，不只验证新音色开口）。
  // 音色未实际变化（URI 相同）不重启——刷新/清单变化不应打断朗读。
  function voiceKey(v) { return v ? String(v.voiceURI || v.name || "") : ""; }

  Reader.prototype.setVoice = function (v) {
    var changed = voiceKey(v) !== voiceKey(this.voice);
    this.voice = v;
    if (!changed) return;
    if (this.state !== State.PLAYING) return;   // 待机/暂停：下一句（或恢复后当前句）自然使用新音色
    if (!this.speech || !this.sentences || this.sentences.length === 0) return;

    var self = this;
    ++this.rev;                            // 作废旧音色任务的全部回调
    this.retryTaskRev = -1;                // 新任务重新获得一次瞬态重试额度（F3）
    this.retryIdx = -1;
    this.clearPendingTimer();
    if (this.speech.cancel) this.speech.cancel();
    this.submittedInTask = 0;                   // 本任务重新计数（pause/resume 重排队依赖）
    this.isPendingStart = true;
    var idx = Math.min(Math.max(this.currentIndex, 0), this.sentences.length - 1);
    // R1.2：重启 timer 捕获完整三元组（含 leaseEpoch/opToken）——100ms 内
    // Lease 丢失或新操作互斥由守卫拦截，不只依赖 rev+state（审计收紧项）
    // 回调顺序（复审退回修正）：① guard ② timer 身份 ③ 才改共享状态 ④ 状态 ⑤ speak
    var restartGuard = this.captureGuard();
    // 沿用 P0-4：cancel 后延迟 100ms 提交，避免与 cancel 竞争
    var restartTimerId = this._setTimeout(function () {
      if (!self.guardValid(restartGuard)) return;
      if (self.pendingTimer !== restartTimerId) return;
      self.pendingTimer = null;
      self.isPendingStart = false;
      if (self.state !== State.PLAYING) return;
      self.speakSentence(restartGuard.taskRev, idx);
    }, 100);
    this.pendingTimer = restartTimerId;
  };
  Reader.prototype.setRate = function (r) { this.rate = r; };
  Reader.prototype.setPitch = function (p) { this.pitch = p; };
  Reader.prototype.setVolume = function (v) { this.volume = v; };

  Reader.prototype.setText = function (text) {
    this.stop();
    this.sentences = splitSentences(text);
    this.currentIndex = 0;
  };

  // R1.2 §2.2.1 / 审计 P0：play(text, { ownerToken }) 冻结接口。
  // 顺序强制：保存归属 → rev++ 作废旧代次 → 清理 → 重置 → 再判失败。
  // 失败原因可区分：empty-text / no-speech；成功返回 true，失败返回 false。
  // 兼容：无参 play()（配合 setText）仍可用，ownerToken 视为 null。
  Reader.prototype.play = function (text, options) {
    options = options || {};

    // 1) 先保存本次任务归属（成功/失败回调 meta 都用它）
    this.ownerToken = ("ownerToken" in options) ? options.ownerToken : null;

    // 2) 立即作废旧代次：旧任务 A 的任何迟到回调从此刻起全部 stale
    ++this.rev;
    this.retryTaskRev = -1;          // 新任务重新获得一次瞬态重试额度（F3）
    this.retryIdx = -1;
    this.clearPendingTimer();
    if (this.speech && this.speech.cancel) this.speech.cancel();

    // 3) 重置播放状态
    this.currentIndex = 0;
    this.submittedInTask = 0;
    this.isPendingStart = true;
    this.pauseMode = "";

    // 可选：直接携带权威文本（R1.2 冻结签名）；未传则沿用 setText 结果
    if (typeof text === "string") {
      this.sentences = splitSentences(text);
    }

    // 4) 失败检查在 rev++ 之后：失败也已作废旧代次，且原因可区分
    var failOwner = this.ownerToken;
    if (!this.sentences || this.sentences.length === 0) {
      this.isPendingStart = false;
      this.setState(State.ERROR, "empty-text", "empty-text");
      if (this.ownerToken === failOwner) this.ownerToken = null;
      return false;
    }
    if (!this.speech) {
      this.isPendingStart = false;
      this.setState(State.ERROR, "no speechSynthesis available", "no-speech");
      if (this.ownerToken === failOwner) this.ownerToken = null;
      return false;
    }

    // 5) 成功起播（ownerToken 为本次传入值）
    this.setState(State.PLAYING, null, "playing");

    var self = this;
    // R1.2：首句启动 timer 捕获完整三元组（Lease 丢失不得提交 speak）
    // 回调顺序（复审退回修正）：① guard ② timer 身份 ③ 才改共享状态 ④ 状态 ⑤ speak
    var startGuard = this.captureGuard();
    // P0-4/P0-3 约束：cancel 后延迟 100ms 提交首句，避免与 cancel 竞争
    var startTimerId = this._setTimeout(function () {
      if (!self.guardValid(startGuard)) return;
      if (self.pendingTimer !== startTimerId) return;
      self.pendingTimer = null;
      self.isPendingStart = false;
      if (self.state !== State.PLAYING) return;
      self.speakSentence(startGuard.taskRev, 0);
    }, 100);
    this.pendingTimer = startTimerId;
    return true;
  };

  Reader.prototype.speakSentence = function (taskRev, index) {
    if (this.rev !== taskRev) return;
    if (this.state !== State.PLAYING) return;
    // R1.2：本代次任务归属在状态发出前捕获（不得读到后续新任务的令牌）
    var taskOwner = this.ownerToken;
    if (index >= this.sentences.length) {
      // 自然结束：归属清理前先构造 meta（ownerToken 为本任务非 null 令牌）
      this.setState(State.IDLE, null, "natural", taskOwner);
      // 终态后条件清理：仅当同步回调未启动新任务时才清（避免无期限残留/误清新任务）
      if (this.ownerToken === taskOwner) this.ownerToken = null;
      return;
    }

    this.currentIndex = index;
    if (typeof this.onSentence === "function") {
      try { this.onSentence(index, this.sentences[index]); } catch (e) {}
    }

    var text = this.sentences[index];
    var u = this.utteranceFactory(text);
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.volume = this.volume;

    var self = this;
    // 闭包严格捕获当前 (taskRev, index)
    u.onstart = function () {
      if (self.rev !== taskRev) {
        self.metrics.staleEvents++;
        if (typeof self.onStaleCallback === "function") {
          self.onStaleCallback("onstart-stale", taskRev, index);
        }
        return;
      }
      self.metrics.onstartEvents++;
      if (typeof self.onSpeakStart === "function") {
        try { self.onSpeakStart(taskRev, index); } catch (e) {}
      }
    };

    u.onend = function () {
      if (self.rev !== taskRev) {
        self.metrics.staleEvents++;
        if (typeof self.onStaleCallback === "function") {
          self.onStaleCallback("onend-stale", taskRev, index);
        }
        return;   // 丢弃迟到事件，绝不递增新任务的 currentIndex
      }
      self.metrics.onendEvents++;
      if (self.state === State.PLAYING) {
        self.speakSentence(taskRev, index + 1);
      }
    };

    u.onerror = function (e) {
      var errStr = (e && e.error) ? e.error : String(e);
      if (self.rev !== taskRev) {
        self.metrics.staleEvents++;
        if (typeof self.onStaleCallback === "function") {
          self.onStaleCallback("onerror-stale", taskRev, index, errStr);
        }
        return;   // 丢弃旧任务的错误
      }
      self.metrics.onerrorEvents++;

      // 如果是正常打断（cancel/stop/replace 产生），且版本号匹配，则视为空闲转移
      if (errStr === "interrupted" || errStr === "canceled") {
        if (self.state === State.PLAYING) {
          self.setState(State.IDLE, null, errStr, taskOwner);
          if (self.ownerToken === taskOwner) self.ownerToken = null;
        }
        return;
      }

      // Stage 2.3 §8.2/F3：瞬态 synthesis-failed → 同句自动重试 1 次（2s 退避）。
      //   - 首次失败：保持 PLAYING、保留 Lease（其他 Tab 不被瞬时故障占住朗读权）
      //   - 重试定时器 opToken++ 后捕获三元组：2s 内替换文本/Stop/切音色/被抢占/
      //     新一次 pause → 任一失配即作废（不会覆盖新任务）；三元组含 leaseEpoch，
      //     重试发起时再次校验朗读权仍归本页（§10.2 首次失败行）
      //   - 再次失败（同任务同句额度已用）→ 走下方正常 ERROR 转移（F3 终次失败）
      //   - 仅产品页开启（retryOnTransientError）；单元测试保持 Stage 1 语义
      if (errStr === "synthesis-failed" && self.retryOnTransient &&
          self.state === State.PLAYING &&
          !(self.retryTaskRev === taskRev && self.retryIdx === index)) {
        self.retryTaskRev = taskRev;
        self.retryIdx = index;
        self.metrics.retries++;
        self.opToken++;
        var retryGuard = self.captureGuard();
        if (typeof self.onRetry === "function") {
          try { self.onRetry(taskRev, index); } catch (e) {}
        }
        self._setTimeout(function () {
          if (!self.guardValid(retryGuard)) return;   // 过期 → 丢弃（不发起）
          if (self.state !== State.PLAYING) return;
          self.speakSentence(retryGuard.taskRev, index);   // 同句重试
        }, 2000);
        return;   // 首次失败：不转 ERROR、不清队列（§10.2）
      }

      // 真实错误（如 network、synthesis-failed、not-allowed）：显式退出朗读态转移至 ERROR
      // §4.3（需求 2.2）：not-allowed → 立即终止当前任务并清空已排队的后续句子，
      // 确保唤醒后的补读是唯一调度链（旧任务残余句子不得与补读竞争）。
      if (errStr === "not-allowed") {
        self.rev++;
        self.clearPendingTimer();
        self.isPendingStart = false;
        if (self.speech && self.speech.cancel) self.speech.cancel();
        // meta.rev = 自增后值；ownerToken 用创建时捕获值——
        // rev++ 与 setState 之间不清理归属（R1.2 实现约束）
        self.setState(State.ERROR, errStr, "not-allowed", taskOwner);
        if (self.ownerToken === taskOwner) self.ownerToken = null;
        return;
      }
      // 真实错误：meta 携带本任务归属，归属清理只能在回调之后
      self.setState(State.ERROR, errStr, "error", taskOwner);
      if (self.ownerToken === taskOwner) self.ownerToken = null;
    };

    this.metrics.speakCalls++;
    this.submittedInTask++;
    if (typeof this.onSpeakSubmit === "function") {
      this.onSpeakSubmit(taskRev, index, text);
    }
    this.speech.speak(u);
  };

  Reader.prototype.pause = function () {
    if (this.state !== State.PLAYING) return;

    // 关键修复（P0-3 实施定义 4）：
    // 若在 100ms 首句排队窗口内被暂停，直接取消排队，不向底层 speak() 提交
    if (this.isPendingStart && this.pendingTimer) {
      this.clearPendingTimer();
      this.isPendingStart = false;
      this.setState(State.PAUSED, null, "paused");
      return;
    }

    // Stage 2.3 §8.1 能力验证式暂停（[R] F5：在线语音 pause() 无效、无 onpause）：
    // opToken++ 捕获三元组 → speech.pause() → 立即显示 PAUSED（"暂停中"，不闪烁）
    // → 200ms 后验证：三项全匹配才执行验证结果；任一失配 → 直接丢弃
    //   （窗口内 Stop/导入替换/切音色/Lease 抢占/自然结束 → 回调不可能污染新任务）
    this.opToken++;
    var guard = this.captureGuard();
    if (this.speech && this.speech.pause) {
      this.speech.pause();
    }
    this.setState(State.PAUSED, null, "paused");
    var self = this;
    this._setTimeout(function () {
      if (!self.guardValid(guard)) return;     // 三元组失配 → 丢弃（不 cancel、不改 state）
      if (self.state !== State.PAUSED) return;
      if (self.speech && self.speech.paused) {
        self.pauseMode = "native";             // 本地语音：native 暂停生效
        self.metrics.pauseNative++;
        return;
      }
      // 在线语音：paused 恒 false → 断点路径（句级）：记当前句 → cancel 当前 utterance
      self.pauseMode = "breakpoint";
      self.metrics.pauseBreakpoint++;
      self.rev++;                              // 作废当前任务的迟到回调
      self.clearPendingTimer();
      self.isPendingStart = false;
      if (self.speech && self.speech.cancel) self.speech.cancel();
    }, 200);
  };

  Reader.prototype.resume = function () {
    if (this.state !== State.PAUSED) return;

    // §8.1：resume 同样 opToken++ 捕获三元组——它会使仍在验证窗口内的
    // pause 回调过期（快速 pause→resume：什么都不发生，朗读自然继续）
    this.opToken++;
    this.setState(State.PLAYING, null, "resumed");
    var self = this;

    // 如果当前任务从未提交过（即被 pause 拦截在排队窗口中），则重新排队提交当前句。
    // 注意：必须用「本任务」计数 submittedInTask，而不是全局累计 speakCalls ——
    // 否则同一会话中此前的任务提交过之后，本分支会永远不可达（集成测试暴露的真实缺陷）。
    // 需求 2.2 R1：音色切换重启后 currentIndex 可能非 0（中断续播），按 currentIndex 重排队。
    if (this.submittedInTask === 0) {
      var requeueIdx = Math.min(Math.max(this.currentIndex, 0),
                                Math.max(this.sentences.length - 1, 0));
      var requeueGuard = this.captureGuard();   // §8.1：100ms 重排队同样三元组守卫
      this.isPendingStart = true;
      this.clearPendingTimer();
      // 回调顺序（复审退回修正）：① guard ② timer 身份 ③ 才改共享状态 ④ 状态 ⑤ speak
      var requeueTimerId = this._setTimeout(function () {
        if (!self.guardValid(requeueGuard)) return;
        if (self.pendingTimer !== requeueTimerId) return;
        self.pendingTimer = null;
        self.isPendingStart = false;
        if (self.state === State.PLAYING) {
          self.speakSentence(requeueGuard.taskRev, requeueIdx);
        }
      }, 100);
      this.pendingTimer = requeueTimerId;
      return;
    }

    // 断点续读（§8.1/§11.3）：从断点句起重读，沿用 cancel 后 100ms 延迟提交约定，
    // 同样捕获三元组校验（100ms 内 Stop/替换/被抢占/新 pause → 丢弃）
    if (this.pauseMode === "breakpoint") {
      var idx = Math.min(Math.max(this.currentIndex, 0),
                         Math.max(this.sentences.length - 1, 0));
      this.pauseMode = "";
      var bpGuard = this.captureGuard();
      this.isPendingStart = true;
      this.clearPendingTimer();
      // 回调顺序（复审退回修正）：① guard ② timer 身份 ③ 才改共享状态 ④ 状态 ⑤ speak
      var bpTimerId = this._setTimeout(function () {
        if (!self.guardValid(bpGuard)) return;
        if (self.pendingTimer !== bpTimerId) return;
        self.pendingTimer = null;
        self.isPendingStart = false;
        if (self.state === State.PLAYING) {
          self.speakSentence(bpGuard.taskRev, idx);
        }
      }, 100);
      this.pendingTimer = bpTimerId;
      return;
    }

    // native 恢复（或 pause 尚未完成 200ms 验证就已 resume：pause 因 opToken
    // 失配被丢弃，引擎从未进入断点 → 走既有恢复路径）
    this.pauseMode = "";
    if (this.speech && this.speech.resume) {
      this.speech.resume();
    }
  };

  Reader.prototype.stop = function () {
    this.rev++;   // 使任何正在进行或排队的 utterance 失效
    this.clearPendingTimer();
    this.isPendingStart = false;
    if (this.speech && this.speech.cancel) {
      this.speech.cancel();
    }
    this.currentIndex = 0;
    this.submittedInTask = 0;
    this.pauseMode = "";
    // R1.2：先清理归属再发 IDLE——meta.ownerToken 必须为 null
    this.ownerToken = null;
    this.setState(State.IDLE, null, "stopped");
  };

  Reader.prototype.clearPendingTimer = function () {
    if (this.pendingTimer) {
      this._clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  };

  global.ClipReader = {
    State: State,
    Reader: Reader,
    splitSentences: splitSentences
  };
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
