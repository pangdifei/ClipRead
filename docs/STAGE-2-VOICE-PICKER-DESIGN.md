# Stage 2 需求 1 设计 — 语音选择器两级筛选

**状态：设计评审中（未实现；产品代码零改动）。**
**上游文档：`docs/STAGE-2-PLAN.md` §1（需求与验收 V1–V7）。**
**原则：只改选择 UI；不改 Edge Web Speech API 底层调用方式；配置仍只存语音偏好、不存文本。**

---

## 1. 背景

Stage 1 的 `app/web/js/app.js` 把 `speechSynthesis.getVoices()` 的全部语音平铺进单个
`<select id="selVoice">`（`refreshVoices()`，L163–186）。Edge 上中英文之外还有日、韩、法、
印地语等数十项，列表过长，目标语音难以定位。

改造后结构为两级：

```
第一级：语言单选（中文 / English）
第二级：语音下拉（仅当前语言的语音，动态重建）
```

## 2. UI 结构（线框）

```
┌ ClipRead ───────────────────────────────────────────┐
│ 连接：已连接 · 状态：待机                            │
│ ┌ 当前阅读文本 ────────────────────────────────────┐ │
│ │ ……（不变）……                                    │ │
│ └─────────────────────────────────────────────────┘ │
│ [朗读] [暂停] [停止]                                 │
│ 语言  (•) 中文   ( ) English                        │
│ 语音  [ Xiaoxiao Online (zh-CN)          ▾ ]        │
│ 语速  [────●──────] 1.0x                            │
└─────────────────────────────────────────────────────┘
```

- 语言用 radio 组（`name="voiceLang"`，值 `zh` / `en`），默认选中**中文**。
- 语音 `<select id="selVoice">` 与语速滑条位置不变，语速行为完全不变。
- 目标语言无语音时，在语音下拉旁显示一行可见提示（`.empty-hint` 样式），**不静默失败**。

## 3. 状态模型

在 `state` 中新增一个字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `state.lang` | `"zh" \| "en"` | 当前语言单选；**会话内用户所有**，启动时从持久化语音推导一次 |
| `state.voices` | `SpeechSynthesisVoice[]` | 全量语音（不变） |
| `state.voiceURI` | string | 当前语音（不变） |

派生量（不入库）：`filtered = voices.filter(v => langOf(v) === state.lang)`，
其中 `langOf(v) = (v.lang || "").toLowerCase()`，`zh` 匹配 `/^zh/`，`en` 匹配 `/^en/`。

## 4. 规则

### 4.1 筛选（V1/V2/V6）

- 中文 → 只保留 `lang` 以 `zh` 开头的语音（`zh-CN`、`zh-TW`、`zh-HK` 全保留，见 STAGE-2-PLAN §1.4）。
- English → 只保留 `lang` 以 `en` 开头的语音（`en-US`、`en-GB`、`en-AU` 全保留）。
- 其余语言全部隐藏，但**不从 `state.voices` 删除**（全量表仍是唯一事实来源）。
- 不硬编码语音数量：每次 `onvoiceschanged` 与每次语言切换都按当前 `state.voices` 重新筛选重建
  （沿用 Stage 1 的 `speechSynthesis.onvoiceschanged = refreshVoices` 事件驱动，不加轮询）。

### 4.2 语言切换（V3）

`change` 事件（`input[name=voiceLang]`）：

1. `state.lang = 新值`；
2. 按 4.1 重建语音下拉；
3. **自动选取该语言默认语音**（4.3 规则在 `filtered` 上求值）；
4. `applyVoice(默认语音)` + `saveConfig()`（立即持久化新的 `voiceURI`）。

若 `filtered` 为空：下拉置空禁用并显示可见提示，**保留当前语音继续可用**（不崩溃、不静默换语言）。

### 4.3 默认语音规则（4.3 = STAGE-2-PLAN §1.5，按语言分层）

在 `filtered` 上依次求值，取首个命中：

1. 名称含 `Online`/`Natural` 且不含 `Local` 的语音；
2. `filtered` 中第一个语音；
3. 无命中（该语言无语音包）→ 走 4.2 的空列表提示分支。

即把 Stage 1 `pickPreferredVoice()`（L145–153）的全局偏好改为**先按语言过滤再取偏好**，
中文分支不再需要 `name` 里带 `Chinese` 的兜底（`lang` 前缀已足够）。

### 4.4 持久化与启动解析（V4/V5）

**配置 schema 不变**（`%APPDATA%\ClipRead\config.json` 仍为 `voice.uri` + `voice.rate`），
**不新增 `lang` 字段、不改 C++ `config.cpp`**：语言从已持久化的 `voiceURI` 推导。

启动顺序（复用 Stage 1 既有链路，只改解析逻辑）：

```
boot → buildSkeleton → config.get → state.voiceURI / state.rate 就位
     → refreshVoices()（voices 未到则等 onvoiceschanged）
     → 解析（见下）
```

`refreshVoices()` 中的解析分支：

| 情形 | 动作 |
|---|---|
| `voiceURI` 找到，`lang` 以 `zh`/`en` 开头 | `state.lang` 取该前缀 → radio 同步 → 按 4.1 过滤 → `applyVoice` 命中语音 |
| `voiceURI` 找到，但语言不是 zh/en（Stage 1 旧配置存过日语等） | `state.lang = "zh"`，选中文默认语音，显示可见提示「原语音语言不在支持范围，已切换为中文」 |
| `voiceURI` 找不到（Edge 语音清单变化，V5） | `state.lang = "zh"`，选中文默认语音，显示可见提示「原语音已不可用，已切换为中文默认语音」 |
| 无持久化语音（首次运行） | `state.lang = "zh"`，选中文默认语音 |

推导只在**首次解析**时执行一次（`state.langResolved` 标志）；之后 `state.lang` 归用户所有，
后续 `onvoiceschanged` 只按当前 `state.lang` 重新过滤，不会把 radio 翻回去。

### 4.5 明确不改（架构冻结核对）

- `reader.js` 零改动：`setVoice()`、utterance 构造、rev 调度、metrics 全不变。
- `rpc.js` 零改动；RPC 白名单不变（`config.get` / `config.set` 仍是唯一持久化通道）。
- C++ Host 零改动（`config.cpp` schema、剪贴板、WebSocket 均不动）。
- 不写 `localStorage`/`sessionStorage`/cookie；不写回剪贴板；不存阅读文本。
- 语速、暂停/继续/停止、文本区、metrics 行为不变。

## 5. 边界情况表

| # | 情形 | 期望行为 |
|---|---|---|
| E1 | 切到 English 但 Edge 无 `en-*` 语音 | 下拉空 + 可见提示；保留当前语音；不崩溃 |
| E2 | 持久化 `voiceURI` 是 `ja-JP`（Stage 1 旧配置） | 回退中文默认 + 可见提示（§4.4） |
| E3 | 持久化 `voiceURI` 在当前清单中消失 | 回退中文默认 + 可见提示（V5） |
| E4 | `onvoiceschanged` 在会话中再次触发 | 按当前 `state.lang` 重建；`voiceURI` 仍在过滤表内则保持，否则取该语言默认语音 |
| E5 | 语言切换与 `onvoiceschanged` 竞态 | 解析一次性标志保证 radio 不被翻回；重建幂等 |
| E6 | 朗读进行中切换语言 | 与 Stage 1 一致：`applyVoice` 只影响 `reader.voice`，当前 utterance 不中断，下一句起生效；`saveConfig` 照常 |
| E7 | `config.get` 失败/未连接 | 沿用 Stage 1：静默保持默认（中文 + 默认语音），不弹错 |

## 6. 验收断言（对应 STAGE-2-PLAN §1.6）

| # | 断言 | 验证方式 |
|---|---|---|
| V1 | 中文态下语音列表每项 `lang` 以 `zh` 开头 | 控制台遍历 `selVoice.options` |
| V2 | English 态下每项 `lang` 以 `en` 开头 | 同上 |
| V3 | 切换语言后选择自动落在该语言语音上，无空选/跨语言残留 | 切换后读 `state.voiceURI` 对应 `voice.lang` |
| V4 | 选语音+语速 → 刷新 → `config.get` 恢复 | 真实刷新 + 读 `config.json` |
| V5 | `voiceURI` 不在清单时回退默认并提示 | 临时改 `config.json` 的 `uri` 为不存在值后重启 |
| V6 | 语音清单异步到达时按当前语言重建 | `onvoiceschanged` 驱动，无轮询、无硬编码数量 |
| V7 | 任何路径不写阅读文本 | 静态审计：`localStorage|sessionStorage|document.cookie` 仍为 0 |
| V8 | 提示分支可见（E1/E2/E3） | 界面出现 `.empty-hint`/提示条文本 |

## 7. 实现改动点（评审通过后执行）

| 文件 | 改动 |
|---|---|
| `app/web/js/app.js` | `buildSkeleton()` 加 radio 组与提示节点；`state` 加 `lang`/`langResolved`；`pickPreferredVoice` 改为按语言过滤版；`refreshVoices()` 加解析分支；`change` 委托加 `voiceLang` 分支 |
| `app/web/css/app.css` | radio 组与提示行样式（沿用 `.ctl-label`/`.empty-hint` 体系，约 10 行内） |
| `app/web/index.html` | 不动（骨架由 `app.js` 构建） |
| `reader.js` / `rpc.js` / `app/host/**` | **不动** |

原型：`docs/prototype/voice-picker.html`（独立静态页，mock 语音清单，可直接双击打开评审）。

## 8. 待评审决策点

| # | 决策 | 建议 |
|---|---|---|
| D1 | 是否把 `lang` 显式写入 `config.json` | **否**：从 `voiceURI` 推导，避免改 C++ 与配置 schema（§4.4）；代价是 E2/E3 需回退提示 |
| D2 | 切换语言是否立即保存 | **是**：与 Stage 1 语音/语速即时保存行为一致 |
| D3 | 目标语言无语音时 | 保留当前语音 + 可见提示（而非禁用朗读） |
| D4 | 中文默认语音优先级 | 沿用 Stage 1：Online/Natural 非 Local 优先（Xiaoxiao Online 通常命中） |

## 9. 后续需求审查队列（本设计通过后依次进行）

1. 窗口布局（大小、位置、置顶、启动方式）
2. 长文本阅读体验（滚动、自动跟随、选择复制）
3. 阅读控制（Read/Pause/Resume/Stop 状态与手感）
4. 配置界面（语音/语速之外的设置呈现）
