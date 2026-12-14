"use strict";
// ClipRead 语音与句子调度器（Stage 1 部分 4）
// 核心架构约束（冻结）：
//   1. 调度状态全在前端内存（C++ Host 不参与句子级调度）。
//   2. 每个任务拥有单调递增的 rev（版本代号），utterance 回调闭包携带 (rev, idx)。
//   3. 旧任务迟到的回调（stale callback）被过滤并标记为 stale，绝不污染新任务。
//   4. pause/resume 修复：首句 100ms 延迟窗口内的 pause/resume 确保 speak 提交次数=1、onstart=1。
//   5. onerror 显式状态转移：网络超时/错误立即退出朗读态，允许再次发起。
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

    this.state = State.IDLE;
    this.rev = 0;                     // 单调递增的任务版本号
    this.sentences = [];
    this.currentIndex = 0;
    this.pendingTimer = null;         // 100ms 初始延迟定时器
    this.isPendingStart = false;      // 是否正处于 100ms 首句排队窗口
    this.submittedInTask = 0;         // 当前任务已向底层 speak() 提交的次数（每任务清零）
    this.lastError = null;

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
      staleEvents: 0
    };
  }

  Reader.prototype.setState = function (s, err) {
    this.state = s;
    if (err) this.lastError = err;
    if (typeof this.onStateChange === "function") {
      try { this.onStateChange(s, err); } catch (e) { console.error(e); }
    }
  };

  Reader.prototype.setVoice = function (v) { this.voice = v; };
  Reader.prototype.setRate = function (r) { this.rate = r; };
  Reader.prototype.setPitch = function (p) { this.pitch = p; };
  Reader.prototype.setVolume = function (v) { this.volume = v; };

  Reader.prototype.setText = function (text) {
    this.stop();
    this.sentences = splitSentences(text);
    this.currentIndex = 0;
  };

  Reader.prototype.play = function () {
    if (!this.sentences || this.sentences.length === 0) return;
    if (!this.speech) {
      this.setState(State.ERROR, "no speechSynthesis available");
      return;
    }

    // 新任务：增加版本号，立即作废任何先前的任务与回调
    var taskRev = ++this.rev;
    this.clearPendingTimer();
    if (this.speech.cancel) this.speech.cancel();

    this.currentIndex = 0;
    this.submittedInTask = 0;         // 新任务：提交计数清零（不能用全局累计值判断）
    this.isPendingStart = true;
    this.setState(State.PLAYING);

    var self = this;
    // P0-4/P0-3 约束：cancel 后延迟 100ms 提交首句，避免与 cancel 竞争
    this.pendingTimer = setTimeout(function () {
      self.pendingTimer = null;
      self.isPendingStart = false;
      // 检查版本号是否依然活跃
      if (self.rev === taskRev && self.state === State.PLAYING) {
        self.speakSentence(taskRev, 0);
      }
    }, 100);
  };

  Reader.prototype.speakSentence = function (taskRev, index) {
    if (this.rev !== taskRev) return;
    if (this.state !== State.PLAYING) return;
    if (index >= this.sentences.length) {
      this.setState(State.IDLE);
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
          self.setState(State.IDLE);
        }
        return;
      }

      // 真实错误（如 network、synthesis-failed、not-allowed）：显式退出朗读态转移至 ERROR
      self.setState(State.ERROR, errStr);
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
      this.setState(State.PAUSED);
      return;
    }

    if (this.speech && this.speech.pause) {
      this.speech.pause();
    }
    this.setState(State.PAUSED);
  };

  Reader.prototype.resume = function () {
    if (this.state !== State.PAUSED) return;

    this.setState(State.PLAYING);
    var self = this;
    var taskRev = this.rev;

    // 如果当前任务从未提交过（即被 pause 拦截在排队窗口中），则重新排队提交首句。
    // 注意：必须用「本任务」计数 submittedInTask，而不是全局累计 speakCalls ——
    // 否则同一会话中此前的任务提交过之后，本分支会永远不可达（集成测试暴露的真实缺陷）。
    if (this.submittedInTask === 0 && this.currentIndex === 0) {
      this.isPendingStart = true;
      this.clearPendingTimer();
      this.pendingTimer = setTimeout(function () {
        self.pendingTimer = null;
        self.isPendingStart = false;
        if (self.rev === taskRev && self.state === State.PLAYING) {
          self.speakSentence(taskRev, 0);
        }
      }, 100);
      return;
    }

    // 正常恢复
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
    this.setState(State.IDLE);
  };

  Reader.prototype.clearPendingTimer = function () {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  };

  global.ClipReader = {
    State: State,
    Reader: Reader,
    splitSentences: splitSentences
  };
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
