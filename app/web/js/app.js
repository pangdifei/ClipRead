"use strict";
// ClipRead 主界面（Stage 1 部分 4：阅读与语音层）
// 职责边界：
//   - 页面内存文本是唯一权威阅读状态（剪贴板仅输入源）
//   - 调度全部在 ClipReader（前端）；C++ Host 不参与句子级调度
//   - 新文本到达立即停止旧朗读；空文本不触发替换
//   - 首句必须由用户点击「朗读」触发（无 autoplay 特权参数）
//   - 阅读文本可显示、可选择、可复制，但绝不写回系统剪贴板
(function () {
  var token = window.__CLIPREAD_TOKEN__ || "";
  var appEl = document.getElementById("app");

  var state = {
    connected: false,
    text: "",
    readerState: "idle",       // idle | playing | paused | error
    errorText: "",
    sentenceIndex: 0,
    sentenceCount: 0,
    voices: [],
    voiceURI: "",
    rate: 1.0
  };

  // ---------------------------------------------------------------
  // 阅读调度器（reader.js）：rev/回调闭包隔离、pause/resume 双指标、
  // onerror 显式状态转移均由 Reader 内部保证
  // ---------------------------------------------------------------
  var reader = new ClipReader.Reader({
    onStateChange: function (s, err) {
      state.readerState = s;
      state.errorText = (s === ClipReader.State.ERROR) ? formatError(err) : "";
      updateView();
    },
    onSentence: function (idx, text) {
      state.sentenceIndex = idx;
      state.sentenceCount = reader.sentences.length;
      updateView();
    }
  });
  // 测试/诊断探针（产品逻辑不依赖）
  window.__CLIPREAD_READER__ = reader;
  window.__CLIPREAD_STATE__ = state;

  function formatError(err) {
    if (!err) return "发生未知错误，可点击「朗读」重试";
    var s = String(err);
    if (/synthesis-failed|network|network-error/i.test(s))
      return "网络不可用（" + s + "）。恢复网络后点击「朗读」重试";
    if (/not-allowed/i.test(s))
      return "浏览器拒绝了播放（" + s + "）。请点击页面后重试";
    if (/interrupted|canceled/i.test(s))
      return "朗读被中断（" + s + "）";
    return "朗读失败（" + s + "），可点击「朗读」重试";
  }

  // ---------------------------------------------------------------
  // 视图（一次性构建骨架，之后原地更新；保持文本选择不丢失）
  // ---------------------------------------------------------------
  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function buildSkeleton() {
    appEl.innerHTML =
      '<div class="clipread-box">' +
      '  <h2>ClipRead</h2>' +
      '  <div class="status-row">' +
      '    <span>连接：<strong id="connText" class="dim">未连接</strong></span>' +
      '    <span class="sep">·</span>' +
      '    <span>状态：<strong id="stateText" class="dim">待机</strong></span>' +
      '  </div>' +
      '  <div id="errorBar" class="error-bar" style="display:none"></div>' +
      '  <div class="content-box">' +
      '    <h3>当前阅读文本（页面内存，唯一权威）</h3>' +
      '    <pre id="requestText" class="text-preview">（暂无文本：复制一段文字后会自动载入）</pre>' +
      '    <div id="sentenceInfo" class="meta">共 0 句 · 当前第 0 句</div>' +
      '  </div>' +
      '  <div class="controls">' +
      '    <button id="btnPlay" data-action="play">朗读</button>' +
      '    <button id="btnPause" data-action="pause" class="secondary">暂停</button>' +
      '    <button id="btnStop" data-action="stop" class="secondary">停止</button>' +
      '    <label class="ctl-label">语音 ' +
      '      <select id="selVoice"></select>' +
      '    </label>' +
      '    <label class="ctl-label">语速 ' +
      '      <input id="inpRate" type="range" min="0.5" max="2" step="0.1" value="1">' +
      '      <span id="rateVal">1.0x</span>' +
      '    </label>' +
      '  </div>' +
      '  <div id="metricsText" class="metrics">speak 0 · onstart 0 · onend 0 · onerror 0 · stale 0</div>' +
      '</div>';
  }

  function updateView() {
    if (!appEl) return;
    var connText = document.getElementById("connText");
    if (!connText) return;   // 骨架未建

    connText.textContent = state.connected ? "已连接" : "未连接";
    connText.className = state.connected ? "ok" : "dim";

    var stText = document.getElementById("stateText");
    var label = { idle: "待机", playing: "朗读中", paused: "已暂停", error: "错误" }[state.readerState] || state.readerState;
    stText.textContent = label;
    stText.className = state.readerState === "playing" ? "ok"
      : (state.readerState === "error" ? "bad"
      : (state.readerState === "paused" ? "warn" : "dim"));

    var errBar = document.getElementById("errorBar");
    if (state.errorText) {
      errBar.style.display = "block";
      errBar.textContent = state.errorText;
    } else {
      errBar.style.display = "none";
      errBar.textContent = "";
    }

    var reqText = document.getElementById("requestText");
    if (state.text) {
      if (reqText.textContent !== state.text) reqText.textContent = state.text;
    } else {
      reqText.textContent = "（暂无文本：复制一段文字后会自动载入）";
    }

    document.getElementById("sentenceInfo").textContent =
      "共 " + state.sentenceCount + " 句 · 当前第 " + (state.sentenceCount ? state.sentenceIndex + 1 : 0) + " 句";

    var btnPause = document.getElementById("btnPause");
    btnPause.textContent = state.readerState === "paused" ? "继续" : "暂停";
    btnPause.setAttribute("data-action", state.readerState === "paused" ? "resume" : "pause");
    document.getElementById("btnPlay").disabled = !state.text;

    var m = reader.metrics;
    document.getElementById("metricsText").textContent =
      "speak " + m.speakCalls + " · onstart " + m.onstartEvents +
      " · onend " + m.onendEvents + " · onerror " + m.onerrorEvents +
      " · stale " + m.staleEvents;
  }

  // ---------------------------------------------------------------
  // 语音列表与配置（仅语音偏好 + 语速；无内容数据）
  // ---------------------------------------------------------------
  function pickPreferredVoice(voices) {
    var i;
    for (i = 0; i < voices.length; i++)
      if (/online|natural/i.test(voices[i].name) && !/local/i.test(voices[i].name) &&
          /zh|Chinese/i.test(voices[i].lang || "")) return voices[i];
    for (i = 0; i < voices.length; i++)
      if (/zh|Chinese/i.test(voices[i].lang || "")) return voices[i];
    return voices[0] || null;
  }

  function applyVoice(voice) {
    if (!voice) return;
    reader.setVoice(voice);
    state.voiceURI = voice.voiceURI || voice.name;
    var sel = document.getElementById("selVoice");
    if (sel) sel.value = state.voiceURI;
  }

  function refreshVoices() {
    if (!window.speechSynthesis) return;
    var voices = speechSynthesis.getVoices();
    if (!voices || !voices.length) return;
    state.voices = voices;

    var sel = document.getElementById("selVoice");
    if (!sel) return;
    sel.innerHTML = "";
    for (var i = 0; i < voices.length; i++) {
      var opt = document.createElement("option");
      opt.value = voices[i].voiceURI || voices[i].name;
      opt.textContent = voices[i].name + " (" + (voices[i].lang || "?") + ")";
      sel.appendChild(opt);
    }

    var chosen = null;
    if (state.voiceURI) {
      for (var j = 0; j < voices.length; j++) {
        if ((voices[j].voiceURI || voices[j].name) === state.voiceURI) { chosen = voices[j]; break; }
      }
    }
    applyVoice(chosen || pickPreferredVoice(voices));
  }

  function saveConfig() {
    if (!window.ClipRPC) return;
    ClipRPC.call("config.set", { voiceURI: state.voiceURI, rate: state.rate }).catch(function () {});
  }

  if (window.speechSynthesis) {
    speechSynthesis.getVoices();   // 预热
    speechSynthesis.onvoiceschanged = refreshVoices;
  }

  // ---------------------------------------------------------------
  // 交互（事件委托：骨架重建不影响绑定）
  // ---------------------------------------------------------------
  function onAction(action) {
    if (action === "play") {
      if (!state.text) return;
      reader.play();
    } else if (action === "pause") {
      reader.pause();
    } else if (action === "resume") {
      reader.resume();
    } else if (action === "stop") {
      reader.stop();
    }
  }

  document.addEventListener("click", function (e) {
    var el = e.target;
    while (el && el !== document.body) {
      if (el.getAttribute && el.getAttribute("data-action")) {
        var act = el.getAttribute("data-action");
        if (act === "pause" || act === "play" || act === "stop" || act === "resume") {
          onAction(act);
        }
        return;
      }
      el = el.parentNode;
    }
  });

  document.addEventListener("input", function (e) {
    if (e.target && e.target.id === "inpRate") {
      var r = parseFloat(e.target.value);
      if (r >= 0.5 && r <= 2.0) {
        state.rate = r;
        reader.setRate(r);
        document.getElementById("rateVal").textContent = r.toFixed(1) + "x";
        saveConfig();
      }
    }
  });

  document.addEventListener("change", function (e) {
    if (e.target && e.target.id === "selVoice") {
      var v = null;
      for (var i = 0; i < state.voices.length; i++) {
        if ((state.voices[i].voiceURI || state.voices[i].name) === e.target.value) { v = state.voices[i]; break; }
      }
      if (v) { applyVoice(v); saveConfig(); }
    }
  });

  // ---------------------------------------------------------------
  // 与 Host 的通信（rpc.js）：事件与 RPC 结构分离
  // ---------------------------------------------------------------
  function boot() {
    buildSkeleton();
    updateView();

    if (!window.ClipRPC) {
      document.getElementById("errorBar").style.display = "block";
      document.getElementById("errorBar").textContent = "ClipRPC 加载失败";
      return;
    }

    ClipRPC.onStateChange(function (s) {
      state.connected = (s === ClipRPC.State.CONNECTED);
      updateView();
      if (state.connected) {
        ClipRPC.call("config.get").then(function (cfg) {
          if (cfg && typeof cfg.rate === "number" && cfg.rate >= 0.5 && cfg.rate <= 2.0) {
            state.rate = cfg.rate;
            reader.setRate(cfg.rate);
            var inp = document.getElementById("inpRate");
            if (inp) inp.value = String(cfg.rate);
            document.getElementById("rateVal").textContent = cfg.rate.toFixed(1) + "x";
          }
          if (cfg && cfg.voiceURI) {
            state.voiceURI = cfg.voiceURI;
            refreshVoices();
          }
        }).catch(function () {});
        refreshVoices();
      }
    });

    // 剪贴板输入更新：新文本立即替换（停止旧朗读），空文本不动作
    ClipRPC.on("clipboard.changed", function (data) {
      if (!data || typeof data.text !== "string" || data.text === "") return;
      state.text = data.text;
      reader.setText(data.text);           // 内部 stop()：立即停旧朗读
      state.sentenceCount = reader.sentences.length;
      state.sentenceIndex = 0;
      updateView();
    });

    // 重连 sync：仅信息上报（状态所有权规则）——绝不覆盖页面阅读文本
    ClipRPC.on("__sync__", function () { updateView(); });

    ClipRPC.connect("ws://" + location.host + "/ws?token=" + token);
  }

  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
