"use strict";
// ClipRead 主界面（Stage 1 部分 4：阅读与语音层；Stage 2 需求 1：语音两级筛选）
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
    rate: 1.0,
    // Stage 2 需求 1：语言单选（zh|en）；配置不存 lang，启动时从 voiceURI 推导一次
    lang: "zh",
    langResolved: false,     // 推导只执行一次，之后 lang 归用户所有
    configLoaded: false,     // config.get 已返回（含失败）才允许推导
    voiceHint: "",           // 可见提示（E1/E2/E3 分支），用户主动操作后清除
    voiceHintKind: ""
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
      '    <span class="ctl-label">语言' +
      '      <span class="lang-group">' +
      '        <label><input type="radio" name="voiceLang" value="zh" checked> 中文</label>' +
      '        <label><input type="radio" name="voiceLang" value="en"> English</label>' +
      '      </span>' +
      '    </span>' +
      '    <label class="ctl-label">语音 ' +
      '      <select id="selVoice"></select>' +
      '    </label>' +
      '    <label class="ctl-label">语速 ' +
      '      <input id="inpRate" type="range" min="0.5" max="2" step="0.1" value="1">' +
      '      <span id="rateVal">1.0x</span>' +
      '    </label>' +
      '    <p id="voiceHint" class="voice-hint" style="display:none"></p>' +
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
  // Stage 2 需求 1：语言单选（zh/en）→ 语音按 lang 前缀两级筛选
  // ---------------------------------------------------------------
  function langOf(v) {
    return String(v && v.lang ? v.lang : "").toLowerCase();
  }

  // 筛选（V1/V2）：中文 = zh*，英语 = en*，其余隐藏；不硬编码数量
  function voicesForLang(lang) {
    var out = [];
    for (var i = 0; i < state.voices.length; i++) {
      var l = langOf(state.voices[i]);
      if (lang === "zh" ? l.indexOf("zh") === 0 : l.indexOf("en") === 0)
        out.push(state.voices[i]);
    }
    return out;
  }

  // 默认语音（§4.3）：在当前语言列表内 Online/Natural 优先 → 首个
  function pickPreferredVoice(list) {
    var i;
    for (i = 0; i < list.length; i++)
      if (/online|natural/i.test(list[i].name) && !/local/i.test(list[i].name))
        return list[i];
    return list[0] || null;
  }

  function findVoiceByURI(uri) {
    if (!uri) return null;
    for (var i = 0; i < state.voices.length; i++)
      if ((state.voices[i].voiceURI || state.voices[i].name) === uri) return state.voices[i];
    return null;
  }

  function setLangRadio(lang) {
    var radios = document.querySelectorAll('input[name="voiceLang"]');
    for (var i = 0; i < radios.length; i++)
      radios[i].checked = (radios[i].value === lang);
  }

  // kind: "config" = 启动解析回退提示（跨 refreshVoices 保留，用户主动操作才清除）
  //       "list"   = 当前列表为空提示（语音清单恢复后自动清除）
  function showVoiceHint(text, kind) {
    state.voiceHint = text || "";
    state.voiceHintKind = text ? (kind || "config") : "";
    var el = document.getElementById("voiceHint");
    if (!el) return;
    el.style.display = text ? "block" : "none";
    el.textContent = text || "";
  }

  function applyVoice(voice) {
    if (!voice) return;
    reader.setVoice(voice);
    state.voiceURI = voice.voiceURI || voice.name;
    var sel = document.getElementById("selVoice");
    if (sel) sel.value = state.voiceURI;
  }

  // 启动解析（§4.4）：语言从持久化 voiceURI 推导，仅一次；
  // 需 config 与语音清单都就绪，避免与 onvoiceschanged 竞态
  function resolveLangFromConfig() {
    if (state.langResolved || !state.configLoaded || !state.voices.length) return;
    state.langResolved = true;

    var configured = findVoiceByURI(state.voiceURI);
    if (configured) {
      var l = langOf(configured);
      if (l.indexOf("zh") === 0) state.lang = "zh";
      else if (l.indexOf("en") === 0) state.lang = "en";
      else {
        // E2：Stage 1 旧配置存了 zh/en 之外的语音
        state.lang = "zh";
        showVoiceHint("原语音语言不在支持范围，已切换为中文", "config");
      }
    } else if (state.voiceURI) {
      // E3/V5：voiceURI 已不在当前清单
      state.lang = "zh";
      showVoiceHint("原语音已不可用，已切换为中文默认语音", "config");
    } else {
      state.lang = "zh";   // 首次运行：默认中文
    }
    setLangRadio(state.lang);
  }

  function refreshVoices() {
    if (!window.speechSynthesis) return;
    var voices = speechSynthesis.getVoices();
    if (!voices || !voices.length) return;
    state.voices = voices;

    resolveLangFromConfig();

    var sel = document.getElementById("selVoice");
    if (!sel) return;

    var list = voicesForLang(state.lang);
    sel.innerHTML = "";
    sel.disabled = list.length === 0;
    for (var i = 0; i < list.length; i++) {
      var opt = document.createElement("option");
      opt.value = list[i].voiceURI || list[i].name;
      opt.textContent = list[i].name + " (" + (list[i].lang || "?") + ")";
      sel.appendChild(opt);
    }

    if (list.length === 0) {
      // E1/D3：该语言无语音包——下拉置空禁用 + 可见提示，保留当前语音
      showVoiceHint(state.lang === "zh"
        ? "未检测到中文（zh-*）语音，已保留当前语音"
        : "未检测到 English（en-*）语音，已保留当前语音", "list");
      return;
    }

    // 列表恢复非空：清除 E1 空列表提示（config 回退提示保留，见 §4.4）
    if (state.voiceHintKind === "list") showVoiceHint("");

    // 当前 voiceURI 仍在过滤表内则保持；否则取该语言默认语音（V3/V6）
    var chosen = findVoiceByURI(state.voiceURI);
    if (!chosen || langOf(chosen).indexOf(state.lang) !== 0)
      chosen = pickPreferredVoice(list);
    applyVoice(chosen);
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
    var t = e.target;
    if (!t) return;

    // 语言单选（§4.2）：重建列表 + 自动选该语言默认语音 + 立即持久化（D2）
    if (t.name === "voiceLang") {
      if (!t.checked) return;
      state.lang = (t.value === "en") ? "en" : "zh";
      showVoiceHint("");          // 用户主动操作：清除 E2/E3 回退提示
      refreshVoices();
      saveConfig();
      return;
    }

    if (t.id === "selVoice") {
      var v = findVoiceByURI(t.value);
      if (v) { applyVoice(v); showVoiceHint(""); saveConfig(); }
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
          if (cfg && cfg.voiceURI) state.voiceURI = cfg.voiceURI;
        }).catch(function () {}).then(function () {
          // 无论成败都标记配置已加载，解锁语言推导（E7：失败则按默认中文）
          state.configLoaded = true;
          refreshVoices();
        });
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
