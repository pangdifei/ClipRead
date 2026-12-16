# ClipRead Stage 2 UI 整理设计稿（设置入口 + 状态栏压缩 + 视觉统一）

**状态：设计评审中，未授权编码。** 本文件只描述方案、文件范围与验收标准，不改动任何产品代码。
**原则：小幅度整理，不推倒重做；不新增文件阅读、书签、历史、剪贴板监控；不改变朗读机制。**

---

## 0. 背景

2026-12 输入规模功能（字符计数 / 时长预估 / 20,000 超限拒绝）交付后，编辑框下方状态信息占用了 3–4 行垂直空间：

1. `0 / 20,000 字符`
2. `朗读时长为估算值，随语速和语音变化。`（免责声明，常驻）
3. `约 N 分钟`（有文本时）
4. `共 0 句，当前第 0 句`（待机时无意义）

本次改造限定在三个范围：

| # | 范围 | 一句话目标 |
|---|------|-----------|
| 1 | 设置入口 + 可调字符上限 | 标题栏加「设置」，上限可在 1,000–50,000 间调整并持久化 |
| 2 | 编辑框状态信息压缩 | 正常状态一行；按 待机 / 朗读 / 超限 / 空文本 四态显示 |
| 3 | 视觉统一 | 间距、字号、按钮高度、颜色层级小幅对齐 |

**明确不做**：TXT/PDF/EPUB 导入、书签、历史、分段朗读、剪贴板监控模式、主题切换、任何朗读/Lease/导入协议改动。

---

## 1. 现状锚点（改动依据）

| 位置 | 现状 |
|------|------|
| `app/web/js/app.js:285-343` `buildSkeleton()` | 骨架由 JS 拼接；标题行只有 `ClipRead + EN 切换` |
| `app/web/js/app.js:308-314` | 状态区 4 个 div（count/eta/over/hint）+ 独立 `#sentenceInfo` 行 |
| `app/web/js/app.js:427-462` `updateInputStatus()` | 正常态常驻免责声明 `inputHint`；超限态隐藏 eta |
| `app/web/js/app.js:167` | `var MAX_INPUT_CHARS = 20000;`（页面侧硬编码，与 host 同步靠注释约定） |
| `app/web/js/app.js:389` | `btnPlay.disabled = !state.text`（超限未禁朗读） |
| `app/host/utf8.hpp:41` | `kMaxInputChars = 20000`（编译期常量） |
| `app/host/clipboard.cpp:125` | 剪贴板广播超限判定用常量 |
| `app/host/rpc.cpp:375` | `clip.read` 超限判定用常量 |
| `app/host/rpc.cpp:256-288` | `config.get` / `config.set`（已在 RPC 白名单），合并式写入 |
| `app/host/config.hpp` / `config.cpp` | `AppConfig`：voice / timelyVoice / uiLang / window |
| `app/host/clipboard.cpp:19`、`app/host/rpc.cpp:88` | 传输帧防御 `kMaxBroadcastText` / `kMaxImportText` = 128KB |
| `app/tests/reader/index.html:122-128, 333-341` | S1/S9 断言 status bar 文案与 `20,000` 分母 |
| `app/tests/part4-test.ps1:321` | S9 超限用例（默认上限） |
| `app/tests/r2/index.html:478-499` | OVERLIMIT 用例（恰好 20000 受理 / 20001 拒绝） |

---

## 2. 范围 1：设置入口与可调字符上限

### 2.1 UI

标题行改为：

```
ClipRead   [EN]   [设置]
```

- 「设置」按钮与 `lang-toggle` 同级同款（`.lang-toggle` 样式复用），`id="btnSettings"`，`data-action="settings"`。
- 点击打开**模态浮层**（`.settings-overlay`，默认隐藏，CSS class 控制显隐——延续 `error-bar` 的「CSP 禁内联 style 属性」做法）。2026-12 评审补充：对话框除字符上限外，还须**实时联动显示「达到上限时的预计朗读时间」**（见 §2.6）：

```
┌─ 设置 ────────────────────────────────────────┐
│  单次文本最大字符数                             │
│  允许范围：1,000–50,000              20,000    │  ← 大号数值 = 可编辑数字输入
│  ████████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░   │  ← 滑杆 1,000–50,000（步长 500）
│  1,000                                50,000   │
│  快捷值: [5,000] [10,000] [20,000] [30,000] [50,000] │
│                                                │
│  ──────────────────────────────────────────    │
│  达到字符上限时的预计朗读时间                    │
│  约 48 分钟                                     │  ← 随上限/语言/语速实时联动
│  根据当前语言和语速估算。实际时间会受文本内容、    │
│  标点和停顿影响。                                │
│  超过限制时提示，不截断文本。设置保存后下次启动    │
│  仍然生效。                                      │
│                                 [取消] [保存]   │
└────────────────────────────────────────────────┘
```

- 数字输入与滑杆**双向同步**（滑杆步长 500，可输入任意整数；滑杆取值钳到最近合法步长）；
- 快捷值按钮点击回填数字输入 + 滑杆（不直接保存）；
- 输入非整数 / 超出 1,000–50,000 → 红字提示，**不保存**；
- 取消 / Esc / 点击遮罩 → 关闭并丢弃改动；
- 语言切换重建骨架后，弹窗回到关闭态（当前值从 `state.maxInputChars` 重新回填）。

### 2.2 数据流（单一事实来源 = config.json）

```
保存: 页面校验 → config.set {maxInputChars:N} → configSave 写 config.json
读取: 启动 config.get → 返回 maxInputChars → state.maxInputChars（页面）
判定: host 每次剪贴板事件 / clip.read 时 configLoad 现读 config.json
```

- `AppConfig` 新增 `int maxInputChars = 20000;`
- `configLoad`：**严格恢复**——非数字 / 非整数 / 超出 [1000,50000] / 缺失 → 一律回默认 20000（与 timelyVoice/uiLang 的严格恢复风格一致）
- `configSave`：写顶层字段 `"maxInputChars"`
- `config.get`：返回该字段；`config.set`：合并式写入 + 范围钳制（仿 `rate` 的 0.5–2.0 钳制）
- **不新增任何 RPC 方法**（config.get/set 已在白名单）

### 2.3 判定改造（host + 页面）

- host 侧 `kMaxInputChars` 语义从「上限」降级为「默认值」（改名 `kDefaultInputChars`，或保留原名并改注释——实现时二选一，两处判定 `clipboard.cpp:125`、`rpc.cpp:375` 改为读 `cfg.maxInputChars`，频率 = 每次剪贴板事件现读一次小配置文件，可接受）。
- 页面侧 `MAX_INPUT_CHARS` 常量改为 `state.maxInputChars`（默认 20000 兜底 = host 默认值），`updateInputStatus` / 粘贴判定 / input 判定全部改用 state 值。
- **同步风险控制**：页面兜底值与 host 默认值必须同为 20000；新增验收项「页面分母 == config.get 返回值」。

### 2.4 传输上限必须同步上调（关键）

当前 `kMaxImportText = kMaxBroadcastText = 128KB`，注释前提是「超 kMaxInputChars 的内容先被拒绝 → 字节上限不可达」：
20,000 字符 × 最坏 4 字节 UTF-8 = 80KB < 128KB ✅
上限提到 50,000 后：50,000 × 4 = 200KB > 128KB ❌ → **合法内容会被字节级截断（破坏「绝不截断」承诺）**。

因此两个传输上限一并提到 **256KB**（200KB + JSON/转义余量），注释同步改写。

### 2.5 降限规则（核心行为）

上限调小后当前文本已超限时：

- **文本保留，绝不自动删除/截断**；
- 状态栏进入超限态（见范围 2），显示 `实际 / 新上限`、`超出 N 字符`；
- **「朗读」按钮禁用**（`btnPlay.disabled = !state.text || isOver`）——新增规则；
- 拒绝说明文案区别于「导入被拒」：新文案键 `overEditMsg`：
  - zh：`文本超过当前上限，已保留文本但暂时无法朗读。`
  - en：`Text exceeds the current limit — kept, but reading is disabled.`
- 用户编辑到限内 → 现有「正常编辑清除 overLimitChars」逻辑（`app.js:963`）自动恢复朗读；
- 期间任何超限剪贴板导入仍按新上限整体拒绝（原有语义不变）。

### 2.6 上限时长联动（2026-12 评审新增）

设置对话框第二段显示「达到字符上限时的预计朗读时间」，让用户在设定上限时直观知道
**最长要听多久**。与主界面状态栏是两个概念、同一套基础模型：

| | 输入数据 | 是否按语速缩放 |
|---|---|---|
| 主界面状态栏 ETA | 当前实际文本（`state.text`） | 否（名义速度 275 字/分、165 词/分，免责说明已注明受语速影响——2026-12 已交付语义不变） |
| 设置对话框 ETA | **上限值本身**（`maxInputChars`） | **是**（除以 `state.rate`），并跟随当前语言 `state.lang` |

换算规则（`estimateLimitMinutes(limit)`，与 `estimateMinutes` 同源模型）：

- 中文（`state.lang === "zh"`）：全部按汉字折算 → `limit ÷ 275 ÷ rate`
- 英文（`state.lang === "en"`）：按每词约 5.5 字符折词 → `limit ÷ 5.5 ÷ 165 ÷ rate`
- 显示 `约 N 分钟`，整数分钟、最小 1，不精确到秒

联动规则：

1. 拖动滑杆 / 修改数字输入 / 点快捷值 → 立即重算；
2. 打开对话框时按**当前** `state.lang` 与 `state.rate` 计算；
3. 语言、语速在别处变更后再次打开即反映；`updateView` 每次执行时若弹窗开着也重算（兜底）；
4. 保存只写 `maxInputChars`（合并式 `config.set`），估算本身不落盘；
5. 该逻辑不触碰朗读调度器（`reader.js` 零改动）。

---

## 3. 范围 2：状态栏压缩

### 3.1 DOM 结构（保留既有 id，降低测试改动面）

```html
<div id="inputStatus" class="input-status" data-state="empty|normal|reading|over">
  <div class="sb-row">
    <span id="inputCount" class="input-count"></span>
    <span class="sb-right">
      <span id="inputEta" title="…免责声明…"></span>      <!-- empty/over 隐藏 -->
      <span id="sentenceInfo"></span>                     <!-- 仅 reading 显示 -->
    </span>
  </div>
  <div class="sb-track"><div class="sb-fill"></div></div> <!-- 仅 reading 显示，2–3px -->
  <div id="inputOver" class="input-over"></div>           <!-- 仅 over 显示 -->
  <div id="inputHint" class="input-hint"></div>           <!-- 仅 over 显示（拒绝说明） -->
</div>
```

- 显隐一律由 `data-state` + CSS 规则控制（`.input-status[data-state="normal"] #inputEta { … }`），不再散落 `style.display`；
- `#sentenceInfo` 从独立行移入状态栏右侧，**待机不再显示**；
- 免责声明从常驻第二行降级为 `#inputEta` 的 `title` 悬浮提示（信息不丢失，正常态恒为一行）。

### 3.2 状态规则（唯一权威：`state.overLimitChars` 与 `charCount(state.text)`）

| data-state | 进入条件 | 左侧 | 右侧 | 附加行 |
|---|---|---|---|---|
| `empty` | 无文本且未超限 | `0 / 20,000 字符` | （无） | 无 |
| `normal` | 有文本、未超限、未朗读 | `1,286 / 20,000 字符` | `约 5 分钟` | 无 |
| `reading` | `readerState = playing/paused` 且 sentenceCount > 0 | 同上 | `第 12 / 48 句`（en：`12 / 48`） | 细进度条（填充 = (index+1)/count） |
| `over` | `overLimitChars > 0` **或** `charCount(text) > maxInputChars` | `23,000 / 20,000 字符`（红） | （无 ETA） | `超出 3,000 字符` + 拒绝/降限说明（`inputHint`） |

- 朗读结束回到 `normal`（句数行消失）；
- `over` 优先级最高，覆盖其余三态；
- 时长预估模型不变（275 中文字/分、165 英文词/分、混合相加、最小 1 分钟）。

### 3.3 i18n 新增键

`settings`（设置）、`settingsTitle`、`maxCharsLabel`、`maxCharsRange`、`maxCharsHint`、`presetLabel`、`save`、`cancel`、`invalidNumber`、`overEditMsg`、`sentProgress`（`第 {0} / {1} 句` / `{0} / {1}`）、
`limitEtaLabel`（达到字符上限时的预计朗读时间）、`limitEtaNote`（根据当前语言和语速估算…）等；
沿用 `STRINGS.zh` / `STRINGS.en` 双表。

---

## 4. 范围 3：视觉统一

| 位置 | 现状 | 调整 |
|---|---|---|
| 顶部连接/状态行 `.status-row` | 13px、`margin-bottom:14px` | 12px、颜色降为 `#6f6f78`、`margin-bottom:10px`，弱化权重 |
| 文本框 `.text-input` | `min-height:120px` | `min-height:100px`（`max-height:260` 不变） |
| 状态栏 `.input-status` | 12px / 多行 | 12px 单行 flex，`justify-content: space-between` |
| 控制行 `.controls` | `gap:10px`，按钮 `8px 18px` | `gap:8px`，按钮 `7px 16px`、统一高 32px |
| 语言/语音/语速标签 | 13px 标签混排 | 标签统一 13px、控件 12px，间距统一 6px |
| 及时语音 `.timely-block` | 独占 `width:100%` 一行 | 保持独立行但与控制行左对齐、去掉多余 `margin-top` |
| 主色/层级 | 主按钮 `#2f6fed`、次级 `#3a3a42`、正文 `#e8e8ea`、弱化 `#8a8a92` | 色板不变，仅统一弱化色为 `#6f6f78` 一档 |
| 调试行 `#metricsText` | 常驻 | **不动**（测试可观测，非本次范围） |

---

## 5. 文件范围

### 产品代码（`app/`）

| 文件 | 改动 |
|---|---|
| `app/web/js/app.js` | 标题行加设置按钮 + 弹窗骨架；`state.maxInputChars`；`updateInputStatus` 四态渲染；`btnPlay` 超限禁用；设置保存/校验/降限重估；i18n 键 |
| `app/web/css/app.css` | 状态栏单行布局 + `data-state` 显隐 + 进度条；设置浮层样式；范围 3 的间距/字号统一 |
| `app/host/config.hpp` / `config.cpp` | `maxInputChars` 字段、严格加载、保存 |
| `app/host/rpc.cpp` | `config.get/set` 暴露+钳制；`clip.read` 判定改读配置；`kMaxImportText` → 256KB |
| `app/host/clipboard.cpp` | 超限判定改读配置；`kMaxBroadcastText` → 256KB |
| `app/host/utf8.hpp` | `kMaxInputChars` → 默认值语义（改名/改注释） |
| `app/host/web_embed.hpp` | 构建时由 `scripts/embed-web.ps1` 重新生成（不手改） |
| `app/web/index.html` | **不动**（骨架在 JS 内） |

### 测试（`app/tests/`）

| 文件 | 改动 |
|---|---|
| `app/tests/reader/index.html` | S1 状态栏断言改单行契约；S9 超限态断言（`data-state` + `getComputedStyle`）；启动时上限基线归一化；新增 S10 设置场景（①预填/ETA 联动 ②非法输入拦截 ③Esc 丢弃 ④保存 5,000 ⑤6,000 拒 ⑥3,000 收 ⑦调回 20,000 ⑧8,000 收 ⑨降 5,000 禁朗读 ⑩编辑回限内恢复 ⑪恢复 20,000） |
| `app/tests/part4-test.ps1` | 新增 S10 的 3 个精确长度文本（6,000/3,000/8,000）、3 个 helper 动作与 8 条断言（ASCII-only） |
| `app/tests/r2/index.html` | OVERLIMIT 场景开头经 `config.set` 把上限归位默认 20000（边界断言 20001 拒/20000 收依赖默认值） |
| `app/tests/clip/index.html` | 默认上限下行为不变（60KB/1MB 超限拒绝在任意合法配置下均成立），仅需复跑确认 |
| `app/tests/reader/js/app.js`、`css/app.css` | 为运行期拷贝的暂存副本，随门禁运行自动覆盖，无需手改 |

### 文档

- 本设计稿；实现后更新 `README.md` 功能 bullet（设置入口 + 单行状态栏）。

---

## 6. 验收标准

### 6.1 功能验收

1. 标题栏出现「设置」，弹窗可开关；取消/Esc/遮罩不写配置。
2. 保存 5,000 → `config.json` 出现 `"maxInputChars":5000`；重启后 `config.get` 返回 5,000，状态栏分母变 `5,000`。
3. 页面分母恒等于 `config.get` 返回值（同步验收）。
4. 上限 5,000 时推送 6,000 字符 → 整体拒绝、原文本保留、状态栏 `6,000 / 5,000 · 超出 1,000`、ETA 隐藏（host 日志 `too-long chars=6000`）。
5. 恰好等于上限 → 正常受理（边界不误杀，r2 语义延续）。
6. 降限：文本 8,000、上限调到 5,000 → 文本保留、超限态、朗读禁用、`overEditMsg` 文案；编辑回 5,000 内 → 恢复可朗读。
7. 非法输入（0、-1、abc、999999）→ 弹窗内提示、不落盘。
8. 超出 1,000–50,000 范围的配置文件值 → host 回退默认 20000（严格恢复）。
9. 中英双语下设置弹窗与状态栏文案完整切换。
10. 对话框 ETA 联动：拖滑杆/改数字/点快捷值立即重算；按当前语言与语速换算（同一 `limit` 下切语言或改语速 → 数值变化）；整数分钟、最小 1；主界面 ETA 语义不变。

### 6.2 状态栏验收

11. 待机（有文本）恒为**一行**：`N / 20,000 字符` + `约 N 分钟`，无句数行、无常驻免责声明（悬浮可见）。
12. 空文本只显示计数行（无 ETA、无句数）。
13. 朗读中右侧变 `第 i / n 句` + 进度条；停止后回到 normal。
14. 超限态红字 + 超出量 + 说明，ETA 消失。

### 6.3 门禁与冻结验收

15. `node app/tests/test-reader.js` 8/8；四道门禁全绿：clip 18+、part4 22+（新增 S10 后更多）、r2 25、autoplay 14。
16. 冻结验收 #9 不回归：`app/` 内零 Win32 剪贴板写入标识（设置只经 config RPC 落盘）。
17. 不新增 RPC 方法、不引入 `localStorage`、config 永不存阅读文本、无 `navigator.clipboard`、无 Ctrl+V 模拟。
18. 朗读机制、Lease、导入协议代码零改动（`reader.js`、`import.js`、`lease` 相关不碰）。

---

## 7. 风险与对策

| 风险 | 对策 |
|---|---|
| 页面/host 上限不同步 | 单一来源 config.json；页面只在 `config.get` 返回后采用（兜底=默认值）；验收 #3 |
| 50,000 上限突破 128KB 传输上限 → 字节截断 | 传输上限升 256KB（§2.4），验收 #4 覆盖 |
| 配置现读引入的性能/竞态 | 配置文件 <1KB，事件驱动频率低；沿用 rpc 现有 `configLoad` 每次现读模式 |
| 状态栏结构变化打破既有断言 | 保留 `inputCount/inputEta/inputOver/inputHint/sentenceInfo` 五个 id，只改显隐与文案契约 |
| 语言切换重建骨架丢失弹窗状态 | 弹窗为无状态控件，打开时从 `state.maxInputChars` 回填 |
| CSP 禁内联 style | 显隐全走 `data-state` class/attribute |

---

## 8. 决策记录（2026-12 评审已定）

1. 免责声明：**降级为 ETA 悬浮提示**（已定）。
2. 朗读进度：**句数 + 细进度条**（已定，对齐参考图）。
3. 设置入口形态：**模态浮层**（已定）。
4. 快捷值档位：5,000 / 10,000 / 20,000 / 30,000 / 50,000（按需求原稿，已定）。
5. （评审补充）设置对话框须显示**达到上限时的预计朗读时间**，随上限/语言/语速实时联动，滑杆 + 数值双控件形态（§2.1/§2.6，已定）。
