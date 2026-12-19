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
    // C 批：Reader 故障运行态（独立于 taskToken / AutoLock；仅停止失败时进入）
    readerFault: null,         // null | { where, message, taskId, phase, readerStateAtFault, recoveryAttempts, at }
    lastReaderStopError: null, // 仅诊断：最近一次 Reader 停止异常快照
    readerFaultDiscardCount: 0,// 仅诊断：故障期间被丢弃的自动广播数
    errorKey: "",            // 错误文案 key（渲染经 t()，语言切换后自动跟随）
    errorArg: "",
    sentenceIndex: 0,
    sentenceCount: 0,
    voices: [],
    voiceURI: "",
    rate: 1.0,
    // Stage 2 需求 1：语言单选（zh|en）；配置不存 lang，启动时从 voiceURI 推导一次
    lang: "zh",
    langResolved: false,     // 推导只执行一次，之后 lang 归用户所有
    configLoaded: false,     // config.get 已返回（含失败）才允许推导
    voiceHintKind: "",       // 提示生命周期（"config" 跨清单保留 / "list" 清单恢复即清除）
    // ---- Stage 2 需求 2.2：及时语音（自动朗读）----
    timelyVoice: false,      // 唯一持久化状态，默认关（config.get 严格恢复，仅字面 true 才开）
    textRevision: 0,         // 文本版本计数：每次有效新文本到达递增（不比较字符串）
    pendingRead: null,       // {revision} | null：待补读标记，绑定创建时的 textRevision
    activation: (typeof navigator !== "undefined" && navigator.userActivation &&
                 navigator.userActivation.hasBeenActive) ? "AWAKE" : "DORMANT",
    autoTask: false,         // 当前朗读任务是否由自动路径发起（not-allowed 分流用）
    pendingStart: null,      // R5 挂起的起播请求："auto" | "manual" | null（语音清单未就绪）
    // 界面语言（"zh" | "en"，默认中文；config.get 严格恢复，经 config.set 持久化）
    uiLang: "zh",
    uiLangBuilt: "zh",       // 当前骨架所用语言（切换语言时按需重建）
    voiceHintKey: "",        // 可见提示（按 key 存储，渲染时经 t() 取当前语言）
    voiceHintArg: "",
    // ---- Stage 2.3 §4.2/§5：显式导入协议（页面侧）----
    pageId: newPageId(),     // 每次页面加载随机生成；随 sync 首次绑定该 WS 连接（F6）
    lastEventSeq: 0,         // 已见最大事件序号（lease.changed 与 clipboard.changed
                             // 共用 Host 单调计数）——sync 对账确认位（§4.2 裁定 3）
    // ---- 输入规模（2026-12 需求：字符计数 / 朗读时长预估 / 超限提示）----
    overLimitChars: 0,       // 最近被拒内容的字符数（0 = 无超限；状态栏超限态权威）
    // 2026-12 UI 整理：单次输入上限（config.json maxInputChars，1,000–50,000）。
    // 运行时权威值由 config.get 覆盖；兜底默认必须与 host kDefaultInputChars 一致。
    maxInputChars: 20000,
    // Stage 2 autoImport：剪贴板自动导入开关（config.json autoImport，默认开）。
    // 严格恢复：仅字面 false 关闭；缺字段/类型不符/config.get 失败 → true（D2 零迁移）
    autoImport: true,
    // Stage 2+（D6）：stripMarkdown 开关，bool 默认 false；基础字符净化固定开启、
    // 不进配置（D15）。config 严格恢复与设置界面属第三批。
    // 严格恢复：仅字面 true 开启；缺字段/类型不符/config.get 失败 → false（D6 默认关）
    stripMarkdown: false,
    // Stage 2.x 增强：stripUrls 开关，bool 默认 false；过滤文本与朗读中的网址（默认关）。
    stripUrls: false,
    // Stage 2.x 增强：autoLock 开关（读完当前段再接收），bool 默认 false；
    // 朗读期间忽略新剪裁内容，不排队、不覆盖，当前段结束或主动停止后解锁。
    autoLock: false,
    // Stage 2.x autoAppend（朗读/暂停期间自动追加待读队列），bool 默认 false；
    // 严格恢复——仅字面 true 开启；与 autoLock 互斥（D1.5 §1/§6.1）。
    autoAppend: false,
    // Stage 2.x clearAfterRead（全部自然读完后清空文本与队列），bool 默认 false；
    // 严格恢复——仅字面 true 开启（D1.5 §6.1）。
    clearAfterRead: false,
    // ---- Stage 2.x AutoAppend 应用层状态（D1.5 §2.1；队列仅内存）----
    appendQueue: [],       // [{ id, text, source }]：朗读/暂停期间自动广播的待读队列
    nextAppendId: 0,       // 队列项唯一序号（单调递增，消费时校验身份）
    userEditSeq: 0,        // 仅用户主动编辑递增（commitText 唯一入口）
    readingSession: null,  // null=无会话；非 null={ sessionUserEditSeq }
    // ---- Phase 3：追加续读的串行转移与代次（D1.5 §2.1/§3.3）----
    appendTransition: null,        // null | { id, epoch, active }：唯一续读所有权
    nextAppendTransitionId: 0,     // transition id 单调递增
    sessionEpoch: 0,               // 仅会话结束递增（失效进行中的异步续读）
    leaseStaleUnresolved: null,    // 诊断：无法证明归属、未释放的迟到 acquire 证据
    appendRenderError: null,       // 诊断：B 已提交但 updateView 抛错（不得回退文本）
    // C 批 AutoLock 诊断（仅内部/测试；不持久化、不进 RPC、不参与业务判断）
    autoLockDiscardCount: 0,
    autoLockLastDiscard: null, // null | { reason, phase, taskId }（丢弃瞬间快照）
    // ---- Stage 2.3 §6：TTS Owner Lease（Host 权威，页面仅缓存）----
    // ---- Stage 2.3 §9.1 通道 A：连接三态（rpc.js 是状态所有者）----
    connState: "disconnected",  // ClipRPC.State 原值：disconnected/connecting/connected
    leaseEpoch: 0,           // 已见最大 epoch（fencing：捕获三元组中 epoch 前进即过期）
    leaseHeld: false,        // 自己当前是否持有（acquire 响应置位；事件/断连/错误清除）
    leasePending: false,     // 历史标志：仅随清理置 false（2A 修正后无读取方；
                             // 恢复意图由 pendingRead 单独承载，见 startRead 拒绝分支）
    readIntent: 0,           // 起播意图代次：新的 startRead 递增（作废旧 acquire 响应）
    readStopGen: 0,          // 停止代次：Stop/断连/被抢递增（在途 acquire 归还 Lease）
    // ---- 第二批 A：应用层任务身份（R1.2 §2/§3，设计审查通过的实施规格）----
    currentTaskToken: null,  // 当前任务 token（null=无任务）；isAutoLocked 由它派生
    nextTaskId: 0,           // 任务编号单调递增（token.id）
    leaseOwnerToken: null,   // 页面侧 Lease 任务归属记录（Host 无任务级 Lease，勿混淆）
    leaseRequestToken: null  // 在途 Lease 申请的任务归属记录
  };

  // Stage 2.x：主窗口五开关的用户操作标记（仅运行时，不进配置）——用户在
  // config.get 返回前已切换的字段，异步恢复时不得用旧值覆盖（防竞态回滚）。
  var textOptionTouched = {
    autoImport: false,
    stripMarkdown: false,
    stripUrls: false,
    autoLock: false,
    autoAppend: false,
    clearAfterRead: false
  };

  // UI-2C：主窗口五开关提交状态机（设计 UI-2A v3 §4.1/§4.2）
  //   - globalSeq 全局单调递增；每个字段自己的 latestSeq 表示「当前乐观值归属哪个操作」；
  //   - pending[f] 为在途序号集合；confirmed[f] 为最近一次 Host 确认值（null = 未知）；
  //   - 一次操作 op = { gseq, primaryField, affectedFields }，只发主字段一条 config.set；
  //   - 全部记账只在运行时内存，不进配置、不上 wire（响应按闭包 gseq 关联）。
  var OPTION_FIELDS = ["autoImport", "stripMarkdown", "stripUrls", "autoLock", "autoAppend"];
  var optionGlobalSeq = 0;
  var optionLatest = {};
  var optionPending = {};
  var optionConfirmed = {};
  var optionCalibrating = false;   // config.get 校准同一时刻只允许一条在途
  var optClickSnapshot = null;     // 真实点击先改 state，change 时按点击前快照算 affectedFields
  var optClickSnapshotField = "";  // 快照所属字段：change 只消费同字段快照，防跨字段残留
  (function initOptionLedger() {
    for (var oi = 0; oi < OPTION_FIELDS.length; oi++) {
      var of = OPTION_FIELDS[oi];
      optionLatest[of] = 0;
      optionPending[of] = {};
      optionConfirmed[of] = null;
    }
  })();

  function optionSnapshot() {
    var s = {};
    for (var i = 0; i < OPTION_FIELDS.length; i++)
      s[OPTION_FIELDS[i]] = state[OPTION_FIELDS[i]] === true;
    return s;
  }
  function optionPendingAdd(f, seq) { optionPending[f][String(seq)] = true; }
  function optionPendingRemove(f, seq) { delete optionPending[f][String(seq)]; }
  function optionPendingCount(f) {
    var n = 0, m = optionPending[f], k;
    for (k in m) if (Object.prototype.hasOwnProperty.call(m, k)) n++;
    return n;
  }
  // 响应值只接受布尔；缺失/类型不符 → null（不采纳，保持原 confirmed）
  function optionFromResponse(f, cfg) {
    return (cfg && typeof cfg[f] === "boolean") ? cfg[f] : null;
  }

  // ---------------------------------------------------------------
  // 界面文案（中英双语；zh 文案与 Stage 1 逐字一致——测试断言依赖）
  // ---------------------------------------------------------------
  var STRINGS = {
    zh: {
      conn: "连接：", connOn: "已连接", connConnecting: "连接中…", connOff: "已断开（重试中）", stat: "状态：",
      idle: "待机", playing: "朗读中", paused: "已暂停", error: "错误",
      h3: "当前阅读文本（页面内存，唯一权威）",
      empty: "（暂无文本：复制一段文字后会自动载入）",
      sentProgress: "第 {0} / {1} 句",
      play: "朗读", pause: "暂停", resume: "继续", stop: "停止", clear: "清除",
      lang: "语言", langZh: "中文", langEn: "English", voice: "语音", rate: "语速",
      timely: "及时语音",
      timelyHint: "点击页面任意处启用自动朗读。尚未朗读的最新文本将在点击后开始播放。",
      errUnknown: "发生未知错误，可点击「朗读」重试",
      errNetwork: "网络不可用（{err}）。恢复网络后点击「朗读」重试",
      errNotAllowed: "浏览器拒绝了播放（{err}）。请点击页面后重试",
      errInterrupted: "朗读被中断（{err}）",
      errGeneric: "朗读失败（{err}），可点击「朗读」重试",
      hintLangUnsupported: "原语音语言不在支持范围，已切换为中文",
      hintVoiceMissing: "原语音已不可用，已切换为中文默认语音",
      hintNoZhVoices: "未检测到中文（zh-*）语音，已保留当前语音",
      hintNoEnVoices: "未检测到 English（en-*）语音，已保留当前语音",
      hintVoicesPending: "语音清单尚未就绪，就绪后将自动开始朗读",
      // Stage 2.3 §9.3 导入通道（通道 B）文案——显示时由 import.js 内部
      // zh 规范串经 feedbackKey() 映射到这些 key（与既有 STRINGS 同表管理）
      importBtn: "导入剪贴板",
      impPending: "导入中…",
      impOk: "已导入 {n} 字",
      impSame: "已导入 {n} 字（内容未变）",
      impEmpty: "剪贴板为空，未导入",
      impNonText: "剪贴板不是纯文本，未导入",
      impBusy: "剪贴板被占用，请重试",
      impTruncated: "文本过长，已截断导入（{n} 字）",
      impNoConn: "导入失败：未连接 Host",
      // 2026-12 需求：输入规模状态栏（字符计数 / 朗读时长预估 / 超限提示）
      impTooLong: "文本过长，未导入",
      impReaderFault: "朗读器未就绪，未导入",
      countFmt: "{0} / {1} 字符",
      eta: "约 {0} 分钟",
      etaHint: "预计朗读时间仅供参考，实际取决于语音和语速。",
      overDiff: "超出 {0} 字符",
      overMsg: "文本过长，本次内容未导入，原有文本仍然保留。",
      overEditMsg: "文本超过当前上限，已保留文本但暂时无法朗读。",
      // 2026-12 UI 整理：设置对话框（字符上限 + 上限时长联动）
      settings: "设置",
      settingsTitle: "设置",
      maxCharsLabel: "单次文本最大字符数",
      maxCharsRange: "允许范围：1,000–50,000",
      maxCharsHint: "超过限制时提示，不截断文本。设置保存后下次启动仍然生效。",
      presetLabel: "快捷值",
      limitEtaLabel: "达到字符上限时的预计朗读时间",
      limitEtaNote: "根据当前语言和语速估算。实际时间会受文本内容、标点和停顿影响。",
      textAutoTitle: "文本自动处理",
      autoImportLabel: "自动导入剪裁版",
      autoImportNote: "关闭后，复制内容不会自动导入；可通过导入按钮、Ctrl+Shift+V 或直接粘贴到文本框导入。",
      stripMarkdownLabel: "过滤 Markdown 符号",
      stripMarkdownNote: "移除 Markdown 标记（标题、强调、链接语法等），保留文字。",
      stripUrlsLabel: "过滤 URL",
      stripUrlsNote: "删除 http(s):// 与 www. 开头的网址，保留周围正文与标点。",
      autoLockLabel: "读完当前段再接收",
      autoLockNote: "朗读或暂停期间，新复制的剪贴板内容不会替换当前文本；手动导入、粘贴、拖放不受影响。",
      autoAppendLabel: "朗读时自动追加",
      autoAppendNote: "朗读或暂停期间，新复制的剪贴板内容会排队，当前段读完后自动接着读；与「读完当前段再接收」互斥。",
      clearAfterReadLabel: "读完后清空文本",
      clearAfterReadNote: "当前文本与待读队列全部自然读完后，自动清空文本与队列；停止或手动编辑不会触发清空。",
      appendOverLimit: "追加内容超出上限，本次内容未加入待读队列。",
      appendResumeOverLimit: "待读内容超出上限，已跳过该段并停止自动续读。",
      appendResumeFail: "自动续读启动失败，已停止本次追加阅读。",
      basicCleanNote: "基础字符净化始终开启（BOM、零宽字符、控制字符）。",
      save: "保存",
      cancel: "取消",
      invalidNumber: "请输入 1,000–50,000 之间的整数",
      settingsSaveFailed: "保存失败，请重试。",
      saveFailed: "保存失败，请检查设置。",
      saveUnknown: "无法确认保存状态，请检查连接。",
      // Stage 2.3 §9.3 朗读通道（通道 C）文案——Lease 与语音服务错误
      errLeaseLost: "朗读权已移交另一页面",
      errLeaseBusy: "另一页面正在朗读",
      errRetry: "语音服务暂态失败，重试中…",
      errSpeechDown: "语音服务不可用，请检查网络或重试",
      rpcFail: "ClipRPC 加载失败",
      switchTo: "EN"
    },
    en: {
      conn: "Connection: ", connOn: "Connected", connConnecting: "Connecting…", connOff: "Disconnected (retrying)", stat: "Status: ",
      idle: "Idle", playing: "Reading", paused: "Paused", error: "Error",
      h3: "Current text (page memory — single source of truth)",
      empty: "(No text yet — copy something and it will load automatically)",
      sentProgress: "{0} / {1}",
      play: "Read", pause: "Pause", resume: "Resume", stop: "Stop", clear: "Clear",
      lang: "Language", langZh: "Chinese", langEn: "English", voice: "Voice", rate: "Speed",
      timely: "Timely Voice",
      timelyHint: "Click anywhere on the page to enable auto-read. The latest text not yet read will start playing after you click.",
      errUnknown: "Unknown error — click Read to retry",
      errNetwork: "Network unavailable ({err}). Click Read after the network recovers",
      errNotAllowed: "Browser blocked playback ({err}). Click the page and retry",
      errInterrupted: "Reading interrupted ({err})",
      errGeneric: "Reading failed ({err}) — click Read to retry",
      hintLangUnsupported: "Previous voice language unsupported — switched to Chinese",
      hintVoiceMissing: "Previous voice unavailable — switched to the Chinese default",
      hintNoZhVoices: "No Chinese (zh-*) voices detected — current voice kept",
      hintNoEnVoices: "No English (en-*) voices detected — current voice kept",
      hintVoicesPending: "Voice list not ready — reading starts automatically once ready",
      importBtn: "Import clipboard",
      impPending: "Importing…",
      impOk: "Imported {n} chars",
      impSame: "Imported {n} chars (content unchanged)",
      impEmpty: "Clipboard is empty — nothing imported",
      impNonText: "Clipboard is not plain text — nothing imported",
      impBusy: "Clipboard busy — try again",
      impTruncated: "Text too long — imported truncated ({n} chars)",
      impNoConn: "Import failed: not connected to Host",
      impReaderFault: "Reader unavailable. Text was not imported.",
      // 2026-12 input-scale status bar (char count / ETA / over-limit)
      impTooLong: "Text too long — not imported",
      countFmt: "{0} / {1} chars",
      eta: "about {0} min",
      etaHint: "Estimated reading time is for reference only; actual time depends on voice and speed.",
      overDiff: "{0} characters over the limit",
      overMsg: "Text too long — not imported. Your existing text is kept.",
      overEditMsg: "Text exceeds the current limit — kept, but reading is disabled.",
      // 2026-12 UI refresh: settings dialog (char limit + at-limit ETA)
      settings: "Settings",
      settingsTitle: "Settings",
      maxCharsLabel: "Max characters per input",
      maxCharsRange: "Allowed range: 1,000–50,000",
      maxCharsHint: "Oversized input is rejected, never truncated. The setting persists across restarts.",
      presetLabel: "Presets",
      limitEtaLabel: "Estimated reading time at the character limit",
      limitEtaNote: "Estimated from the current language and speed. Actual time varies with content, punctuation and pauses.",
      textAutoTitle: "Text auto-processing",
      autoImportLabel: "Auto-import clipboard",
      autoImportNote: "When off, copied text won't be imported automatically. Use the Import button, Ctrl+Shift+V, or paste directly into the editor.",
      stripMarkdownLabel: "Filter Markdown symbols",
      stripMarkdownNote: "Remove Markdown markers (headings, emphasis, link syntax) while keeping the text.",
      stripUrlsLabel: "Filter URLs",
      stripUrlsNote: "Remove http(s):// and www. URLs while keeping surrounding text and punctuation.",
      autoLockLabel: "Finish current passage first",
      autoLockNote: "While reading or paused, newly copied clipboard text won't replace the current text. Manual import, paste, and drop still work.",
      autoAppendLabel: "Append while reading",
      autoAppendNote: "While reading or paused, newly copied clipboard text is queued and read after the current passage; mutually exclusive with \"Finish current passage first\".",
      clearAfterReadLabel: "Clear text after reading",
      clearAfterReadNote: "Clear the text and queue once everything has finished reading naturally. Stop or manual edits won't trigger clearing.",
      appendOverLimit: "Appended text exceeds the limit and was not added to the reading queue.",
      appendResumeOverLimit: "Queued text exceeds the limit — skipped it and stopped auto-continue.",
      appendResumeFail: "Auto-continue failed to start; this append session has stopped.",
      basicCleanNote: "Basic character cleanup is always on (BOM, zero-width characters, control characters).",
      save: "Save",
      cancel: "Cancel",
      invalidNumber: "Enter an integer between 1,000 and 50,000",
      settingsSaveFailed: "Failed to save settings. Please retry.",
      saveFailed: "Save failed. Please check your settings.",
      saveUnknown: "Could not confirm save status. Please check the connection.",
      // Stage 2.3 §9.3 reading channel (C) — Lease & speech-service errors
      errLeaseLost: "Reading rights passed to another page",
      errLeaseBusy: "Another page is reading",
      errRetry: "Transient speech failure, retrying…",
      errSpeechDown: "Speech service unavailable — check network or retry",
      rpcFail: "ClipRPC failed to load",
      switchTo: "中文"
    }
  };

  function t(key, arg) {
    var d = STRINGS[state.uiLang] || STRINGS.zh;
    var s = (d[key] !== undefined) ? d[key]
          : (STRINGS.zh[key] !== undefined ? STRINGS.zh[key] : key);
    if (arg !== undefined && arg !== null && arg !== "")
      s = s.replace("{err}", String(arg));
    return s;
  }

  // 界面语言：配置层规范值 "zh-CN"/"en"；页面内部仍用 "zh"/"en"（STRINGS 键）。
  // 兼容旧配置 "zh"；未知/缺失一律中文。
  function configToUiLang(v) { return v === "en" ? "en" : "zh"; }
  function uiLangToConfig(v) { return v === "en" ? "en" : "zh-CN"; }

  // ---------------------------------------------------------------
  // 输入规模（2026-12 需求）：字符计数 / 朗读时长预估 / 超限判定
  // ---------------------------------------------------------------
  // 单次输入上限的兜底默认值——必须与 host utf8.hpp 的 kDefaultInputChars 一致。
  // 运行时权威 = state.maxInputChars（config.get 返回后覆盖，见 limitChars()）。
  var MAX_INPUT_CHARS = 20000;

  // 当前生效上限：config 值非法（旧页面/异常数据）→ 回退兜底默认
  function limitChars() {
    var n = state.maxInputChars;
    return (typeof n === "number" && n >= 1000 && n <= 50000 &&
            Math.floor(n) === n) ? n : MAX_INPUT_CHARS;
  }

  // 文本自身超限（上限被调小 / 编辑绕过路径）→ 保留文本但禁止朗读
  function textOverLimit() { return charCount(state.text) > limitChars(); }

  // 状态栏超限态（被拒导入 overLimitChars 权威；或文本自身超限）
  function overState() { return state.overLimitChars > 0 || textOverLimit(); }

  // 字符数 = Unicode 码点（与 Host utf8Length 口径一致：中文 1 字 = 1，
  // emoji 等增补平面字符也按 1 计）
  function charCount(s) { return s ? Array.from(s).length : 0; }

  // 千分位显示（1,286 / 20,000）
  function grp(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }

  // 朗读时长预估（分钟）：汉字 ÷275（250–300 字/分中值）、英文词 ÷165
  //（150–180 词/分中值）；混合文本分别统计后求和。数字、标点、停顿的
  // 额外误差按需求 4 明确不建模，只显示"约 N 分钟"。
  function estimateMinutes(s) {
    var han = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
    var words = (s.match(/[A-Za-z]+(?:['\u2019][A-Za-z]+)*/g) || []).length;
    return han / 275 + words / 165;
  }

  // 设置对话框「达到字符上限时的预计朗读时间」（2026-12 评审新增）：
  // 与 estimateMinutes 同源模型，输入换成"整段上限文本"的语言化折算，
  // 并按当前语速 state.rate 缩放（主界面 ETA 是名义速度，语义不变）。
  //   中文：全部按汉字 limit÷275；英文：按每词约 5.5 字符折词 limit÷5.5÷165
  function estimateLimitMinutes(limit) {
    var base = (state.lang === "en") ? (limit / 5.5) / 165 : limit / 275;
    return base / (state.rate > 0 ? state.rate : 1.0);
  }

  // ---------------------------------------------------------------
  // 阅读调度器（reader.js）：rev/回调闭包隔离、pause/resume 双指标、
  // onerror 显式状态转移均由 Reader 内部保证
  // ---------------------------------------------------------------
  var reader = new ClipReader.Reader({
    // Stage 2.3 §6.2/§8.1：三元组中的 leaseEpoch 取页面缓存的当前 epoch；
    // 同句瞬态重试仅产品页开启（tests/test-reader.js 不带选项 → Stage 1 语义）
    getLeaseEpoch: function () { return state.leaseEpoch; },
    retryOnTransientError: true,
    onRetry: function () {
      // §9.2.7 首次 synthesis-failed → 通道 C"重试中"（终次失败由 errorKeyOf 细分）
      state.errorKey = "errRetry";
      state.errorArg = "";
      updateView();
    },
    onStateChange: function (s, err, meta) {
      // ---- 第二批 A §3.2：先归属校验，再业务副作用 ----
      // 带 ownerToken 的回调必须通过四重校验（同一性 / active / rev 同步 /
      // status 一致）才算当前任务回调；不匹配 = 旧任务迟到回调 → 丢弃
      //（不更新 UI、不推进 phase、不终止、不释放 Lease）。
      var tok = (meta && meta.ownerToken) || null;
      if (tok) {
        if (tok !== state.currentTaskToken || tok.active !== true ||
            meta.rev !== reader.getExecutionRev() || meta.status !== s) {
          return;
        }
        if (s === ClipReader.State.PLAYING) tok.phase = "playing";
        else if (s === ClipReader.State.PAUSED) tok.phase = "paused";
        state.readerState = s;
        var ea = (s === ClipReader.State.ERROR) ? errorKeyOf(err) : ["", ""];
        state.errorKey = ea[0];
        state.errorArg = ea[1];
        // §3/§4.3：onerror:not-allowed 是激活态的事件最终权威（可覆盖探针）
        if (s === ClipReader.State.ERROR && err && /not-allowed/i.test(String(err))) {
          // §3.3：不再递归 reader.stop()（消除二次终止）；原 token 终止，
          // 恢复意图另行记录——not-allowed 不保留原 token（恢复时新建）
          state.activation = "DORMANT";
          var wasAuto = tok.kind === "auto";   // 原 state.autoTask 语义（改由 token 派生）
          finishReadTask(tok, "not-allowed");  // 归属释放 + 按原因停 Reader
          if (wasAuto) {
            // 自动路径：记 pendingRead(当前 revision)、不报错不弹窗；
            // 唤醒后的补读是唯一调度链（F2：等待期不占 Lease）
            state.pendingRead = { revision: state.textRevision };
            state.leasePending = false;
          }
          updateView();
          return;
        }
        if (s === ClipReader.State.IDLE || s === ClipReader.State.ERROR) {
          // 任务终止 → 唯一入口（§3.1）；释放只在此按 leaseOwnerToken 归属判断，
          // releaseIfHeld 不再是 IDLE/ERROR 回调的无条件副作用（§3.2 特别约束）
          var endReason = finishReasonOf(meta);
          var endEpoch = state.sessionEpoch;
          finishReadTask(tok, endReason);
          // D1.5 §3：只有通过归属校验的 natural-end 才能消费队列/最终清空
          if (endReason === "natural-end") onNaturalEnd(endEpoch);
        }
        updateView();
        return;
      }
      // ownerToken=null（stop/setText 清理回调）：仅被动 UI 同步——
      // 不得终止当前任务、不清 token、不释放其 Lease
      state.readerState = s;
      var ea0 = (s === ClipReader.State.ERROR) ? errorKeyOf(err) : ["", ""];
      state.errorKey = ea0[0];
      state.errorArg = ea0[1];
      updateView();
    },
    onSentence: function (idx, text) {
      state.sentenceIndex = idx;
      state.sentenceCount = reader.sentences.length;
      updateView();
    },
    // §3：utterance onstart → AWAKE（事件最终权威；与 not-allowed→DORMANT 对偶）
    onSpeakStart: function () {
      var changed = false;
      if (state.errorKey === "errRetry") {   // 重试成功开口 → 清除"重试中"提示
        state.errorKey = "";
        state.errorArg = "";
        changed = true;
      }
      if (state.activation !== "AWAKE") {
        state.activation = "AWAKE";
        changed = true;
      }
      if (changed) updateView();
    }
  });
  // 测试/诊断探针（产品逻辑不依赖）
  window.__CLIPREAD_READER__ = reader;
  window.__CLIPREAD_STATE__ = state;
  // 第二批 A：应用层任务状态机探针（tests/test-app-task.js；不参与产品逻辑）
  window.__CLIPREAD_TASK__ = {
    createTaskToken: createTaskToken,
    isAutoLocked: isAutoLocked,
    finishReadTask: finishReadTask,
    startRead: startRead
  };

  // Stage 2.3 §4.2/§10.3：导入状态机（与 tests/r2 门禁页共用同一份 import.js：
  // requestId 关联、importOrder 最新触发权威、记账/反馈行分离、内容比较）
  var imp = window.ClipImport ? ClipImport.create() : null;

  // pageId：crypto.randomUUID 优先，回退到时间戳+随机（加载内单调唯一即可）
  function newPageId() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (e) { /* 回退 */ }
    return "p-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }

  // 返回 [文案 key, 原始错误]——按 key 存储，渲染经 t() 取当前界面语言
  function errorKeyOf(err) {
    if (!err) return ["errUnknown", ""];
    var s = String(err);
    // §9.2.7 首次/终次的区分由重试状态承担（首次 → errRetry"重试中"，由
    // onRetry 设置；终次失败 → 本映射）。synthesis-failed 终次文案保持 Stage 1
    // errNetwork（§15 冻结：part4 S7 断言 UI 含"网络不可用/Network unavailable"
    // 不因本设计失效）；errSpeechDown 键已就位，供第 6 步三通道 UI 验收时裁定。
    if (/synthesis-failed|network|network-error/i.test(s)) return ["errNetwork", s];
    if (/not-allowed/i.test(s)) return ["errNotAllowed", s];
    if (/interrupted|canceled/i.test(s)) return ["errInterrupted", s];
    return ["errGeneric", s];
  }

  // ---------------------------------------------------------------
  // 视图（一次性构建骨架，之后原地更新；保持文本选择不丢失）
  // ---------------------------------------------------------------
  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function buildSkeleton() {
    state.uiLangBuilt = state.uiLang;
    appEl.innerHTML =
      '<div class="clipread-box">' +
      '  <h2>ClipRead <button id="btnUiLang" class="lang-toggle" data-action="uilang"' +
      '    title="Switch language / 切换语言">' + t("switchTo") + '</button>' +
      '    <button id="btnSettings" class="lang-toggle" data-action="settings"' +
      '    title="' + t("settingsTitle") + '">' + t("settings") + '</button></h2>' +
      '  <div class="status-row">' +
      '    <span>' + t("conn") + '<strong id="connText" class="dim">' + t("connOff") + '</strong></span>' +
      '    <span class="sep">·</span>' +
      '    <span>' + t("stat") + '<strong id="stateText" class="dim">' + t("idle") + '</strong></span>' +
      '  </div>' +
      '  <div id="errorBar" class="error-bar"></div>' +
      '  <div class="content-box">' +
      // Stage 2.3 §5.1：顶部右侧 [导入剪贴板] + 导入反馈行（通道 B）
      '    <div class="text-toolbar">' +
      '      <h3>' + t("h3") + '</h3>' +
      '      <span class="import-block">' +
      '        <button id="btnImport" data-action="import">' + t("importBtn") + '</button>' +
      '        <span id="importFeedback" class="import-feedback"></span>' +
      '      </span>' +
      '    </div>' +
      // §5.1：<pre> → <textarea>（可编辑、可滚动；textarea 是 state.text 的视图+编辑入口）
      '    <textarea id="requestText" class="text-input" spellcheck="false"' +
      '      placeholder="' + esc(t("empty")) + '"></textarea>' +
      // 2026-12 需求 + UI 整理：单行状态栏（data-state 驱动显隐）——
      // empty=只计数 / normal=计数+时长 / reading=计数+句数+进度条 / over=警告
      '    <div id="inputStatus" class="input-status" data-state="empty">' +
      '      <div class="sb-row">' +
      '        <span id="inputCount" class="input-count"></span>' +
      '        <span class="sb-right">' +
      '          <span id="inputEta" class="input-eta"></span>' +
      '          <span id="sentenceInfo" class="sb-sent"></span>' +
      '        </span>' +
      '      </div>' +
      '      <div class="sb-track"><div id="sbFill" class="sb-fill"></div></div>' +
      '      <div id="inputOver" class="input-over"></div>' +
      '      <div id="inputHint" class="input-hint"></div>' +
      '    </div>' +
      // Stage 2.x：主窗口「文本自动处理」五开关平铺（自动导入 / Markdown / URL / autoLock / autoAppend）
      '    <div id="textAuto" class="text-auto">' +
      '      <div class="text-auto-title">' + t("textAutoTitle") + '</div>' +
      '      <div class="text-auto-options">' +
      '        <label class="text-auto-switch" for="inpAutoImport" title="' + esc(t("autoImportNote")) + '">' +
      '          <input id="inpAutoImport" class="settings-switch" type="checkbox" data-textopt="autoImport">' +
      '          <span>' + t("autoImportLabel") + '</span>' +
      '        </label>' +
      '        <label class="text-auto-switch" for="chkStripMarkdown" title="' + esc(t("stripMarkdownNote")) + '">' +
      '          <input id="chkStripMarkdown" class="settings-switch" type="checkbox" data-textopt="stripMarkdown">' +
      '          <span>' + t("stripMarkdownLabel") + '</span>' +
      '        </label>' +
      '        <label class="text-auto-switch" for="chkStripUrls" title="' + esc(t("stripUrlsNote")) + '">' +
      '          <input id="chkStripUrls" class="settings-switch" type="checkbox" data-textopt="stripUrls">' +
      '          <span>' + t("stripUrlsLabel") + '</span>' +
      '        </label>' +
      '        <label class="text-auto-switch" for="chkAutoLock" title="' + esc(t("autoLockNote")) + '">' +
      '          <input id="chkAutoLock" class="settings-switch" type="checkbox" data-textopt="autoLock">' +
      '          <span>' + t("autoLockLabel") + '</span>' +
      '        </label>' +
      '        <label class="text-auto-switch" for="chkAutoAppend" title="' + esc(t("autoAppendNote")) + '">' +
      '          <input id="chkAutoAppend" class="settings-switch" type="checkbox" data-textopt="autoAppend">' +
      '          <span>' + t("autoAppendLabel") + '</span>' +
      '        </label>' +
      '      </div>' +
      '      <p class="settings-note">' + t("basicCleanNote") + '</p>' +
      '    </div>' +
      '  </div>' +
      '  <div class="controls">' +
      '    <button id="btnPlay" data-action="play">' + t("play") + '</button>' +
      '    <button id="btnPause" data-action="pause" class="secondary">' + t("pause") + '</button>' +
      '    <button id="btnStop" data-action="stop" class="secondary">' + t("stop") + '</button>' +
      '    <button id="btnClear" data-action="clear" class="secondary">' + t("clear") + '</button>' +
      '    <span class="ctl-label">' + t("lang") +
      '      <span class="lang-group">' +
      '        <label><input type="radio" name="voiceLang" value="zh" checked> ' + t("langZh") + '</label>' +
      '        <label><input type="radio" name="voiceLang" value="en"> ' + t("langEn") + '</label>' +
      '      </span>' +
      '    </span>' +
      '    <label class="ctl-label">' + t("voice") + ' ' +
      '      <select id="selVoice"></select>' +
      '    </label>' +
      '    <label class="ctl-label">' + t("rate") + ' ' +
      '      <input id="inpRate" type="range" min="0.5" max="2" step="0.1" value="1">' +
      '      <span id="rateVal">1.0x</span>' +
      '    </label>' +
      // Stage 2 需求 2.2：及时语音开关（默认关）+ D3 待唤醒提示（独立元素，不复用 voiceHint）
      '    <div class="timely-block">' +
      '      <label class="timely-row" data-timely="1">' +
      '        <input id="chkTimely" type="checkbox" data-timely="1"> ' + t("timely") +
      '      </label>' +
      '      <p id="timelyHint" class="timely-hint">' + t("timelyHint") + '</p>' +
      '    </div>' +
      '    <p id="voiceHint" class="voice-hint"></p>' +
      '  </div>' +
      '  <div id="metricsText" class="metrics">speak 0 · onstart 0 · onend 0 · onerror 0 · stale 0</div>' +
      '</div>' +
      // 2026-12 UI 整理：设置浮层（模态；显隐走 class，CSP 禁内联 style 属性）
      '<div id="settingsOverlay" class="settings-overlay">' +
      '  <div class="settings-dialog" role="dialog" aria-modal="true">' +
      '    <h4 class="settings-title">' + t("settingsTitle") + '</h4>' +
      '    <div class="settings-section">' +
      '      <div class="settings-label">' + t("maxCharsLabel") + '</div>' +
      '      <div class="settings-value-row">' +
      '        <span class="settings-range">' + t("maxCharsRange") + '</span>' +
      '        <input id="inpMaxChars" class="settings-number" type="number"' +
      '          min="1000" max="50000" step="1" value="' + limitChars() + '">' +
      '      </div>' +
      '      <input id="rngMaxChars" class="settings-slider" type="range"' +
      '        min="1000" max="50000" step="500" value="' + limitChars() + '">' +
      '      <div class="settings-scale"><span>' + grp(1000) + '</span><span>' + grp(50000) + '</span></div>' +
      '      <div class="settings-presets"><span class="settings-range">' + t("presetLabel") + '</span>' +
      '        <button type="button" class="preset-chip" data-preset="5000">5,000</button>' +
      '        <button type="button" class="preset-chip" data-preset="10000">10,000</button>' +
      '        <button type="button" class="preset-chip" data-preset="20000">20,000</button>' +
      '        <button type="button" class="preset-chip" data-preset="30000">30,000</button>' +
      '        <button type="button" class="preset-chip" data-preset="50000">50,000</button>' +
      '      </div>' +
      '      <p id="settingsErr" class="settings-err"></p>' +
      '      <label class="settings-switch-row" for="chkClearAfterRead" title="' + esc(t("clearAfterReadNote")) + '">' +
      '        <input id="chkClearAfterRead" class="settings-switch" type="checkbox" data-setting="clearAfterRead">' +
      '        <span class="settings-label">' + t("clearAfterReadLabel") + '</span>' +
      '      </label>' +
      '      <p class="settings-note">' + t("clearAfterReadNote") + '</p>' +
      '      <div class="settings-label">' + t("lang") + '</div>' +
      '      <select id="selUiLang" class="settings-select" data-setting="uiLang">' +
      '        <option value="zh">' + t("langZh") + '</option>' +
      '        <option value="en">' + t("langEn") + '</option>' +
      '      </select>' +
      '    </div>' +
      '    <div class="settings-section">' +
      '      <div class="settings-label">' + t("limitEtaLabel") + '</div>' +
      '      <div id="settingsEta" class="settings-eta"></div>' +
      '      <p class="settings-note">' + t("limitEtaNote") + '</p>' +
      '      <p class="settings-note">' + t("maxCharsHint") + '</p>' +
      '    </div>' +
      '    <div class="settings-actions">' +
      '      <button type="button" id="btnSettingsCancel" class="settings-btn secondary" data-action="settings-cancel">' + t("cancel") + '</button>' +
      '      <button type="button" id="btnSettingsSave" class="settings-btn" data-action="settings-save">' + t("save") + '</button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
  }

  function updateView() {
    if (!appEl) return;
    var connText = document.getElementById("connText");
    if (!connText) return;   // 骨架未建

    connText.textContent = state.connState === "connected" ? t("connOn")
      : (state.connState === "connecting" ? t("connConnecting") : t("connOff"));
    connText.className = state.connState === "connected" ? "ok"
      : (state.connState === "connecting" ? "warn" : "dim");

    var stText = document.getElementById("stateText");
    var label = { idle: t("idle"), playing: t("playing"), paused: t("paused"), error: t("error") }[state.readerState] || state.readerState;
    stText.textContent = label;
    stText.className = state.readerState === "playing" ? "ok"
      : (state.readerState === "error" ? "bad"
      : (state.readerState === "paused" ? "warn" : "dim"));

    var errBar = document.getElementById("errorBar");
    if (state.errorKey) {
      errBar.style.display = "block";
      errBar.textContent = t(state.errorKey, state.errorArg);
    } else {
      errBar.style.display = "none";
      errBar.textContent = "";
    }

    var reqText = document.getElementById("requestText");
    if (reqText) {
      // §5.1：textarea 是 state.text 的视图——导入整体替换；编辑时二者相等 → 不写回（光标不跳）
      var want = state.text || "";
      if (reqText.value !== want) reqText.value = want;
    }

    // 主窗口「文本自动处理」五开关：以 state 为唯一显示来源（严格恢复值）
    var autoEl = document.getElementById("inpAutoImport");
    if (autoEl) autoEl.checked = state.autoImport === true;
    var mdEl = document.getElementById("chkStripMarkdown");
    if (mdEl) mdEl.checked = state.stripMarkdown === true;
    var urlEl = document.getElementById("chkStripUrls");
    if (urlEl) urlEl.checked = state.stripUrls === true;
    var lockEl = document.getElementById("chkAutoLock");
    if (lockEl) lockEl.checked = state.autoLock === true;
    var appendEl = document.getElementById("chkAutoAppend");
    if (appendEl) appendEl.checked = state.autoAppend === true;
    var clearEl = document.getElementById("chkClearAfterRead");
    if (clearEl) clearEl.checked = (settingsDraft
      ? settingsDraft.clearAfterRead === true
      : state.clearAfterRead === true);

    renderImportFeedback();
    updateInputStatus();

    // 句数进度只在朗读态由状态栏右侧显示（显隐走 data-state；此处仅同步文本）
    var sentEl = document.getElementById("sentenceInfo");
    if (sentEl)
      sentEl.textContent = t("sentProgress")
        .replace("{0}", String(state.sentenceCount ? state.sentenceIndex + 1 : 0))
        .replace("{1}", String(state.sentenceCount));

    var btnPause = document.getElementById("btnPause");
    btnPause.textContent = state.readerState === "paused" ? t("resume") : t("pause");
    btnPause.setAttribute("data-action", state.readerState === "paused" ? "resume" : "pause");
    // 朗读可用性：空文本禁用；文本自身超限也禁用（2026-12 UI 整理：降限后
    // 保留文本但禁止朗读——被拒导入 overLimitChars 不影响既有文本朗读）
    document.getElementById("btnPlay").disabled = !state.text || textOverLimit();

    // 设置弹窗开着时同步上限 ETA（语言/语速在别处变更的兜底，§2.6 联动 3）
    if (document.getElementById("settingsOverlay") &&
        document.getElementById("settingsOverlay").classList.contains("open"))
      renderSettingsEta();

    // 及时语音三态视觉（内部 = 布尔开关 × 激活态；提示仅 ON·待唤醒出现）
    var chkT = document.getElementById("chkTimely");
    if (chkT) {
      chkT.checked = state.timelyVoice === true;
      var row = chkT.parentNode;
      if (row && row.classList) {
        if (state.timelyVoice === true) row.classList.add("on");
        else row.classList.remove("on");
      }
    }
    var tHint = document.getElementById("timelyHint");
    if (tHint)
      tHint.style.display = (state.timelyVoice === true && state.activation === "DORMANT")
        ? "block" : "none";

    // 需求 1 语音提示：按 key 渲染（语言切换后自动跟随当前语言）
    var vh = document.getElementById("voiceHint");
    if (vh) {
      var htxt = state.voiceHintKey ? t(state.voiceHintKey, state.voiceHintArg) : "";
      vh.style.display = htxt ? "block" : "none";
      vh.textContent = htxt;
    }

    var m = reader.metrics;
    document.getElementById("metricsText").textContent =
      "speak " + m.speakCalls + " · onstart " + m.onstartEvents +
      " · onend " + m.onendEvents + " · onerror " + m.onerrorEvents +
      " · stale " + m.staleEvents;
  }

  // ---------------------------------------------------------------
  // 输入规模状态栏（2026-12 需求 + UI 整理）：编辑框下方单行区内呈现，不弹窗。
  //   empty   ：只显示字符计数（无时长、无句数）
  //   normal  ：计数 + 约 N 分钟（免责声明为 ETA 的 title 悬浮提示）
  //   reading ：计数 + 第 i / n 句 + 细进度条
  //   over    ：红色计数 + 超出量 + 说明（时长隐藏）——优先级最高
  // overLimitChars 是"被拒导入"超限态权威（置位见 paste/input/clip.read/广播
  // 四处）；文本自身超限（textOverLimit，降限场景）并入 over 态但改用
  // overEditMsg 文案。显隐一律由 data-state + CSS 控制（CSP 禁内联 style）。
  // ---------------------------------------------------------------
  function updateInputStatus() {
    var box = document.getElementById("inputStatus");
    if (!box) return;
    var countEl = document.getElementById("inputCount");
    var etaEl = document.getElementById("inputEta");
    var overEl = document.getElementById("inputOver");
    var hintEl = document.getElementById("inputHint");
    var sentEl = document.getElementById("sentenceInfo");
    var fillEl = document.getElementById("sbFill");
    var lim = limitChars();

    var overN = 0, hintKey = "";
    if (state.overLimitChars > 0) { overN = state.overLimitChars; hintKey = "overMsg"; }
    else if (textOverLimit()) { overN = charCount(state.text); hintKey = "overEditMsg"; }

    if (overN > 0) {
      box.setAttribute("data-state", "over");
      countEl.textContent = t("countFmt")
        .replace("{0}", grp(overN)).replace("{1}", grp(lim));
      overEl.textContent = t("overDiff").replace("{0}", grp(overN - lim));
      hintEl.textContent = t(hintKey);
      return;
    }

    box.setAttribute("data-state", "empty");   // 暂定，下方按内容改写
    countEl.textContent = t("countFmt")
      .replace("{0}", grp(charCount(state.text))).replace("{1}", grp(lim));
    overEl.textContent = "";
    hintEl.textContent = "";

    var reading = (state.readerState === "playing" || state.readerState === "paused") &&
                  state.sentenceCount > 0;
    if (reading) {
      box.setAttribute("data-state", "reading");
      // 句数文本由 updateView 统一同步（此处只管显隐与进度条）
      if (fillEl) {
        var pct = Math.round(((state.sentenceIndex + 1) / state.sentenceCount) * 100);
        fillEl.style.width = Math.max(0, Math.min(100, pct)) + "%";
      }
      return;
    }

    var n = charCount(state.text);
    if (sentEl) sentEl.textContent = "";
    if (n === 0) return;                        // 空文本：只有计数行

    box.setAttribute("data-state", "normal");
    etaEl.textContent = t("eta")
      .replace("{0}", String(Math.max(1, Math.round(estimateMinutes(state.text)))));
    etaEl.setAttribute("title", t("etaHint"));  // 免责声明 → 悬浮提示
  }

  // ---------------------------------------------------------------
  // 设置对话框（2026-12 UI 整理）：单次输入上限 + 上限时长联动（§2.6）
  //   - 数字输入 ⇄ 滑杆双向同步（滑杆步长 500，数字可输入任意整数）
  //   - 估算随上限/语言/语速实时重算；保存只写 maxInputChars（合并式 config.set）
  // ---------------------------------------------------------------
  function parseMaxChars(raw) {
    var s = String(raw === null || raw === undefined ? "" : raw).trim();
    if (!s) return 0;
    var v = Number(s);
    if (!isFinite(v) || Math.floor(v) !== v) return 0;
    if (v < 1000 || v > 50000) return 0;
    return v;
  }

  // 对话框 ETA：用当前输入框里的上限值（非法值不重算，保留上次有效结果）
  function renderSettingsEta() {
    var eta = document.getElementById("settingsEta");
    if (!eta) return;
    var inp = document.getElementById("inpMaxChars");
    var v = inp ? parseMaxChars(inp.value) : 0;
    if (!v) v = limitChars();
    eta.textContent = t("eta")
      .replace("{0}", String(Math.max(1, Math.round(estimateLimitMinutes(v)))));
  }

  function syncSettingsControls(value, src) {
    var inp = document.getElementById("inpMaxChars");
    var rng = document.getElementById("rngMaxChars");
    if (src !== "inp" && inp) inp.value = String(value);
    if (src !== "rng" && rng) {
      // 滑杆只认步长网格：钳到最近合法步长（500），保证拖动位置与数值一致
      var snapped = Math.round(value / 500) * 500;
      rng.value = String(Math.max(1000, Math.min(50000, snapped)));
    }
    renderSettingsEta();
  }

  // 设置事务：draft 只在内存；Save 成功后才写正式 state。
  var settingsDraft = null;
  var settingsSaving = false;

  function openSettings() {
    if (settingsSaving) return;
    var ov = document.getElementById("settingsOverlay");
    if (!ov) return;
    // 快照：UI-1 管理 maxInputChars / clearAfterRead / uiLang（语言控件在 UI-2 接入）
    settingsDraft = {
      maxInputChars: limitChars(),
      clearAfterRead: state.clearAfterRead === true,
      uiLang: state.uiLang,
      uiLangDirty: false
    };
    var err = document.getElementById("settingsErr");
    if (err) err.textContent = "";
    syncSettingsControls(settingsDraft.maxInputChars);
    var chk = document.getElementById("chkClearAfterRead");
    if (chk) chk.checked = settingsDraft.clearAfterRead;
    var selLang = document.getElementById("selUiLang");
    if (selLang) selLang.value = settingsDraft.uiLang;
    // R-C8/R-I1：事务期间 5 个主窗口开关禁用（不产生新 gseq）
    setSwitchOptionsDisabled(true);
    setSettingsControlsDisabled(false);   // 新事务：弹窗控件一律可用（含 Save 按钮）
    ov.classList.add("open");
    var inp = document.getElementById("inpMaxChars");
    if (inp) inp.focus();
  }

  function closeSettings() {
    var ov = document.getElementById("settingsOverlay");
    if (ov) ov.classList.remove("open");
  }

  // 取消/Esc/遮罩：丢弃 draft；保存进行中不允许关闭（避免未完成请求被当作成功）
  function cancelSettings() {
    if (settingsSaving) return;
    settingsDraft = null;
    var err = document.getElementById("settingsErr");
    if (err) err.textContent = "";
    closeSettings();
    setSwitchOptionsDisabled(false);     // R-I5：事务结束恢复 5 开关可点
    if (state.uiLang !== state.uiLangBuilt) applyUiLang();
    else updateView();
  }

  // R-C8：设置事务期间主窗口 5 开关禁用（与弹窗内控件分开管理，Save 失败时保持禁用）
  var SWITCH_IDS = ["inpAutoImport", "chkStripMarkdown", "chkStripUrls",
                    "chkAutoLock", "chkAutoAppend"];
  function setSwitchOptionsDisabled(disabled) {
    for (var i = 0; i < SWITCH_IDS.length; i++) {
      var el = document.getElementById(SWITCH_IDS[i]);
      if (el) el.disabled = disabled === true;
    }
  }

  function setSettingsControlsDisabled(disabled) {
    var ids = ["inpMaxChars", "rngMaxChars", "chkClearAfterRead", "selUiLang",
               "btnSettingsSave", "btnSettingsCancel"];
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el) el.disabled = disabled;
    }
    var chips = document.querySelectorAll ? document.querySelectorAll(".preset-chip") : [];
    for (var j = 0; j < chips.length; j++) chips[j].disabled = disabled;
  }

  // 采用 Host 归正后的值（仅本阶段管理的字段；timelyVoice 等不受影响）
  function applySettingsSaveResult(res, patch, draft) {
    var c = (res && res.config && typeof res.config === "object") ? res.config : null;
    var nextMax = (c && typeof c.maxInputChars === "number") ? c.maxInputChars : patch.maxInputChars;
    if (typeof nextMax === "number" && Math.floor(nextMax) === nextMax &&
        nextMax >= 1000 && nextMax <= 50000)
      state.maxInputChars = nextMax;
    state.clearAfterRead = (c && typeof c.clearAfterRead === "boolean")
      ? c.clearAfterRead === true
      : patch.clearAfterRead === true;
    if (draft && draft.uiLangDirty) {
      var nextUi = (c && typeof c.uiLang === "string")
        ? configToUiLang(c.uiLang)
        : configToUiLang(patch.uiLang);
      var changed = (nextUi !== state.uiLang);
      state.uiLang = nextUi;
      return changed;
    }
    return false;
  }

  // R-C9-5：Save 响应的完整 config 只按 gseq 门控刷新 5 开关的 confirmed，
  // 不改它们的 state（Save patch 不含开关字段，R-I2）。
  function applySaveSwitchConfirm(cfg, saveSeq) {
    for (var i = 0; i < OPTION_FIELDS.length; i++) {
      var f = OPTION_FIELDS[i];
      if (optionLatest[f] > saveSeq) continue;   // 有更新操作 → 不刷新
      var v = optionFromResponse(f, cfg);
      if (v !== null) optionConfirmed[f] = v;
    }
  }

  function saveSettings() {
    if (settingsSaving || !settingsDraft) return;
    var inp = document.getElementById("inpMaxChars");
    var err = document.getElementById("settingsErr");
    var v = inp ? parseMaxChars(inp.value) : 0;
    if (!v) {
      if (err) err.textContent = t("invalidNumber");
      return;                                   // 非法：提示、不落盘、不关闭
    }
    settingsDraft.maxInputChars = v;
    // 字段级 patch：只提交本阶段管理的字段；绝不回写整份快照。
    var patch = {
      maxInputChars: v,
      clearAfterRead: settingsDraft.clearAfterRead === true
    };
    if (settingsDraft.uiLangDirty)
      patch.uiLang = uiLangToConfig(settingsDraft.uiLang);
    if (!window.ClipRPC) {
      if (err) err.textContent = t("settingsSaveFailed");
      return;
    }
    var draft = settingsDraft;
    var saveSeq = ++optionGlobalSeq;   // R-C9-5：Save 快照序号（与开关提交共用序号空间）
    settingsSaving = true;
    setSettingsControlsDisabled(true);
    if (err) err.textContent = "";
    ClipRPC.call("config.set", patch).then(function (res) {
      if (!res || res.ok !== true) throw new Error("config-save-failed");
      return res;
    }).then(function (res) {
      var langChanged = applySettingsSaveResult(res, patch, draft);
      applySaveSwitchConfirm(res.config, saveSeq);
      settingsDraft = null;
      closeSettings();
      setSwitchOptionsDisabled(false);   // R-I5：Save 成功后恢复 5 开关可点
      if (langChanged || state.uiLang !== state.uiLangBuilt) applyUiLang();
      else updateView();
    }).catch(function () {
      // 失败：保留 draft/弹窗与开关禁用，正式状态不变，弹窗控件在 finally 恢复
      if (err) err.textContent = t("settingsSaveFailed");
    }).then(function () {
      settingsSaving = false;
      setSettingsControlsDisabled(false);
    });
  }

  // UI-2C：主窗口「文本自动处理」开关的提交事务（R-C1/R-C2）
  //   before = 点击前的五开关快照（真实点击时由 click 分支留存，否则现场取）；
  //   affectedFields = primaryField ∪ 本次乐观更新真正发生变化的联动字段。
  function commitOptionChange(primary, value, before) {
    var prev = before || optionSnapshot();
    var gseq = ++optionGlobalSeq;
    state[primary] = value === true;
    textOptionTouched[primary] = true;
    applySwitchExclusion(primary, state[primary]);
    var affected = [];
    for (var i = 0; i < OPTION_FIELDS.length; i++) {
      var f = OPTION_FIELDS[i];
      if (f === primary || state[f] !== prev[f]) {
        optionLatest[f] = gseq;          // 该字段当前乐观值归本次操作所有
        optionPendingAdd(f, gseq);
        affected.push(f);
      }
    }
    updateView();                        // R-C1：乐观生效，不等 RPC
    if (!window.ClipRPC) {
      // RPC 未初始化：不得乐观生效后静默返回（否则 pending 永久残留、无反馈）。
      // 统一走失败结算：confirmed 已知 → 回滚到 Host 值 + R-F1；未知 → R-F5。
      onOptionCommitFailure(gseq, affected);
      return;
    }
    // R-C2：请求只发 primaryField 的单字段 patch；联动字段不发第二条
    var patch = {};
    patch[primary] = state[primary];
    ClipRPC.call("config.set", patch).then(function (res) {
      if (!res || res.ok !== true) throw new Error("config-set-failed");
      onOptionCommitSuccess(gseq, affected, res.config);
    }).catch(function () {
      onOptionCommitFailure(gseq, affected);
    });
  }

  // R-C3 成功响应：先清 affectedFields 的 pending，再逐字段判 latestSeq 门控。
  function onOptionCommitSuccess(gseq, affected, cfg) {
    for (var i = 0; i < affected.length; i++) optionPendingRemove(affected[i], gseq);
    for (var j = 0; j < OPTION_FIELDS.length; j++) {
      var f = OPTION_FIELDS[j];
      if (optionLatest[f] > gseq) continue;        // R-C3-2：过期成功完全跳过
      var v = optionFromResponse(f, cfg);
      if (v !== null) optionConfirmed[f] = v;      // R-C3-3：Host 权威值记账
      // R-C3-4：无在途且与乐观值不同 → 采纳 Host 归正值
      if (optionConfirmed[f] !== null && optionPendingCount(f) === 0 &&
          (state[f] === true) !== optionConfirmed[f])
        state[f] = optionConfirmed[f];
    }
    setConfigFeedback("");                          // R-F2：成功不提示
    updateView();
  }

  // R-C4/R-C5 失败响应：逐字段按归属回滚（被后续操作接管的字段跳过回滚）。
  function onOptionCommitFailure(gseq, affected) {
    var needCal = false;
    for (var i = 0; i < affected.length; i++) {
      var f = affected[i];
      // confirmed 未知：不盲目回滚（R-C4-3）。即使本字段已被接管，也保守触发一次
      // config.get 校准（只刷新 confirmed，不回滚任何字段）。
      if (optionConfirmed[f] === null) needCal = true;
      if (optionLatest[f] <= gseq) {
        if (optionConfirmed[f] !== null)
          state[f] = optionConfirmed[f];            // R-C4-2：回滚到自己的 confirmed
      }
      optionPendingRemove(f, gseq);                 // R-C4-4/R-C5
    }
    setConfigFeedback("saveFailed");                // R-F1：不描述回滚结果
    updateView();
    if (needCal) requestOptionCalibration();
  }

  // R-C7b/R-C9-4：confirmed 未知时的 config.get 校准（同一时刻最多一条在途）。
  function requestOptionCalibration() {
    if (optionCalibrating) return;
    if (!window.ClipRPC || !state.connected) {
      setConfigFeedback("saveUnknown");             // R-F5：状态未知（不伪称已还原）
      updateView();
      return;
    }
    optionCalibrating = true;
    var s = ++optionGlobalSeq;                      // 校准快照时点（与提交共用序号空间）
    ClipRPC.call("config.get").then(function (cfg) {
      optionCalibrating = false;
      for (var i = 0; i < OPTION_FIELDS.length; i++) {
        var f = OPTION_FIELDS[i];
        if (optionLatest[f] > s) continue;          // R-C9-1：过期快照不记账
        var v = optionFromResponse(f, cfg);
        if (v !== null) optionConfirmed[f] = v;
        // R-C7b：校准成功后收敛到 Host 值（无在途时）
        if (optionConfirmed[f] !== null && optionPendingCount(f) === 0 &&
            (state[f] === true) !== optionConfirmed[f])
          state[f] = optionConfirmed[f];
      }
      setConfigFeedback("saveFailed");              // 提交确实失败过 → 保留 R-F1
      updateView();
    }).catch(function () {
      optionCalibrating = false;
      setConfigFeedback("saveUnknown");             // R-F5
      updateView();
    });
  }

  // D1.5 §1/§6.1：autoAppend 与 autoLock 互斥。任一开启时本地同步关闭另一个
  // （Host config.set 会做同样归正；这里先更新 UI，避免界面同时显示两个开关）。
  function applySwitchExclusion(name, on) {
    if (on !== true) return;
    if (name === "autoAppend" && state.autoLock === true) {
      state.autoLock = false;
      textOptionTouched.autoLock = true;   // 互斥关闭也是用户可见变更，防迟到回滚
    } else if (name === "autoLock" && state.autoAppend === true) {
      state.autoAppend = false;
      textOptionTouched.autoAppend = true;
    }
  }

  // ---------------------------------------------------------------
  // Stage 2.3 §9.1/§9.3：导入反馈行（通道 B）
  //   - import.js 内部以 zh 规范串记账（与 tests/r2 门禁共用同一份文件）；
  //     显示时映射到 STRINGS key 再经 t() 渲染 → 中英双语同表管理
  //   - 成功类提示 2s 后消失；错误保留至下次导入（§9.1 瞬时提示规则）
  //   - 反馈行只反映"最新触发"的请求（import.js 按 importOrder 隔离，
  //     迟到请求只记账不改显示——§10.3 请求结果/反馈行分离）
  // ---------------------------------------------------------------
  var fbLast = "", fbHidden = false, fbTimer = null;
  // UI-2C：五开关提交失败/状态未知反馈（R-F1/R-F5）——与导入反馈共用同一行：
  // 存 key 而非文本（语言切换后自动跟随）；后触发的导入反馈会接管该行（R-F3）。
  var cfgFbKey = "";
  function setConfigFeedback(key) { cfgFbKey = key || ""; }

  // import.js 内部规范串 → [STRINGS key, {n} 参数或 null]
  function feedbackKey(raw) {
    var m;
    if (raw === "导入中…") return ["impPending", null];
    if ((m = /^已导入 (\d+) 字（内容未变）$/.exec(raw))) return ["impSame", m[1]];
    if ((m = /^已导入 (\d+) 字$/.exec(raw))) return ["impOk", m[1]];
    if ((m = /^已截断（(\d+) 字）$/.exec(raw))) return ["impTruncated", m[1]];
    if (raw === "剪贴板为空") return ["impEmpty", null];
    if (raw === "不是纯文本") return ["impNonText", null];
    if (raw === "被占用，请重试" || raw === "剪贴板被占用") return ["impBusy", null];
    if (raw === "导入失败：未连接 Host") return ["impNoConn", null];
    if (raw === "文本过长，未导入") return ["impTooLong", null];
    if (raw === "朗读器未就绪，未导入") return ["impReaderFault", null];
    return null;
  }

  function renderImportFeedback() {
    var el = document.getElementById("importFeedback");
    if (!el) return;
    var raw = imp ? imp.getFeedback() : "";
    // R-F3：后触发的导入反馈接管同一行（配置类反馈不主动清除导入反馈）
    if (cfgFbKey && raw && raw !== fbLast) cfgFbKey = "";
    if (cfgFbKey) {
      el.textContent = t(cfgFbKey);
      el.className = "import-feedback bad";
      return;
    }
    if (raw !== fbLast) {
      fbLast = raw;
      fbHidden = false;
      if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; }
      // 成功类（已导入/已截断）= 瞬时提示：2s 后隐藏；错误与"导入中…"保留
      if (raw && /^(已导入|已截断)/.test(raw)) {
        fbTimer = setTimeout(function () {
          fbTimer = null;
          fbHidden = true;
          var e2 = document.getElementById("importFeedback");
          if (e2) { e2.textContent = ""; e2.className = "import-feedback"; }
        }, 2000);
      }
    }
    if (fbHidden || !raw) {
      el.textContent = "";
      el.className = "import-feedback";
      return;
    }
    var k = feedbackKey(raw);
    var disp = k ? t(k[0]).replace("{n}", k[1] === null ? "" : k[1]) : raw;
    el.textContent = disp;
    el.className = "import-feedback " + (!k ? "dim"
      : (k[0] === "impPending" ? "dim"
      : (k[0] === "impOk" || k[0] === "impSame" || k[0] === "impTruncated"
         ? "ok" : "bad")));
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
  // 文案按 key 存储，渲染经 t() 取当前界面语言（zh 原文与 Stage 1 逐字一致）
  function showVoiceHint(key, kind, arg) {
    state.voiceHintKey = key || "";
    state.voiceHintKind = key ? (kind || "config") : "";
    state.voiceHintArg = arg || "";
    updateView();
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
        showVoiceHint("hintLangUnsupported", "config");
      }
    } else if (state.voiceURI) {
      // E3/V5：voiceURI 已不在当前清单
      state.lang = "zh";
      showVoiceHint("hintVoiceMissing", "config");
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
      showVoiceHint(state.lang === "zh" ? "hintNoZhVoices" : "hintNoEnVoices", "list");
      return;
    }

    // 列表恢复非空：清除 E1 空列表提示（config 回退提示保留，见 §4.4）
    if (state.voiceHintKind === "list") showVoiceHint("");

    // 当前 voiceURI 仍在过滤表内则保持；否则取该语言默认语音（V3/V6）
    var chosen = findVoiceByURI(state.voiceURI);
    if (!chosen || langOf(chosen).indexOf(state.lang) !== 0)
      chosen = pickPreferredVoice(list);
    applyVoice(chosen);

    // R5：清单就绪且音色已按当前语言锁定后，兑现挂起的起播请求
    //（绝不使用浏览器默认语音；清单持续为空则提示保留、请求继续挂起）
    if (state.pendingStart && !state.text) {
      // B6/G2 消费防护：文本为空时 auto 意图不得继续存活（manual 保留）
      if (state.pendingStart === "auto") state.pendingStart = null;
    } else if (state.pendingStart && state.text) {
      var kind = state.pendingStart;
      state.pendingStart = null;
      startRead(kind);
    }
  }

  function saveConfig() {
    if (!window.ClipRPC) return;
    ClipRPC.call("config.set", { voiceURI: state.voiceURI, rate: state.rate }).catch(function () {});
  }

  // ---------------------------------------------------------------
  // Stage 2 需求 2.2：及时语音（自动朗读）
  // ---------------------------------------------------------------
  function wake() {
    if (state.activation !== "AWAKE") state.activation = "AWAKE";
    updateView();
  }

  // 开关持久化（独立 config.set，合并式写入：不带 voiceURI/rate 即不改语音偏好，
  // 也避免 config.get 返回前的竞态覆盖已存值）
  function saveTimely() {
    if (!window.ClipRPC) return;
    ClipRPC.call("config.set", { timelyVoice: state.timelyVoice === true }).catch(function () {});
  }

  // ---------------------------------------------------------------
  // Stage 2.3 §6.2/§6.3：TTS Owner Lease 页面侧接入
  //   - Host 是唯一权威；页面只缓存 epoch（fencing）与 held 标志
  //   - 释放单漏斗：reader 进入 idle/error 时统一 release（自然读完/Stop/
  //     文本替换/F2/F3 全部经过）；被抢/断连路径先清 held 再 stop →
  //     不会发出多余的 release（G2：voluntary 只能由当前持有者发起）
  //   - 手动 = 抢占路径、自动 = 被拒挂 pending：两条互斥路径（G3，§10.2）
  // ---------------------------------------------------------------
  function releaseIfHeld(reason) {
    if (!state.leaseHeld) return;
    state.leaseHeld = false;
    state.leasePending = false;
    // 第二批 A §4.2：先清页面侧归属，再发 RPC（防同步/异步回调重复释放）
    state.leaseOwnerToken = null;
    // 断连时不做页面侧 release——Host 的 wsUnregister 断连钩子负责撤销
    if (!window.ClipRPC || !state.connected) return;
    ClipRPC.call("lease.release", { epoch: state.leaseEpoch, reason: reason || "voluntary" })
      .catch(function () {});
  }

  function acquireLease(priority, cb) {
    if (!window.ClipRPC || !state.connected) { cb({ held: false, noConn: true }); return; }
    // 超时须大于 Host 抢占等待（300ms）+ 往返
    ClipRPC.call("lease.acquire", { priority: priority }, 4000).then(
      function (res) {
        // epoch fencing：响应携带 Host 当前 epoch；只接受前进（≥ 已见值）
        if (res && typeof res.epoch === "number" && res.epoch >= state.leaseEpoch)
          state.leaseEpoch = res.epoch;
        cb(res || { held: false });
      },
      function () { cb({ held: false, rpcFail: true }); });
  }

  // §6.2/§6.3：Lease 归属异常丢失（防御路径：持约中收到 granted/released/
  // disconnected 广播——正常被抢走 preempting 分支）。朗读权已失 → 停止 + 通道 C 提示。
  // 第二批 B（B1）：改经唯一终止入口 finishReadTask（失效 + 按原因停 Reader +
  // 按归属释放），不再自行 stop——lease-lost ∈ FINISH_NEEDS_STOP，词表不改。
  function loseLease(msgKey) {
    var wasSpeaking = (state.readerState === "playing" || state.readerState === "paused");
    state.leaseHeld = false;          // ① Lease 已整体丢失 → 先清 held：finish 内
                                      //    releaseIfHeld 必然早退 → 零 RPC（G2）
    state.readStopGen++;              // ② 作废在途 acquire 响应（不得再 adopted）
    if (state.currentTaskToken)
      finishReadTask(state.currentTaskToken, "lease-lost");   // ③ 失效 + 按原因停 Reader
    else if (wasSpeaking)
      safeReaderStop("loseLease:no-task");   // 无 token 兜底（失败只登记故障）
    state.leaseOwnerToken = null;     // ④ 出口保证：Lease 整体丢失出口无条件清零归属
                                      //    （owner≠current token 的陈旧归属也不残留）
    endAppendSession();               // D1.5 §4：Lease 丢失属于异常终止 → 清队列/会话
    if (wasSpeaking) {                // ⑤ 反馈必须在 finish 之后：finish 的 stop 会发
      state.errorKey = msgKey || "errLeaseLost";   //    null-owner IDLE → C5 被动分支
      state.errorArg = "";                        //    抹 errorKey（L338-340），先设会被清
    }
    updateView();
  }

  // ---------------------------------------------------------------
  // 第二批 A：应用层任务身份与终止（R1.2 §2/§3，设计审查通过的实施规格）
  // ---------------------------------------------------------------
  // §2.1 创建任务 token。kind = Lease 优先级类别（manual/auto，沿用原 startRead
  // 语义——手动导入实际走 auto 优先级，不能为识别来源而改优先级）；origin = 任务
  // 来源（与 kind 分离：manual-play / manual-import / clipboard-auto / auto）。
  function createTaskToken(kind, origin) {
    state.nextTaskId += 1;
    return {
      id: state.nextTaskId,
      active: true,
      phase: "pending",     // pending | playing | paused（终止 = active:false）
      kind: kind,
      origin: origin || (kind === "manual" ? "manual-play" : "auto")
    };
  }

  // 当前任务判定：同一对象 + 仍有效，缺一不可
  function isCurrentTaskToken(t) {
    return !!t && t.active === true && state.currentTaskToken === t;
  }

  // D1.5 §2.1 活动任务严格定义：token 存在且 active，phase ∈ pending/playing/paused。
  // pendingStart（无 token、无 Lease、无锁）不属于活动任务。
  function isActiveTask() {
    var t = state.currentTaskToken;
    return !!t && t.active === true &&
      (t.phase === "pending" || t.phase === "playing" || t.phase === "paused");
  }

  // §2.2 锁定纯派生：autoLock 是用户配置（不因朗读结束改变）；pending/playing/
  // paused 均锁定（等待 Lease/语音清单期间也不得被自动广播覆盖）；任务终止后
  // 立即解锁。本函数只表达锁定状态，不承担终止、清理或 Lease 操作。
  function isAutoLocked() {
    return state.autoLock === true && isActiveTask();
  }

  // ---------------------------------------------------------------
  // C 批：自动广播丢弃门 / Reader 故障态 / 替换事务
  // ---------------------------------------------------------------

  // 起播共享守卫（startRead 与替换事务共用；顺序固定）
  function readStartBlocked() {
    if (state.readerFault) return "reader-fault";
    if (!state.text) return "empty-text";
    if (textOverLimit()) return "over-limit";
    if (window.speechSynthesis && !state.voices.length) return "no-voices";
    return "";
  }

  // 自动交付分流（D1.5 §3.1；manualRid 豁免）：
  //   readerFault → 丢弃 → autoAppend && 活动任务 → 追加 → autoLock && 活动任务
  //   → 丢弃 → 其余走现有 AutoImport。返回分类，副作用仅诊断计数。
  function autoDeliveryRoute(manualRid) {
    if (manualRid !== null) return "manual";
    if (state.readerFault) {
      state.readerFaultDiscardCount += 1;
      return "discard-fault";
    }
    if (state.autoAppend === true && isActiveTask()) return "append";
    if (!isAutoLocked()) return "autoimport";
    var t = state.currentTaskToken;
    state.autoLockDiscardCount += 1;
    state.autoLockLastDiscard = {
      reason: "autoLock",
      phase: t ? t.phase : null,
      taskId: t ? t.id : 0
    };
    return "discard-lock";
  }

  // 会话结束（D1.5 §2.1/§4）：Stop、替换、异常终止、clearAfterRead 完成时统一清空。
  // natural-end 不清空（队列由续读转移继续消费）。
  function endAppendSession() {
    if (state.appendTransition) {          // 失效进行中的异步续读（Stop/Clear/替换可越过等待）
      state.appendTransition.active = false;
      state.appendTransition = null;
    }
    if (state.readingSession === null && state.appendQueue.length === 0) return;
    state.readingSession = null;
    state.appendQueue = [];
    state.sessionEpoch += 1;               // 代次前进：所有旧异步步骤必须失效
  }

  function appendQueueChars() {
    var n = 0;
    for (var i = 0; i < state.appendQueue.length; i++)
      n += charCount(state.appendQueue[i].text);
    return n;
  }

  // D1.5 §3.1：去重（与当前文本或队列任一项相同 → 丢弃）；累计上限
  // charCount(text)+Σqueue+charCount(B) > maxInputChars → 整条拒绝并提示，不截断。
  function enqueueAutoAppend(text) {
    if (!text) return false;
    if (text === state.text) return false;
    for (var i = 0; i < state.appendQueue.length; i++)
      if (state.appendQueue[i].text === text) return false;
    if (charCount(state.text) + appendQueueChars() + charCount(text) > limitChars()) {
      state.errorKey = "appendOverLimit";
      state.errorArg = "";
      updateView();
      return false;
    }
    state.nextAppendId += 1;
    state.appendQueue.push({ id: state.nextAppendId, text: text, source: "clipboard-auto" });
    if (state.errorKey === "appendOverLimit") {   // 成功入队 → 解除上一次追加超限提示
      state.errorKey = "";
      state.errorArg = "";
    }
    updateView();
    return true;
  }

  // ---------------------------------------------------------------
  // Phase 3：natural-end 后的串行续读（D1.5 §3/§3.3）
  //   - appendTransition 是唯一续读所有权；sessionEpoch 失效旧异步步骤
  //   - 队列只 peek 队首；play true + 提交校验通过后才 shift
  // ---------------------------------------------------------------
  function transitionValid(t) {
    return !!t && t.active === true && state.appendTransition === t &&
      state.readingSession !== null && state.sessionEpoch === t.epoch;
  }

  function finishAppendTransition(t) {
    if (!t) return;
    t.active = false;
    if (state.appendTransition === t) state.appendTransition = null;
  }

  function beginAppendTransition() {
    if (state.readingSession === null) return;
    if (state.appendQueue.length === 0) return;
    if (state.appendTransition && state.appendTransition.active === true) return;
    var t = {
      id: state.nextAppendTransitionId + 1,
      epoch: state.sessionEpoch,
      active: true
    };
    state.nextAppendTransitionId = t.id;
    state.appendTransition = t;
    runAppendTransition(t);
  }

  function runAppendTransition(t) {
    if (!transitionValid(t)) return;
    if (state.appendQueue.length === 0) { finishAppendTransition(t); return; }
    var candidate = state.appendQueue[0];
    if (!candidate || typeof candidate.id !== "number") {
      finishAppendTransition(t);
      return;
    }
    var nextText = state.text + candidate.text;
    if (charCount(nextText) > limitChars()) {
      // 用户编辑后超限：丢弃候选 B、保留后续队列、停止自动续读（会话不结束）
      state.appendQueue.shift();
      if (state.errorKey !== "appendOverLimit") {
        state.errorKey = "appendResumeOverLimit";
        state.errorArg = "";
      }
      finishAppendTransition(t);
      updateView();
      return;
    }
    // A 的 finishReadTask 已经在其 release 调用之后；B 的 acquire 只在此发起。
    startRead("auto", "append", candidate.text,
      { t: t, candidate: candidate, nextText: nextText });
  }

  function commitAppendCandidate(ctx, tok) {
    if (!ctx) return;
    var t = ctx.t;
    if (!transitionValid(t)) {
      // Stop/替换/新任务接管：绝不清理新会话；仅当 B 仍是当前任务时终止它
      if (isCurrentTaskToken(tok)) finishReadTask(tok, "append-aborted");
      return;
    }
    if (!isCurrentTaskToken(tok) || state.appendQueue.length === 0 ||
        state.appendQueue[0].id !== ctx.candidate.id) {
      // 同一会话内候选失效：终止 B 并结束会话（Reader 已接受，不能留下无主朗读）
      if (isCurrentTaskToken(tok)) finishReadTask(tok, "append-aborted");
      endAppendSession();
      state.errorKey = "appendResumeFail";
      state.errorArg = "";
      updateView();
      return;
    }
    // 同一同步栈提交：文本 → 版本 → 消费队首（校验 id）→ 渲染
    state.text = ctx.nextText;
    state.textRevision += 1;
    var removed = state.appendQueue.shift();
    if (!removed || removed.id !== ctx.candidate.id) {
      state.errorKey = "appendResumeFail";
      state.errorArg = "";
    }
    finishAppendTransition(t);
    // 提交已完成：渲染异常不得回退 A、不得阻止队列消费（防 B 重复消费）
    try {
      updateView();
    } catch (e) {
      state.appendRenderError = {
        where: "append-commit",
        message: String((e && e.message) || e || ""),
        at: Date.now()
      };
    }
  }

  // B 起播失败：只清理仍属于本次 transition/session 的状态，绝不触碰新任务 C
  function failAppendStart(ctx, msgKey) {
    if (!ctx) return;
    var t = ctx.t;
    var belongs = (state.appendTransition === t && state.sessionEpoch === t.epoch);
    if (belongs) {
      endAppendSession();
      state.errorKey = msgKey || "appendResumeFail";
      state.errorArg = "";
      updateView();
    }
  }

  // D1.5 §3.2：natural-end 后的唯一串行出口——有队列则续读，否则尝试 clearAfterRead
  function onNaturalEnd(epochAtEnd) {
    if (state.readingSession === null) return;
    if (state.sessionEpoch !== epochAtEnd) return;   // 会话已被终止/替换
    if (state.appendQueue.length > 0) { beginAppendTransition(); return; }
    maybeClearAfterRead(epochAtEnd);
  }

  // clearAfterRead 最终提交点：natural-end + 队列空 + 无进行中 transition +
  // 未编辑 + 无新任务接管，才清空文本/队列/会话。
  function maybeClearAfterRead(epochAtEnd) {
    if (state.clearAfterRead !== true) return false;
    if (!state.readingSession) return false;
    if (state.sessionEpoch !== epochAtEnd) return false;
    if (state.currentTaskToken !== null) return false;
    if (state.appendQueue.length > 0) return false;
    if (state.appendTransition !== null) return false;
    if (state.userEditSeq !== state.readingSession.sessionUserEditSeq) return false;
    state.text = "";
    state.textRevision += 1;
    state.overLimitChars = 0;
    state.pendingRead = null;
    state.leasePending = false;
    if (state.pendingStart === "auto") state.pendingStart = null;
    endAppendSession();           // 会话结束、队列清空、sessionEpoch++
    updateView();
    return true;
  }

  // 手动清除（D1.5 §4）：终止当前任务、失效续读、清空文本/队列/会话；
  // 不写剪贴板、不自动朗读。Reader 故障态同样可执行，故障门控保持。
  function clearAllTextAndSession(reason) {
    state.readStopGen++;          // 作废在途 acquire
    state.pendingRead = null;
    state.leasePending = false;
    state.pendingStart = null;
    if (state.currentTaskToken) {
      finishReadTask(state.currentTaskToken, reason || "manual-clear");
    } else {
      safeReaderStop("clear:no-task");   // 失败只登记故障，不阻止清除
    }
    endAppendSession();           // 无 token 情形 / 已由 finish 清理时均为幂等
    state.text = "";
    state.textRevision += 1;
    state.overLimitChars = 0;
    state.sentenceIndex = 0;
    state.sentenceCount = 0;
    state.pendingRead = null;
    state.leasePending = false;
    state.pendingStart = null;
    if (!state.readerFault) {
      state.errorKey = "";
      state.errorArg = "";
    }
    updateView();
  }

  // 迟到 acquire 的安全归还（D1.5 §3.3）：epoch 未前进、双身份匹配、无他人占用
  // 才释放；任何一项无法证明 → 不释放，仅记录证据（不误释放 C）。
  function recordLeaseStaleUnresolved(where, expectedToken, epochAtSend, res) {
    state.leaseStaleUnresolved = {
      where: where,
      taskId: expectedToken ? expectedToken.id : 0,
      expectedEpoch: epochAtSend,
      responseEpoch: (res && typeof res.epoch === "number") ? res.epoch : null,
      at: Date.now()
    };
  }

  function releaseExpectedLease(expectedToken, expectedRequestToken, res, epochAtSend, where) {
    if (!res || res.held !== true) return false;
    if (typeof res.epoch !== "number" ||
        res.epoch < epochAtSend || state.leaseEpoch !== res.epoch) {
      recordLeaseStaleUnresolved(where, expectedToken, epochAtSend, res);
      return false;
    }
    if (state.leaseOwnerToken !== expectedToken ||
        state.leaseRequestToken !== expectedRequestToken) {
      recordLeaseStaleUnresolved(where, expectedToken, epochAtSend, res);
      return false;
    }
    if (leaseInUseByOther(expectedToken)) {
      recordLeaseStaleUnresolved(where, expectedToken, epochAtSend, res);
      return false;
    }
    state.leaseHeld = true;
    releaseIfHeld();
    return true;
  }

  // 迟到 acquire 的收尾：append 走严格归属校验；其余路径保持既有语义
  function abandonStaleAcquire(isAppend, token, requestToken, res, epochAtSend, where) {
    if (isAppend) {
      releaseExpectedLease(token, requestToken, res, epochAtSend, where);
      if (state.leaseRequestToken === token) state.leaseRequestToken = null;
      return;
    }
    if (res && res.held && state.connected && !leaseInUseByOther(token)) {
      state.leaseHeld = true;
      releaseIfHeld();
    }
  }

  // 只登记故障：不碰 token、不碰 Lease、不调用 finishReadTask（终止由调用栈负责）
  function enterReaderFault(where, err) {
    var tok = state.currentTaskToken;
    var msg = String((err && err.message) || err || "");
    state.lastReaderStopError = {
      where: where, message: msg,
      taskId: tok ? tok.id : 0, at: Date.now()
    };
    if (!state.readerFault) {
      state.readerFault = {
        where: where, message: msg,
        taskId: tok ? tok.id : 0,
        phase: tok ? tok.phase : null,
        readerStateAtFault: state.readerState,
        recoveryAttempts: 0, at: Date.now()
      };
    } else {
      state.readerFault.recoveryAttempts += 1;
      state.readerFault.where = where;
      state.readerFault.message = msg;
    }
    updateView();
  }

  // 停止并确认 IDLE：仅此函数负责 stop 的异常判定（返回 true/false）
  function safeReaderStop(where) {
    try {
      reader.stop();
    } catch (e) {
      if (state.readerState !== "idle") {
        enterReaderFault(where, e);
        return false;
      }
      state.lastReaderStopError = {
        where: where, message: String((e && e.message) || e || ""),
        taskId: state.currentTaskToken ? state.currentTaskToken.id : 0, at: Date.now()
      };
      return true;                       // 实际已 idle：记录诊断，不进入故障
    }
    if (state.readerState !== "idle") {
      enterReaderFault(where, "state-not-idle:" + state.readerState);
      return false;
    }
    return true;
  }

  // 显式恢复唯一出口（仅用户动作调用；自动广播/重连/voices 不触发）
  function ensureReaderHealthy() {
    if (!state.readerFault) return true;
    if (!safeReaderStop("recovery")) return false;
    state.readerFault = null;
    if (state.errorKey === "errSpeechDown") {   // 恢复后清除故障提示，不残留错误
      state.errorKey = "";
      state.errorArg = "";
    }
    return true;
  }

  // acquire 成功后注入文本；失败不得继续 play（内部 stop 的异常只在此处理一次）
  function prepareReaderText(text, myToken) {
    try {
      reader.setText(text);
    } catch (e) {
      if (state.readerState !== "idle") {
        enterReaderFault("setText", e);
        finishReadTask(myToken, "reader-fault");
      } else {
        state.lastReaderStopError = {
          where: "setText", message: String((e && e.message) || e || ""),
          taskId: myToken ? myToken.id : 0, at: Date.now()
        };
        finishReadTask(myToken, "start-failed");
      }
      return false;
    }
    if (state.readerState !== "idle") {
      enterReaderFault("setText", "state-not-idle:" + state.readerState);
      finishReadTask(myToken, "reader-fault");
      return false;
    }
    return true;
  }

  // 起播；play 抛异常/非 idle → 故障 + 终止 B；返回 false 的既有 ERROR 回调路径不变。
  // 返回 reader.play 的同步结果（Phase 3：B 只有 true 才能提交文本/消费队列）。
  function startReaderPlay(myToken) {
    try {
      var played = reader.play(undefined, { ownerToken: myToken });
      return played === true;
    } catch (e) {
      if (state.readerState !== "idle") {
        enterReaderFault("play", e);
        finishReadTask(myToken, "reader-fault");
      } else {
        state.lastReaderStopError = {
          where: "play", message: String((e && e.message) || e || ""),
          taskId: myToken ? myToken.id : 0, at: Date.now()
        };
        finishReadTask(myToken, "start-failed");
      }
      return false;
    }
  }

  // A→B 交接失败时，仅清理确实属于 A 的 Lease 归属（不碰他人归属）
  function releasePrevOnHandoverFailure(prev) {
    if (!prev) return;
    if (state.leaseRequestToken === prev) state.leaseRequestToken = null;
    if (state.leaseOwnerToken === prev) {
      state.leaseOwnerToken = null;
      releaseIfHeld();                   // held=false → 早退零 RPC（与 finish 规则 4 同构）
    }
  }

  // 文本替换事务：Path A（可建 B）/ Path B（不能建 B）/ 不自动起播（paste/drop、timely 关）
  function applyTextReplacement(text, source) {
    if (!text) return;                                   // 无效替换（兜底）
    if (charCount(text) > limitChars()) return;          // 无效替换（兜底）
    // D1.5 §4：手动导入 / Paste / Drop / 自动替换一律清空追加队列、结束旧会话；
    // 新会话要等新 taskToken 真正建立（voices 未就绪时只有 pendingStart）。
    endAppendSession();
    var cur = state.currentTaskToken;
    var replaceReason = (source === "clipboard-auto") ? "auto-replace" : "manual-replace";
    state.text = text;
    state.textRevision += 1;
    state.overLimitChars = 0;
    var canAutoStart = (source === "clipboard-auto" || source === "manual-import") &&
      state.timelyVoice === true;
    if (canAutoStart) {
      // 新文本取代旧补读意图（与原自动交付路径一致）
      state.pendingRead = null;
      state.leasePending = false;
    }
    if (!canAutoStart) {
      // Paste/Drop 或及时语音关：终止旧任务、不自动起播、清除自动路径意图
      if (cur) finishReadTask(cur, replaceReason);
      else safeReaderStop("replace:no-task");
      state.pendingRead = null;
      state.leasePending = false;
      state.pendingStart = null;
      updateView();
      return;
    }
    var blocked = readStartBlocked();
    if (blocked === "no-voices") {
      // Path B：先终止 A（finish 规则 5 会清 auto pendingStart），再挂新起播意图
      if (cur) finishReadTask(cur, replaceReason);
      else safeReaderStop("replace:no-task");
      startRead("auto", source);
      updateView();
      return;
    }
    if (blocked) {
      // reader-fault / empty-text / over-limit：调用方已做健康与有效性校验；
      // 到这里属于防御分支——不写任务，保持现状
      updateView();
      return;
    }
    startRead("auto", source);                           // Path A：冻结交接顺序
    updateView();
  }

  // Reader meta.reason → 终止原因（§3.1 枚举）；未识别 reason 按状态兜底
  function finishReasonOf(meta) {
    var r = meta ? meta.reason : null;
    if (r === "natural") return "natural-end";
    if (r === "not-allowed") return "not-allowed";
    if (r === "empty-text" || r === "no-speech") return "start-failed";
    if (r === "error") return "reader-error";
    if (r === "stopped") return "manual-stop";            // 理论不达：stop 先清归属 → null 分支
    if (r === "interrupted" || r === "canceled") return "manual-replace";
    return meta && meta.status === ClipReader.State.IDLE ? "natural-end" : "reader-error";
  }

  // 需要 Reader 停止的终止原因：Reader 已终态的原因（natural-end/reader-error/
  // start-failed）不再 stop——不依赖 Reader 的 IDLE 回调完成应用层终止（§3.1-6）
  var FINISH_NEEDS_STOP = {
    "manual-stop": true, "manual-replace": true, "auto-replace": true,
    "timely-off": true, "lease-lost": true, "disconnect": true, "not-allowed": true,
    // Phase 3：B 已被 Reader 接受但提交校验失败 → 必须停止其发声
    "append-aborted": true,
    // Phase 4：手动清除终止当前任务；故障态下 stop 失败只登记故障
    "manual-clear": true
  };

  // 迟到获授的归还裁决（§4.3）：本 token 之外仍有任务持有 Lease、或已有活跃任务
  // 的申请在途 → 不得释放（那份 Lease 是它们需要的）；否则归还本次迟到获授。
  function leaseInUseByOther(exceptToken) {
    if (state.leaseHeld && state.leaseOwnerToken &&
        state.leaseOwnerToken !== exceptToken && state.leaseOwnerToken.active) return true;
    if (state.leaseRequestToken &&
        state.leaseRequestToken !== exceptToken && state.leaseRequestToken.active) return true;
    return false;
  }

  // §3.1 唯一应用层终止入口（幂等）：
  //   1) token 不存在/已失效 → 直接返回，无副作用；
  //   2) 非当前 token → 只失效该 token，不动当前任务的 Reader/Lease/UI；
  //   3) 当前 token → 先 active=false，再清 currentTaskToken；
  //   4) 只有该 token 确实拥有 Lease（leaseOwnerToken===token）才释放；
  //   5) 清理该任务的 pending（pendingStart 的 token 绑定在第二批 B）；
  //   6) 是否 reader.stop() 由终止原因决定，不依赖 Reader IDLE 回调；
  //   7) 整个操作幂等。
  // options：按冻结签名保留的占位参数——七条契约未定义选项语义，当前不读取、
  // 不据其改变任何行为；引入语义前须先过设计审查。
  // 注意：lease.release 的 RPC reason 沿用 Host 既有词表（voluntary 等），
  // 本函数的 reason 是应用层任务终止原因，只留在页面侧。
  function finishReadTask(token, reason, options) {
    if (!token || token.active !== true) return false;      // 1. 幂等：已失效 → 无副作用
    var wasCurrent = state.currentTaskToken === token;
    token.active = false;                                   // 3. 先失效
    if (!wasCurrent) return false;                          // 2. 旧 token：只失效
    state.currentTaskToken = null;                          // 3. 再清 current
    state.autoTask = false;                                 // §7.3 旧字段仅随当前 token 终止更新
    state.pendingRead = null;                               // 5. pending 清理（恢复意图由调用方在其后记录）
    state.leasePending = false;
    if (state.pendingStart === "auto") state.pendingStart = null;   // Q4 裁定：随任务终止清
                                    // 自动起播挂起（仅 auto；manual 不属任务态，由 Stop 清理）
    if (state.leaseRequestToken === token)
      state.leaseRequestToken = null;                       // 5. 在途申请归属随任务清理（迟到响应由代次/token 双防线作废）
    if (state.leaseOwnerToken === token) {                  // 4. 归属校验后才释放
      state.leaseOwnerToken = null;                         //    先清归属——Q5 裁定：
      releaseIfHeld();                                      //    归属清理与 RPC 解耦；held=false
    }                                                       //    时早退零 RPC，也不残留陈旧归属
    if (FINISH_NEEDS_STOP[reason])
      safeReaderStop("finish:" + reason);                   // 6. 由原因决定（失败只登记故障，不递归终止）
    // D1.5 §2.1：非自然结束一律结束会话并清空队列（natural-end 由续读转移处理）
    if (reason !== "natural-end") endAppendSession();
    return true;
  }

  // R5 就绪门（自动与手动两条路径唯一入口）：
  // 语音清单为空 → 挂起本次起播并给可见提示；onvoiceschanged 到达后
  // 经 refreshVoices 按当前语言+锁定音色解析再起播（绝不用浏览器默认语音）
  // Stage 2.3 §6.3：起播前必须取得 Lease（manual=抢占 / auto=被拒挂 pending）
  function startRead(kind, origin, playText, appendCtx) {
    var isAppend = (origin === "append");
    var readText = (playText === undefined) ? state.text : playText;
    var blocked = readStartBlocked();   // C 批：共享守卫（reader-fault 优先）
    if (blocked === "no-voices") {
      if (isAppend) { failAppendStart(appendCtx, "appendResumeFail"); return; }
      // 第二批 A 已知边界：语音清单等待阶段仅挂 pendingStart，尚不建任务
      // token → 该阶段没有 AutoLock 锁定语义、不占 Lease、不参与交接；消费
      // pendingStart 时（refreshVoices）才创建 token。pendingStart 的 token
      // 化属第二批 B——在此之前「等待语音清单」不构成受保护的任务。
      state.pendingStart = kind;
      showVoiceHint("hintVoicesPending", "list");
      return;
    }
    if (blocked) {
      if (isAppend) { failAppendStart(appendCtx, "appendResumeFail"); return; }
      return;                           // reader-fault / empty-text / over-limit
    }
    var myIntent = ++state.readIntent;
    var myStop = state.readStopGen;
    // D1.5 §2.1：非 append 的新任务启动只失效 appendTransition，不结束会话
    //（手动 Play 同会话恢复保留队列与 sessionUserEditSeq）。
    if (!isAppend && state.appendTransition) {
      state.appendTransition.active = false;
      state.appendTransition = null;
    }
    // ---- 第二批 A §2.3 交接顺序：先建 B → 指向 B → 失效 A → 作废 A 异步
    //（上方 readIntent++ 已作废）→ 停 A Reader → A 的 Lease 归属移交 → B 申请 ----
    // 不能先停 A 再建 B：Reader 同步 IDLE 回调会在交接窗口误操作未建立的任务状态
    var myToken = createTaskToken(kind, origin);
    var prevToken = state.currentTaskToken;
    state.currentTaskToken = myToken;
    // D1.5 §2.1：首个任务 token 建立时开始会话并记录用户编辑基准。
    // pendingStart（无 token）不算会话；同会话恢复（session 非 null）不重建。
    if (state.readingSession === null)
      state.readingSession = { sessionUserEditSeq: state.userEditSeq };
    if (prevToken && prevToken.active) prevToken.active = false;
    state.autoTask = (kind === "auto");   // §7.3 旧字段仅由当前 token 创建更新
    // 复审退回修正：失效 A 后立即停 A 的 Reader——任务状态与发声状态必须同步
    // 归零，否则 B 申请失败/久等时界面已无 A、A 仍在发声。reader.stop() 只清
    // Reader、不触碰 Lease：其同步 IDLE 回调 ownerToken=null → 应用层被动分支
    // 仅同步 UI（不终止 B、不释放 Lease）；Lease 释放只发生在 finishReadTask
    // 且 leaseOwnerToken===token 时，而 A 已失效 → 任何路径都放不了约
    if (prevToken && !safeReaderStop("startRead:prev")) {
      // C 批：A 的 Reader 未能确认停止 → 不申请 B 的 Lease、不 play B；
      // 终止 B 一次（reader-fault 不在 NEEDS_STOP，不会二次 stop），
      // 只清理确认属于 A 的 Lease 归属，进入故障门控。
      finishReadTask(myToken, "reader-fault");
      releasePrevOnHandoverFailure(prevToken);
      return;
    }
    if (prevToken && state.leaseHeld && state.leaseOwnerToken === prevToken) {
      state.leaseOwnerToken = myToken;    // 同会话 Lease 归属随任务移交（幂等命中由下方响应确认）
    }
    var myRequestToken = myToken;
    var myEpoch = state.leaseEpoch;
    state.leaseRequestToken = myToken;    // 在途申请归属记录
    acquireLease(kind === "manual" ? "manual" : "auto", function (res) {
      if (!isAppend && state.leaseRequestToken === myToken) state.leaseRequestToken = null;
      if (myStop !== state.readStopGen) {
        // 期间发生 Stop/断连/被抢：本次 acquire 若已获授则立即归还——
        // append 走冻结身份/epoch 校验；其他路径保持既有归属裁决
        abandonStaleAcquire(isAppend, myToken, myRequestToken, res, myEpoch, "stop");
        return;
      }
      if (myIntent !== state.readIntent) {
        // 更新的起播意图在途：Lease 留给它（同连接 acquire 幂等命中，§6.2）
        if (isAppend && state.leaseRequestToken === myToken) state.leaseRequestToken = null;
        return;
      }
      if (!isCurrentTaskToken(myToken)) {
        // §4.3：token 身份主校验（readIntent/readStopGen 只是辅助防线）：
        // 任务已被终止/替换 → 不得启动 Reader、不得改新任务的 Lease 状态
        abandonStaleAcquire(isAppend, myToken, myRequestToken, res, myEpoch, "not-current");
        return;
      }
      if (res.rpcFail || res.noConn || !res.held) {
        // 2A 修正（R1.2 L297-298 / L307-309 / 终止路径表「新起播 acquireLease 失败」
        // 行，复审批准）：acquire 失败/被拒/超时 → 终止本次 token → 解锁——绝不留下
        // 仍 active、仍锁定的 pending token。原因按任务类型（复审批准，同一类型内
        // 传输失败/连接不可用/被拒共用一个 reason）：
        //   auto   → "auto-denied"（R1.2 L308 原文）→ 终止后挂 pendingRead；
        //   manual → "manual-denied"（复审批准新增；仅页面侧终止原因，不改 Host
        //            RPC 词表、不改通道 C 既有错误反馈）
        // 两者均不入 FINISH_NEEDS_STOP（Reader 未起播，无需 stop）。
        // 顺序：先 finishReadTask（规则5会清 pendingRead/leasePending/申请归属），
        // 再按 kind 记录恢复意图——与 not-allowed 路径同构。
        finishReadTask(myToken, kind === "auto" ? "auto-denied" : "manual-denied");
        if (isAppend) {
          // D1.5 §3.2：B 不进入 pendingRead/pendingStart 隐式重试
          state.errorKey = "appendResumeFail";
          state.errorArg = "";
          updateView();
          return;
        }
        if (kind === "auto") {
          // 恢复意图由 pendingRead 单独承载（等待期无 token、无锁，L308「无锁、
          // 无令牌」；唤醒后 startRead 新建 token）。不重挂 leasePending——该字段
          // 全仓无读取方，resumePendingRead 只读 pendingRead（复审裁定：不制造
          // 「仍在申请 Lease」的假状态）
          state.pendingRead = { revision: state.textRevision };
          state.leasePending = false;
        } else {
          // manual 理论必得（含则为异常）→ 通道 C"另一页面正在朗读"（§6.3）
          state.errorKey = "errLeaseBusy";
          state.errorArg = "";
        }
        updateView();
        return;
      }
      // 获授：先跑 setText（其内部 stop → 此时 held=false → 不会误释放刚拿到的
      // Lease），再标记持有、起播；归属记录先于任何 Reader 回调
      if (state.leaseRequestToken === myToken) state.leaseRequestToken = null;
      state.leaseHeld = false;
      state.leasePending = false;
      state.leaseOwnerToken = myToken;
      // Phase 3：play 前最终校验候选 id / transition / sessionEpoch / 任务归属
      if (isAppend) {
        var appendPreOk = !!(appendCtx && transitionValid(appendCtx.t) &&
          state.appendQueue.length > 0 &&
          state.appendQueue[0].id === appendCtx.candidate.id);
        if (!appendPreOk) {
          state.leaseHeld = true;
          releaseIfHeld();
          finishReadTask(myToken, "append-aborted");
          if (appendCtx && state.appendTransition === appendCtx.t) endAppendSession();
          state.errorKey = "appendResumeFail";
          state.errorArg = "";
          updateView();
          return;
        }
      }
      if (!prepareReaderText(readText, myToken)) {
        // setText 失败：不得继续 play。prepare 已按实际状态终止 token；
        // 本次 acquire 已获授但尚未标记 held → 补一次归还，避免 Host 侧泄漏。
        state.leaseHeld = true;
        releaseIfHeld();
        if (isAppend) {
          state.errorKey = "appendResumeFail";
          state.errorArg = "";
          updateView();
        }
        return;
      }
      if (!reader.sentences.length) {
        state.leaseHeld = true;
        releaseIfHeld();               // 空句子（纯空白）→ 不占约
        finishReadTask(myToken, "start-failed");   // 起播失败必须终止 token（不遗留锁定）
        if (isAppend) {
          state.errorKey = "appendResumeFail";
          state.errorArg = "";
          updateView();
        }
        return;
      }
      state.leaseHeld = true;
      var appendOwnedBeforePlay = !!(isAppend && appendCtx &&
        state.appendTransition === appendCtx.t &&
        state.sessionEpoch === appendCtx.t.epoch);
      var played = startReaderPlay(myToken);   // C 批：play 异常/非 idle → 故障 + 终止 B
      if (isAppend) {
        // Phase 3：只有 play 同步 true 才提交 B 文本/消费队首；否则终止会话、不重试
        if (played !== true) {
          if (isCurrentTaskToken(myToken)) finishReadTask(myToken, "append-aborted");
          if (appendOwnedBeforePlay) {
            if (state.appendTransition === appendCtx.t) endAppendSession();
            state.errorKey = "appendResumeFail";
            state.errorArg = "";
            updateView();
          }
          return;
        }
        commitAppendCandidate(appendCtx, myToken);
      }
    });
  }

  // §4.2 补读条件（全部满足才补读；读取当前 state.text，revision 相等即该版本文本）
  // §6.3 F4：任一校验失败 → 丢弃 pending（含 Lease 挂起标志）
  function resumePendingRead() {
    if (!state.pendingRead) return;
    if (state.timelyVoice !== true ||
        state.pendingRead.revision !== state.textRevision ||
        !state.text) {
      state.pendingRead = null;
      state.leasePending = false;
      return;
    }
    state.pendingRead = null;
    state.leasePending = false;
    startRead("auto");
  }

  // ---------------------------------------------------------------
  // Stage 2+ §6：页面侧唯一净化入口 processIncomingText（同步，四入口汇合）
  //   raw → 阶段一 256KB UTF-8 字节闸（D1）→ 阶段二净化（D11/D12/D15）
  //   → 阶段三 candidate 长度闸（D29：prefix/suffix 合成与检查都在本函数内，
  //   长度判断绝不散落各入口）
  //   成功：{ ok:true, text, candidate }——text 为净化结果（写入 state.text
  //   的值），candidate = prefix + text + suffix（粘贴/拖放直接写入 textarea）
  //   失败：{ ok:false, reason }——reason 四值封闭集合（D28）：
  //     raw-too-big / normalize-failed / too-long / empty-after-normalize
  //   超限类失败附 chars（码点数）供调用处置位 overLimitChars（§6.6.1）
  //   只净化、不交付：写 state.text / textRevision / 反馈行仍由各入口既有
  //   交付逻辑完成；Host 双闸原样保留（D2），Host 不净化不回改。
  // ---------------------------------------------------------------
  var RAW_MAX_BYTES = 256 * 1024;   // D1：页面侧 raw 闸 = 256KB UTF-8 字节

  function processIncomingText(raw, opts) {
    var strip = !!(opts && opts.stripMarkdown);
    var urls = !!(opts && opts.stripUrls);
    var prefix = (opts && typeof opts.prefix === "string") ? opts.prefix : "";
    var suffix = (opts && typeof opts.suffix === "string") ? opts.suffix : "";
    // 阶段一（D1）：UTF-8 字节闸，拒绝不截断（TextEncoder 与 Host utf8 同口径）；
    // 构造失败 → fail-closed 按净化失败拒绝（D12 精神，绝不放行未过闸输入）
    var bytes;
    try {
      bytes = new TextEncoder().encode(raw).length;
    } catch (e) {
      return { ok: false, reason: "normalize-failed" };
    }
    if (bytes > RAW_MAX_BYTES)
      return { ok: false, reason: "raw-too-big", chars: charCount(prefix + raw + suffix) };
    // 阶段二（D11/D12）：同步纯函数；任何异常 → 拒绝本次、绝不交付半净化
    var text;
    try {
      text = window.ClipNormalize.normalize(raw, {
        stripMarkdown: strip, stripUrls: urls
      });
    } catch (e) {
      return { ok: false, reason: "normalize-failed" };
    }
    // D16：净化后全空白 → 拒绝本次、保留旧文本
    if (text.trim() === "")
      return { ok: false, reason: "empty-after-normalize" };
    // 阶段三（D29）：candidate 在入口内合成并检查（码点计数，与 Stage 2 计量同口径）
    var candidate = prefix + text + suffix;
    var n = charCount(candidate);
    if (n > limitChars()) {
      // 「已超限降限放行编辑」的修正路径保留（§5）：文本此前已超限（上限被
      // 调小的降限场景）→ 放行编辑，否则超限文本无法修正；该判断只在本入口内
      if (charCount(state.text) <= limitChars())
        return { ok: false, reason: "too-long", chars: n };
    }
    return { ok: true, text: text, candidate: candidate };
  }

  // §6.6/D18：净化失败时 clipboard.changed 两分支的处置。reason → import.js
  // 反馈 reason 的映射只发生在本边界（D28），页面诊断与导入反馈两层各自清晰。
  function handleIncomingFail(r, manualRid) {
    var over = (r.reason === "too-long" || r.reason === "raw-too-big");
    if (manualRid !== null && manualRid !== undefined) {
      // 手动导入：失败必须结束 requestId（D18），否则反馈行永久停在「导入中…」、
      // 协议层出现悬空请求；raw-too-big → too-long 映射仅此处（复用既有文案）
      var reason = (r.reason === "raw-too-big") ? "too-long" : r.reason;
      if (over && typeof r.chars === "number") state.overLimitChars = r.chars;
      imp.onResponse(manualRid, { ok: false, reason: reason });
      updateView();
      return;
    }
    // 自动广播（无 requestId）：不写反馈行（反馈行是手动导入语义）
    if (over) {
      // 超限 → 状态栏超限态（与现状 Host tooLong 行为同层）
      if (typeof r.chars === "number") state.overLimitChars = r.chars;
      updateView();
      return;
    }
    // 净化异常/净化后为空（D12）：保留旧文本 + testMode 记录（S12 断言用）。
    // 产品模式 Host 拒绝 test.event → promise reject，catch 静默吞掉。
    if (window.ClipRPC)
      ClipRPC.call("test.event", { reason: r.reason, where: "clipboard.changed" })
        .catch(function () {});
  }

  // ---------------------------------------------------------------
  // Stage 2.3 §4.1：显式导入触发（按钮与 Ctrl+Shift+V 完全同路）
  //   clip.read{requestId} → 响应只含状态；文本只经定向 clipboard.changed
  //   事件进入页面（单一路径不变，§4.2）；3s 超时 → 通道 B"未连接"（§10.3）
  // ---------------------------------------------------------------
  function triggerImport() {
    if (!imp) return;
    var req = imp.trigger();          // 反馈行 → "导入中…"（不提前报成功）
    updateView();
    if (!window.ClipRPC) {
      imp.onResponse(req.requestId, { ok: false, reason: "no-connection" });
      updateView();
      return;
    }
    ClipRPC.call("clip.read", { requestId: req.requestId }, 3000).then(
      function (res) {
        if (!imp) return;
        // 超限拒绝（2026-12 需求）：Host 上报实际字符数 → 状态栏超限态；
        // 文本不经交付事件，state.text 原样保留
        if (res && res.ok === false && res.reason === "too-long" &&
            typeof res.chars === "number") {
          state.overLimitChars = res.chars;
        }
        imp.onResponse(req.requestId, res);   // ok:true → 等待交付；ok:false → 失败文案
        updateView();
      },
      function () {
        if (!imp) return;
        imp.onRpcTimeout(req.requestId);      // 超时/连接中断 → "导入失败：未连接 Host"
        updateView();
      });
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
      if (!state.text || textOverLimit()) return;   // 空文本 / 文本超限 → 不起播
      if (!ensureReaderHealthy()) {                 // C 批：故障未恢复 → 不起播
        state.errorKey = "errSpeechDown";
        state.errorArg = "";
        updateView();
        return;
      }
      state.pendingRead = null;   // 手动朗读覆盖补读语义（§4.1-4）：文本已被读，旧 pending 作废
      state.leasePending = false;
      startRead("manual");
    } else if (action === "pause") {
      reader.pause();
    } else if (action === "resume") {
      reader.resume();
    } else if (action === "stop") {
      if (state.readerFault && !ensureReaderHealthy()) {
        // C 批：故障未解除前不伪装停止成功；再次点击 Stop 仍是恢复尝试
        updateView();
        return;
      }
      state.readStopGen++;        // 作废在途 acquire（§6.3：Stop → 取消 pending + 归还 Lease）
      // 第二批 B（Q1/Q2，D2 裁定无条件清理）：Stop 是「停止朗读 + 取消待启动」的
      // 语义入口——pendingRead / leasePending / pendingStart（含 "manual"，修复
      // Stop 后清单就绪仍被 refreshVoices 起播的泄漏）一律清除，token 分支也清。
      state.pendingRead = null;
      state.leasePending = false;
      state.pendingStart = null;
      // D1.5 §4：Stop 立即结束会话、清空追加队列（不触发 clearAfterRead，文本保留）
      endAppendSession();
      // 第二批 A：终止走唯一入口（按 leaseOwnerToken 归属释放 + 按原因停 Reader），
      // 不依赖 Reader 的 IDLE 回调完成应用层终止
      if (state.currentTaskToken) finishReadTask(state.currentTaskToken, "manual-stop");
      else safeReaderStop("stop:no-task");   // 无 token 兜底（失败只登记故障）
    } else if (action === "clear") {
      clearAllTextAndSession("manual-clear");
    } else if (action === "import") {
      triggerImport();
    } else if (action === "uilang") {
      toggleUiLang();
    } else if (action === "settings") {
      openSettings();
    } else if (action === "settings-save") {
      saveSettings();
    } else if (action === "settings-cancel") {
      cancelSettings();
    }
  }

  // 界面语言切换（标题旁按钮）：重建骨架 + 持久化到 config（合并式写入）
  function toggleUiLang() {
    if (settingsDraft) return;   // 设置事务打开期间不切换整页语言
    state.uiLang = (state.uiLang === "en") ? "zh" : "en";
    if (window.ClipRPC)
      ClipRPC.call("config.set", { uiLang: uiLangToConfig(state.uiLang) }).catch(function () {});
    applyUiLang();
  }

  // 按当前语言重建界面并同步全部动态控件状态（切换是显式用户操作，允许重建）
  function applyUiLang() {
    buildSkeleton();
    var inp = document.getElementById("inpRate");
    if (inp) inp.value = String(state.rate);
    var rv = document.getElementById("rateVal");
    if (rv) rv.textContent = state.rate.toFixed(1) + "x";
    setLangRadio(state.lang);
    refreshVoices();     // 重建语音下拉（含提示按新语言重渲染）
    updateView();
  }

  // §4.1 手势优先级：单一委托处理器按事件目标显式分支，
  // 不依赖多个监听器的偶然执行顺序——
  //   1) Stop > 2) 关闭开关(change) > 3) 唤醒+补读 > 4) 手动朗读独立分支
  document.addEventListener("click", function (e) {
    var el = e.target;
    var act = null;
    var inTimely = false;
    var preset = null;
    var textOpt = null;
    var settingKey = null;
    var draftLabelFor = null;
    while (el && el !== document.body) {
      if (el.getAttribute) {
        var a = el.getAttribute("data-action");
        if (a) { act = a; break; }
        if (el.getAttribute("data-timely")) { inTimely = true; break; }
        var ds = el.getAttribute("data-setting");
        if (ds) { settingKey = ds; break; }
        var to = el.getAttribute("data-textopt");
        if (to) { textOpt = to; break; }
        var pv = el.getAttribute("data-preset");
        if (pv) { preset = pv; break; }
        // 记录关联到 draft 控件的 label（label 文本点击需延迟到原生激活后的 input click）
        if (el.tagName === "LABEL" && el.htmlFor) {
          var ctl = document.getElementById(el.htmlFor);
          if (ctl && ctl.getAttribute && ctl.getAttribute("data-setting"))
            draftLabelFor = el.htmlFor;
        }
      }
      el = el.parentNode;
    }

    // 设置浮层：点击遮罩（非对话框内容）→ 取消并丢弃改动
    if (!act && !preset && !inTimely &&
        e.target && e.target.id === "settingsOverlay") {
      cancelSettings();
      return;
    }

    // 快捷值：回填数字输入 + 滑杆 + 重算 ETA（不直接保存）
    if (preset) {
      var pvNum = parseMaxChars(preset);
      if (pvNum) {
        var errEl = document.getElementById("settingsErr");
        if (errEl) errEl.textContent = "";
        syncSettingsControls(pvNum);
      }
      return;
    }

    // 1. Stop：停止朗读 + 清 pendingRead + 不补读（点击本身仍是手势 → 唤醒）
    if (act === "stop") {
      state.pendingRead = null;
      state.leasePending = false;
      if (state.pendingStart === "auto") state.pendingStart = null;
      onAction("stop");
      wake();
      return;
    }

    // 2. 及时语音开关行：切换语义交给 change 事件（单次、以 checked 为准）；
    //    点击本身是手势，但此处不补读（避免"关"之前抢跑朗读）
    if (inTimely) {
      // 修复（实测 phase trace）：updateView 会用 state 回写 checked，而 change
      // 事件在 click 派发完之后才触发——若此处直接 wake()，原生刚切换好的
      // checked 会被打回旧值（click-capture=true → click-bubble=false →
      // change=false），开关永远无法打开。先按 DOM 当前 checked 提交 state，
      // 渲染即与原生一致，change 随后以同值触发正式提交（config.set + 补读）。
      var chkNow = document.getElementById("chkTimely");
      if (chkNow) state.timelyVoice = (chkNow.checked === true);
      wake();
      return;
    }

    // 2b. 主窗口「文本自动处理」五开关：同 timely 的 click→change 时序——
    //     先按原生 checked 提交 state，避免 wake/updateView 把勾选打回旧值；
    //     持久化由随后触发的 change 分支统一完成（单次 config.set）。
    if (textOpt) {
      if (settingsDraft) return;   // R-C8：事务期间不产生新操作（控件亦为 disabled）
      if (el && typeof el.checked === "boolean") {
        // UI-2C：先留存点击前的五开关快照——change 分支据此计算
        // affectedFields（含被联动关闭的字段），不把未变化字段计入。
        // 快照与字段绑定（最新一次点击覆盖旧快照），change 只消费同字段快照。
        optClickSnapshot = optionSnapshot();
        optClickSnapshotField = textOpt;
        state[textOpt] = (el.checked === true);
        textOptionTouched[textOpt] = true;
        applySwitchExclusion(textOpt, state[textOpt]);
      }
      wake();
      return;
    }

    // 2c. 设置弹窗 draft 控件：click 时 native checked 已更新——
    //     先同步 settingsDraft，再 wake/updateView，避免旧 draft 回写 checked。
    //     change 随后以同值触发，幂等，不保存也不改运行时 state。
    if (settingKey) {
      if (!settingsDraft || settingsSaving) return;
      if (el && typeof el.checked === "boolean") {
        if (settingKey === "clearAfterRead")
          settingsDraft.clearAfterRead = el.checked === true;
      }
      wake();
      return;
    }

    // 4. 手动朗读：独立分支，直接朗读当前文本（覆盖补读语义；OFF 下同样可用）
    if (act === "play") {
      wake();
      onAction("play");
      return;
    }

    // 2d. 设置 label：仅当 for 指向 data-setting 控件时，不提前 updateView；
    //     让原生 label 激活触发 input click，再由 2c 同步 draft。
    if (!act && !preset && !inTimely && !textOpt && !settingKey && draftLabelFor)
      return;

    // 3. 其他有效页面手势（空白区、暂停、音色/语言/语速控件等）：唤醒 + 按 §4.2 补读
    if (act) onAction(act);
    wake();
    resumePendingRead();
  });

  // Stage 2.3 §4.1/§17：热键 Ctrl+Shift+V（第一版固定，不进 config/D5）。
  // 作用域 = 仅本窗口聚焦时生效（keydown 只在页面聚焦时到达，他处按键无感，T8-①）；
  // preventDefault 阻止 Chromium 把它解释成"粘贴为纯文本"等原生行为（§5.2/E18）——
  // 这不是模拟 Ctrl+V，不违 B1（零合成按键）。触发与按钮完全同路。
  window.addEventListener("keydown", function (e) {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
    if (e.key !== "v" && e.key !== "V" && e.code !== "KeyV") return;
    e.preventDefault();
    triggerImport();
    // keydown 是可信手势 → 尝试激活（§7：异步往返后 speak 是否放行属实测，
    // not-allowed → DORMANT + pendingRead 降级保底不变）
    wake();
    resumePendingRead();
  });

  // 设置浮层：Esc 关闭（与取消等价，丢弃改动）
  window.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" && e.key !== "Esc") return;
    var ov = document.getElementById("settingsOverlay");
    if (ov && ov.classList.contains("open")) { e.preventDefault(); cancelSettings(); }
  });

  // 与 input 事件同一的状态同步函数（Stage 2+ §6.2 方案 A：程序赋值 ta.value
  // 不触发原生 input 事件，必须显式调用本函数——同一实现、绝不复制第二份逻辑，
  // 避免两套输入处理随演化分叉）：state.text / textRevision++ / 字符计数
  //（updateView 内）/ 超限态清零。
  function commitText(value) {
    state.userEditSeq += 1;   // D1.5 §2.2：仅用户主动编辑递增（追加写入不经过本函数）
    var wasOver = state.overLimitChars > 0;
    state.overLimitChars = 0;   // 正常提交 → 解除历史超限提示
    // B6/G2：权威新文本为空 → 旧 auto 起播意图失效（manual 保留）。
    // 判空与 startRead 的 !state.text 同口径；不改变下方 updateView 触发条件。
    if (!value && state.pendingStart === "auto") state.pendingStart = null;
    if (state.text !== value) {
      state.text = value;
      state.textRevision++;
      updateView();   // 空文本 → btnPlay 禁用；value 相等 → 光标不跳
    } else if (wasOver) {
      updateView();   // 值未变但超限态在 → 仅刷新状态栏
    }
  }

  document.addEventListener("input", function (e) {
    // Stage 2.3 §5.1：手动编辑 → state.text / textRevision++（绝不动
    // readerTaskRevision——编辑不中断在飞朗读；编辑不触发自动朗读）
    if (e.target && e.target.id === "requestText") {
      // 超限输入（拖放等绕过 paste 的路径）→ 拒绝本次输入、回滚原 state.text，
      // 绝不截断、绝不保留半截内容；状态栏转超限态（显示被拒内容的实际长度）。
      // 例外：文本此前已超限（上限被调小的降限场景）→ 允许继续编辑，
      // 否则用户只能删除无法修正（§2.5：编辑回限内即恢复）。
      var n = charCount(e.target.value);
      var lim = limitChars();
      var alreadyOver = charCount(state.text) > lim;
      if (n > lim && !alreadyOver) {
        e.target.value = state.text || "";
        state.overLimitChars = n;
        updateView();
        return;
      }
      commitText(e.target.value);   // 与粘贴/拖放共用同一状态同步函数
      return;
    }
    if (e.target && e.target.id === "inpRate") {
      var r = parseFloat(e.target.value);
      if (r >= 0.5 && r <= 2.0) {
        state.rate = r;
        reader.setRate(r);
        document.getElementById("rateVal").textContent = r.toFixed(1) + "x";
        saveConfig();
      }
      return;
    }
    // 设置对话框（§2.6 联动 1）：数字输入 ⇄ 滑杆同步 + ETA 立即重算
    if (e.target && e.target.id === "inpMaxChars") {
      var errS = document.getElementById("settingsErr");
      var rawS = String(e.target.value);
      var vS = parseMaxChars(rawS);
      if (errS)
        errS.textContent = (rawS.trim() !== "" && !vS) ? t("invalidNumber") : "";
      if (vS) syncSettingsControls(vS, "inp");   // 非法值：保留上次 ETA（保存时拦截）
      return;
    }
    if (e.target && e.target.id === "rngMaxChars") {
      var vR = parseMaxChars(e.target.value);
      if (vR) syncSettingsControls(vR, "rng");
      return;
    }
  });

  // ---------------------------------------------------------------
  // Stage 2+ §6.2：paste 方案 A（D19/D20）与 drop（D14/D26/D27）共用的
  // 选区替换管线——统一入口净化（candidate 合成与阶段三检查都在入口内，D29）
  // → 程序写入 + 恢复光标 → 显式调用与 input 同一的 commitText（同一实现）
  // ---------------------------------------------------------------
  function insertFromIncoming(ta, raw, source) {
    // C 批：Reader 故障未恢复前不得改写文本（避免“新文本 + 旧朗读”）
    if (!ensureReaderHealthy()) {
      state.errorKey = "errSpeechDown";
      state.errorArg = "";
      updateView();
      return { ok: false, reason: "reader-fault" };
    }
    var prefix = ta.value.slice(0, ta.selectionStart);
    var suffix = ta.value.slice(ta.selectionEnd);
    var r = processIncomingText(raw, {
      stripMarkdown: state.stripMarkdown, stripUrls: state.stripUrls,
      prefix: prefix, suffix: suffix
    });
    if (!r.ok) {
      // 失败 → 什么都不写（原子性，§6.5）；超限 → overLimitChars 置位 +
      // updateView（沿现状超限反馈），旧文本保留
      if (r.reason === "too-long" || r.reason === "raw-too-big") {
        if (typeof r.chars === "number") state.overLimitChars = r.chars;
        updateView();
      }
      return r;
    }
    // 无意义替换：净化结果与当前权威文本相同 → 不改文本、不终止任务、不 stop
    if (r.candidate === state.text) return r;
    ta.value = r.candidate;                 // 按选区替换写入（D26，非追加）
    // 光标落在净化后插入文本之后（selectionStart 与 slice 同为 UTF-16 下标）
    ta.selectionStart = ta.selectionEnd = prefix.length + r.text.length;
    // C 批：写入成功后走替换事务（Q1：终止旧任务 + stop，不自动起播）
    applyTextReplacement(r.candidate, source || "manual-paste");
    return r;
  }

  // 超限粘贴（2026-12 需求 + Stage 2+ 方案 A，D19）：恒拦截 → 事件内读取
  // clipboardData（不触碰系统剪贴板——铁律：绝不写系统剪贴板）→ 统一入口净化
  // → 程序按选区插入。原文不先进入编辑框（无「原文短暂可见」窗口）。
  document.addEventListener("paste", function (e) {
    var ta = e.target;
    if (!ta || ta.id !== "requestText") return;
    e.preventDefault();                     // 方案 A：恒拦截（D19）
    var pasted = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
    insertFromIncoming(ta, pasted, "manual-paste");
  });

  // Stage 2+ §6.2 Drop（D14/D27）：dragover 不 preventDefault 则浏览器不触发
  // drop 事件；drop 无条件 preventDefault（防浏览器打开文件/导航到文件内容）
  document.addEventListener("dragover", function (e) {
    var ta = e.target;
    if (!ta || ta.id !== "requestText") return;
    e.preventDefault();
  });

  // D27 文件判定：files 非空，或 types 含 "Files"（文件 flavor 判定先于文本判定）
  function dropHasFiles(dt) {
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    var types = dt.types;
    if (!types) return false;
    for (var i = 0; i < types.length; i++) if (types[i] === "Files") return true;
    return false;
  }

  document.addEventListener("drop", function (e) {
    var ta = e.target;
    if (!ta || ta.id !== "requestText") return;
    e.preventDefault();                     // 无条件：所有分支都阻止默认行为
    var dt = e.dataTransfer;
    // 分支1（D27 文件判定优先）：存在文件数据 → 本期拒绝、不进净化管线、
    // 不修改文本——防文件路径/文件名等文本表示被误当朗读内容
    if (dropHasFiles(dt)) return;
    var dropped = (dt && dt.getData("text/plain")) || "";
    if (dropped === "") return;             // 分支3：无文件且无文本 → 拒绝
    insertFromIncoming(ta, dropped, "manual-drop");   // 分支2：同 paste 管线（D26 选区替换）
  });

  document.addEventListener("change", function (e) {
    var t = e.target;
    if (!t) return;

    // 设置弹窗 draft 控件（UI-1：clearAfterRead；UI-2 再扩展其他设置）
    var setKey = t.getAttribute ? t.getAttribute("data-setting") : null;
    if (setKey) {
      if (!settingsDraft || settingsSaving) return;
      if (setKey === "clearAfterRead") {
        settingsDraft.clearAfterRead = t.checked === true;
      } else if (setKey === "uiLang") {
        settingsDraft.uiLang = configToUiLang(t.value);
        settingsDraft.uiLangDirty = true;
      } else {
        return;
      }
      updateView();
      return;
    }

    // Stage 2.x / UI-2C：主窗口「文本自动处理」开关（事务化提交，R-C1/R-C2；
    // clearAfterRead 已改为设置弹窗 draft 控件）
    var optKey = t.getAttribute ? t.getAttribute("data-textopt") : null;
    if (optKey === "autoImport" || optKey === "stripMarkdown" ||
        optKey === "stripUrls" || optKey === "autoLock" ||
        optKey === "autoAppend") {
      if (settingsDraft) { updateView(); return; }   // R-C8：事务期间忽略开关变更
      // 只消费同字段的点击快照；异常路径留下的旧快照一律丢弃并现场取
      var optBefore = (optClickSnapshot && optClickSnapshotField === optKey)
        ? optClickSnapshot : optionSnapshot();
      optClickSnapshot = null;
      optClickSnapshotField = "";
      commitOptionChange(optKey, t.checked === true, optBefore);
      return;
    }

    // 及时语音开关（§4.1 同级分支：OFF→ON 从头朗读；ON→OFF 停自动路径+清 pending）
    if (t.id === "chkTimely") {
      var on = (t.checked === true);
      state.timelyVoice = on;
      saveTimely();
      if (on) {
        // 点击即手势（click 分支已 wake）：从头朗读当前非空文本（D4）
        state.pendingRead = null;
        state.leasePending = false;
        if (state.text) startRead("auto");
      } else {
        // 及时语音 ON→OFF（第二批 B / R1.2 L334）：① 首先终止当前任务 token
        //（三阶段任一；timely-off ∈ NEEDS_STOP → 停 Reader 在 finish 内完成）；
        // ② 再做自动路径清理（token 情形由 finish 规则5 承担，此处覆盖无 token
        // 情形，幂等）；state.autoLock 全程不碰（裁定：不修改 autoLock）。
        if (state.currentTaskToken) finishReadTask(state.currentTaskToken, "timely-off");
        else safeReaderStop("timely-off:no-task");   // 无 token 兜底（失败只登记故障）
        state.readStopGen++;
        state.pendingRead = null;
        state.leasePending = false;
        if (state.pendingStart === "auto") state.pendingStart = null;
        state.autoTask = false;
        // D1.5 §4：及时语音关闭属于非自然终止 → 结束会话、清空队列
        endAppendSession();
      }
      updateView();
      return;
    }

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
      document.getElementById("errorBar").textContent = t("rpcFail");
      return;
    }

    ClipRPC.onStateChange(function (s) {
      var wasConnected = state.connected;
      state.connState = s;                              // §9.1 通道 A 三态原始值
      state.connected = (s === ClipRPC.State.CONNECTED);
      // §10.2 断连行（WS onclose 即触发，不等 Host 事件）：先终止当前任务（第二批
      // B / R1.2 L324）→ 作废在途 acquire → 兜底 stop；缓存 epoch 不得用于恢复
      // 朗读——重连后必须重新 acquire（§11.4/T25）。pendingRead 保留（Q3 裁定：
      // denial-wait 的恢复意图，非执行中任务；重连经 Lease 重新申请，不自动恢复）。
      if (wasConnected && !state.connected) {
        state.leaseHeld = false;     // ⓪ socket 已死：不发 release（Host 断连钩子撤销）；
                                     //    先清 held → finish 内 releaseIfHeld 必然早退，零 RPC
        var hadTask = !!state.currentTaskToken;   // 入口捕获：finishReadTask 会清空
                                     //    currentTaskToken，终止后再判断会双重 stop
        if (hadTask)
          finishReadTask(state.currentTaskToken, "disconnect");   // ① 先失效 token
        state.readStopGen++;         // ② 作废在途 acquire（L324 顺序）
        if (!hadTask)
          safeReaderStop("disconnect:no-task");   // ③ 仅无任务时兜底停（失败只登记故障）
        state.leaseOwnerToken = null; // ④ 出口保证：归属无条件清零（含无 token 情形）
        // B6/G1：断连结束本次连接生命周期——auto 起播意图不得跨重连存活；
        // manual 为用户显式意图，暂保留（B6 裁定）。
        if (state.pendingStart === "auto") state.pendingStart = null;
        // D1.5 §4：断连属于异常终止 → 结束会话、清空追加队列
        endAppendSession();
      }
      updateView();
      if (state.connected) {
        // Stage 2.3 §4.2 裁定 3/§11.4：身份与确认位 sync——pageId 随首次连接
        // 绑定（F6，此后不得切换）；lastEventSeq 让 Host 确认已交付、补发未确认
        // 的 pendingDelivery（补发走 clipboard.changed 事件通道，sync 载荷仍不带文本）。
        // rpc.js 的裸 sync 仍先/并行发出（快照），本调用只补扩展字段。
        ClipRPC.call("sync", { pageId: state.pageId, lastEventSeq: state.lastEventSeq })
          .then(function (res) {
            // §6.2/T17 Lease 对账：epoch 与 Host 对齐；非 owner 却在读 → 停止。
            // 对账只修正归属，绝不触发朗读（重连后零朗读提交，冻结规则 7）
            var lg = res && res.lease;
            if (!lg) return;
            if (typeof lg.epoch === "number" && lg.epoch >= state.leaseEpoch)
              state.leaseEpoch = lg.epoch;
            if (lg.self === false && (state.leaseHeld ||
                state.readerState === "playing" || state.readerState === "paused")) {
              loseLease("errLeaseLost");
            }
          })
          .catch(function () {});
        // UI-2C R-C9-1：发起即分配快照序号，响应按该序号门控 confirmed 记账
        var optionGetSeq = ++optionGlobalSeq;
        ClipRPC.call("config.get").then(function (cfg) {
          // R-C9-1/R-C9-3：confirmed 记账只受 gseq 门控，不受 textOptionTouched 影响
          for (var oi = 0; oi < OPTION_FIELDS.length; oi++) {
            var of = OPTION_FIELDS[oi];
            if (optionLatest[of] > optionGetSeq) continue;   // 字段有更新操作 → 不更新
            var ov = optionFromResponse(of, cfg);
            if (ov !== null) optionConfirmed[of] = ov;
          }
          if (cfg && typeof cfg.rate === "number" && cfg.rate >= 0.5 && cfg.rate <= 2.0) {
            state.rate = cfg.rate;
            reader.setRate(cfg.rate);
            var inp = document.getElementById("inpRate");
            if (inp) inp.value = String(cfg.rate);
            document.getElementById("rateVal").textContent = cfg.rate.toFixed(1) + "x";
          }
          if (cfg && cfg.voiceURI) state.voiceURI = cfg.voiceURI;
          // §3/E7：timelyVoice 严格恢复——仅字面 true 才开；
          // 新安装/无字段/config.get 失败一律默认 false（opt-in，手动朗读不受影响）
          state.timelyVoice = !!(cfg && cfg.timelyVoice === true);
          // 界面语言：配置层规范值 "zh-CN"/"en"，兼容旧值 "zh"；未知 → 中文
          if (cfg && typeof cfg.uiLang === "string")
            state.uiLang = configToUiLang(cfg.uiLang);
          // 单次输入上限：整数且在 [1000,50000] 才采纳（与 host 严格恢复同口径），
          // 否则保持兜底默认 20000——页面分母恒等于 config.get 返回值（验收 #3）
          if (cfg && typeof cfg.maxInputChars === "number" &&
              Math.floor(cfg.maxInputChars) === cfg.maxInputChars &&
              cfg.maxInputChars >= 1000 && cfg.maxInputChars <= 50000)
            state.maxInputChars = cfg.maxInputChars;
          // 自动导入开关：仅字面 false 关闭；缺失/类型不符/config.get 失败 → 默认开。
          // 用户在本次 config.get 发出后已操作过的字段保持用户选择（防竞态回滚），
          // 其余字段仍严格恢复。
          if (!textOptionTouched.autoImport && cfg && typeof cfg.autoImport === "boolean")
            state.autoImport = cfg.autoImport;
          // Stage 2.x 文本过滤：严格恢复——仅字面 true 开启；缺失/类型不符/失败 → false
          if (!textOptionTouched.stripMarkdown)
            state.stripMarkdown = !!(cfg && cfg.stripMarkdown === true);
          if (!textOptionTouched.stripUrls)
            state.stripUrls = !!(cfg && cfg.stripUrls === true);
          // Stage 2.x autoLock：严格恢复——仅字面 true 开启；缺失/类型不符/失败 → false
          if (!textOptionTouched.autoLock)
            state.autoLock = !!(cfg && cfg.autoLock === true);
          // Stage 2.x autoAppend / clearAfterRead：严格恢复——仅字面 true 开启
          if (!textOptionTouched.autoAppend)
            state.autoAppend = !!(cfg && cfg.autoAppend === true);
          if (!textOptionTouched.clearAfterRead)
            state.clearAfterRead = !!(cfg && cfg.clearAfterRead === true);
          // 互斥归正：两者同为 true 时，尊重用户刚操作的字段；否则 autoLock 优先
          if (state.autoLock && state.autoAppend) {
            if (textOptionTouched.autoAppend && !textOptionTouched.autoLock)
              state.autoLock = false;
            else
              state.autoAppend = false;
          }
          // 与 state 采纳同口径修正 confirmed（防御 Host 返回未归正的组合）
          if (optionConfirmed.autoLock === true && optionConfirmed.autoAppend === true) {
            if (textOptionTouched.autoAppend && !textOptionTouched.autoLock)
              optionConfirmed.autoLock = false;
            else
              optionConfirmed.autoAppend = false;
          }
        }).catch(function () {}).then(function () {
          // 无论成败都标记配置已加载，解锁语言推导（E7：失败则按默认中文）
          state.configLoaded = true;
          if (!settingsDraft && state.uiLang !== state.uiLangBuilt) applyUiLang();   // 恢复语言时重建骨架；设置事务打开期间延后
          refreshVoices();
          updateView();   // 同步开关视觉（含 ON·待唤醒提示）
        });
        refreshVoices();
      }
    });

    // Stage 2.3 §4.2：clipboard.changed = clip.read 成功后的定向交付（含 sync
    // 对账补发）。Host 不做内容抑制（裁定 2）；顺序与内容权威全在页面：
    //   - importOrder 隔离：只有"最新触发"的交付可改文本/反馈行，迟到的只记账（裁定 4）
    //   - 内容比较：相同 → 不增 textRevision、不重复朗读（裁定 2/D7）
    // 兼容：tests/clip 等夹具只暂存 rpc/reader/app.js、不加载 import.js——
    // 此时 imp 为 null，降级为 Stage 1 直接应用（内容比较仍在页面侧）；
    // 产品页经 index.html 加载链必有 import.js，产品路径不走该分支。
    ClipRPC.on("clipboard.changed", function (data, seq) {
      if (typeof seq === "number" && seq > state.lastEventSeq) state.lastEventSeq = seq;
      // C 批：manualRid 必须先于丢弃门与 tooLong 计算（手动定向交付豁免锁）
      var manualRid = (data && imp && typeof data.requestId === "number")
        ? data.requestId : null;
      // D1.5 §3.1 分流顺序：故障 → 追加（活动任务 + autoAppend）→ AutoLock
      // 丢弃 → 现有 AutoImport。先于 tooLong/净化；append 在净化后再入队。
      var route = autoDeliveryRoute(manualRid);
      if (route === "discard-fault" || route === "discard-lock") return;
      // 超限拒绝（自动导入路径，2026-12 需求）：只记被拒规模，不碰文本——
      // 状态栏转超限态，原 state.text 保留（Host 侧已按配置上限拒绝正文）
      if (data && data.tooLong) {
        if (typeof data.chars === "number") state.overLimitChars = data.chars;
        updateView();
        return;
      }
      if (!data || typeof data.text !== "string" || data.text === "") return;
      // C 批手动定向交付：Reader 故障未恢复前不写文本，按 reader-fault 结束请求
      if (manualRid !== null && !ensureReaderHealthy()) {
        imp.onResponse(manualRid, { ok: false, reason: "reader-fault" });
        updateView();
        return;
      }
      // Stage 2+ §6.2：定向交付（带 requestId）与自动广播（无 requestId）都在
      // 内容比较/记账之前汇合于统一入口净化；比较与记账一律按净化后（D13）。
      // 失败路径：手动 → imp.onResponse 结束 requestId（D18）；广播 → 不写反馈行。
      var r = processIncomingText(data.text, {
        stripMarkdown: state.stripMarkdown, stripUrls: state.stripUrls,
        prefix: "", suffix: ""
      });
      if (!r.ok) {
        handleIncomingFail(r, manualRid);
        return;
      }
      var text = r.text;                   // 净化后文本（唯一交付值，显示==朗读）
      if (manualRid !== null) {
        // 显式导入交付（定向、带 requestId）→ 导入状态机：请求关联、
        // importOrder 顺序、幂等记账（Stage 2.3 §4.2 裁定 3/4）。
        // D13：记账按净化后——length 为净化后码点数（与页面 charCount、
        // Host utf8Length 同口径）；requestId/truncated 沿用 Host 交付。
        var d = imp.onDelivery({
          requestId: data.requestId,
          text: text,
          length: charCount(text),
          truncated: !!data.truncated
        }, state.text);
        if (!d || !d.accept) return;      // 防御：非本页 requestId / 重复交付
        state.overLimitChars = 0;         // 正文交付到达 → 解除超限提示
        if (!d.apply) {                   // 内容相同/迟到请求：只记账，不触碰任务
          updateView();
          return;
        }
        applyTextReplacement(text, "manual-import");
        return;
      }
      // 追加通道：只入队，不改 state.text / textRevision / Reader / token / Lease
      if (route === "append") {
        enqueueAutoAppend(text);
        return;
      }
      // 自动广播：D13 按净化后比较；相同文本 → 不交付（不进 imp.onDelivery）
      state.overLimitChars = 0;
      if (text === state.text) { updateView(); return; }
      applyTextReplacement(text, "clipboard-auto");
    });

    // lease.changed：与 clipboard.changed 共用 Host 单调事件序号（lastEventSeq
    // 对账）+ §6.2/§6.3 Lease 语义接入（epoch fencing、让位、F4 pending 恢复）
    ClipRPC.on("lease.changed", function (data, seq) {
      if (typeof seq === "number" && seq > state.lastEventSeq) state.lastEventSeq = seq;
      if (!data) return;
      var ep = (typeof data.epoch === "number") ? data.epoch : -1;
      if (ep >= 0) {
        if (ep < state.leaseEpoch) return;   // 过期事件（fencing）：epoch 已前进 → 丢弃
        state.leaseEpoch = ep;
      }
      var reason = data.reason || "";
      var wasHeld = state.leaseHeld;

      if (reason === "preempting") {
        // §6.2 步骤 6/§10.2：自己是旧 holder → 立即 cancel（taskRev++）+ 让位确认。
        // 第二批 B（B4）：接入统一终止入口 finishReadTask（epoch fencing 不变）。
        if (wasHeld) {
          state.leaseHeld = false;                // ① G2：Lease 已 PREEMPTING → 先清 held，
                                                  //    finish 内 releaseIfHeld 必然早退，零
                                                  //    voluntary RPC（voluntary 只归当前持有者）
          if (state.currentTaskToken)
            finishReadTask(state.currentTaskToken, "lease-lost");   // ② 统一终止入口
          else
            safeReaderStop("preempting:no-task"); //    防御兜底（失败只登记故障）
          state.leaseOwnerToken = null;           // ③ 出口保证：归属无条件清零（owner≠token
                                                  //    的陈旧归属也不残留）
          state.readStopGen++;                    // ④ 作废在途 acquire（不得再 adopted）
          endAppendSession();                     // D1.5 §4：被抢属于异常终止 → 清队列/会话
          state.errorKey = "errLeaseLost";        // ⑤ 通道 C"朗读权已移交"（T26 提示；
                                                  //    在 finish 之后，防 null-owner IDLE 抹除）
          state.errorArg = "";
          updateView();
          if (window.ClipRPC && state.connected)
            ClipRPC.call("lease.release", { epoch: ep, reason: "preempt_ack" })
              .catch(function () {});             // ⑥ 让位确认保留（非 voluntary；G2 只禁 voluntary）
        }
        return;                             // 旁观页：preempting 期间不得申请（F4）
      }

      if (reason === "granted") {
        // 持约中收到他方授予（防御）→ 视为归属丢失；owner=self 的 granted 仅是
        // 广播确认——**不用于恢复**，只有显式 acquire 成功才起播（§6.3）
        if (wasHeld) loseLease("errLeaseLost");
        return;
      }

      if (reason === "released" || reason === "disconnected") {
        if (wasHeld) { loseLease("errLeaseLost"); return; }   // 防御：非本页发起的撤销
        // §6.3 F4（真正空闲通知；preempting/granted 不触发）：pending 挂起且页面
        // 已激活 → 重新 acquire{auto}（事件本身不隐含授予权）；DORMANT → 保留
        // pending 等手势唤醒（[AR]：唤醒后的补读是唯一调度链）
        if (state.pendingRead && state.activation === "AWAKE") resumePendingRead();
        return;
      }
    });

    // 重连 sync：仅信息上报（状态所有权规则）——绝不覆盖页面阅读文本
    ClipRPC.on("__sync__", function () { updateView(); });

    ClipRPC.connect("ws://" + location.host + "/ws?token=" + token);
  }

  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
