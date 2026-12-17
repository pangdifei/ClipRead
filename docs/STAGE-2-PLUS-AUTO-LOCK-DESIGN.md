# Stage 2.x — 读完当前段再接收（autoLock）状态机设计稿 R1

状态：**设计评审稿（仅设计，未编码）**——实现授权、测试与提交待本稿通过后单独进行
来源：Stage A 之后的追加需求（`autoLock`，配置标签「读完当前段再接收」）
前置：`STAGE-2-PLUS-TEXT-NORMALIZATION-DESIGN.md`（统一入口 `processIncomingText` 与四入口）、
`STAGE-2-AUTO-IMPORT-MODE-DESIGN.md`（`autoImport` 语义）、`STAGE-2-AUTO-READ-DESIGN.md`（及时语音）
相关代码（只读核实）：`app/web/js/reader.js`、`app/web/js/app.js`、`app/host/config.{hpp,cpp}`、`app/host/rpc.cpp`

---

## 0. 结论先行

- `autoLock` 默认关；开启后，**在朗读任务进行中（playing 或 paused）自动广播到达一律丢弃**，
  不排队、不覆盖、不打断当前任务。任务自然读完 / 用户停止 / 朗读出错后解锁。
- **手动导入（按钮与 `Ctrl+Shift+V` 同路）、粘贴、拖放不受锁定限制**，允许替换文本。
- 锁不是独立布尔量，而是**由 `state.autoLock` 与当前朗读任务令牌共同派生**：
  没有活动任务就没有锁；任何终止路径必须携带**发起任务时的同一令牌**才能清除任务。
  旧任务的迟到 `onend` / `onerror` 既被 `reader.js` 的 rev 守卫拦截，
  又无法通过令牌校验清除新任务，因此**不可能误解锁新任务**。
- 暂停不算任务结束：暂停期间继续丢弃；内部暂停断点回退或切换音色导致 `reader.rev++`
  也不改变应用层任务令牌（同一朗读任务继续持有锁）。
- 不改 Host 协议、不改 RPC 白名单、不在 Host 侧加锁（Host 不知道页面朗读状态）；
  只新增 `config.get` / `config.set` 的 `autoLock` 字段与页面侧状态机。

---

## 1. 术语与现状核实

| 概念 | 现状（代码级） |
|---|---|
| 朗读任务 | `reader.play()` 分配 `taskRev = ++this.rev`；utterance 的 `onstart/onend/onerror` 闭包捕获 `(taskRev, index)`，失配只计 `staleEvents` 并丢弃（`reader.js`）。 |
| 任务结束 | ① 最后一句 `onend` → `speakSentence(taskRev, index+1)` 中 `index >= sentences.length` → `setState(IDLE)`（**自然结束**）② `stop()` → `rev++`、清队列、cancel、`setState(IDLE)` ③ 真实 `onerror` → `setState(ERROR)`（`not-allowed` 额外 `rev++` 并 cancel；`interrupted/canceled` 在 rev 匹配且 PLAYING 时只转 IDLE）④ `loseLease`/`setVoice`/`setText` 等内部 `rev++` + cancel/重启。 |
| 暂停 | `pause()`：首句排队窗口内清 timer 转 PAUSED；或 `opToken++` → 200ms 后 native 暂停或断点路径（**断点路径会 `rev++` 并 cancel**）；`resume()` 重排队/续读。暂停不调用 `onStateChange(IDLE)`，但 `reader.rev` 可能在断点路径变化。 |
| 状态回调 | `Reader` 的 `onStateChange(state, err)` 目前**不带 taskRev**；应用层 `state.readerState` 由它同步。 |
| 入口 | `clipboard.changed` 处理器内 `manualRid = (imp && typeof data.requestId === "number") ? data.requestId : null` 区分手动定向交付与自动广播（无 requestId）；自动广播还会经过净化、`text === state.text` 比较；接受后 `state.text = text; textRevision++; reader.setText(text);` 且仅 `state.timelyVoice === true` 时 `startRead("auto")`。Paste/drop 走 `insertFromIncoming → processIncomingText → ta.value → commitText`，不经过 `clipboard.changed`，当前不触碰 reader。 |
| 起播 | `startRead(kind)`：`readIntent++` + `readStopGen` 捕获 → 异步 `acquireLease` → 校验 intent/stop → 若 auto 被拒挂 `pendingRead` → 成功则 `reader.setText(state.text)`、`state.leaseHeld = true`、`reader.play()`。**只有走到 `reader.play()` 才真正开始一个朗读任务**。 |

结论：朗读任务"实际开始"的点在 `startRead` 的 acquire 回调里 `reader.play()` 处；
"实际结束"的点分散在 Reader 内部状态转移与若干 `reader.stop()/reader.setText()` 调用处，
仅凭 `state.readerState` 或 `reader.rev` 都不足以安全绑定（暂停断点/切音色会改 `rev`，
且 `onStateChange` 无令牌）。因此需要应用层显式任务令牌。

---

## 2. 状态模型

### 2.1 新增状态（仅页面内存，不落盘）

```js
// state 中新增/确认的字段
autoLock: false,          // 持久化 bool：config.get 严格恢复（仅字面 true），config.set 合并式保存
readTaskSeq: 0,           // 单调递增任务代号分配器（不持久化）
readTask: null,           // null | { gen, kind, readerRevAtStart }
autoLockDiscards: 0       // 仅诊断/测试计数（不进 UI、不持久化、不计入业务状态）
```

- `readTask` 是**当前活动任务的唯一令牌**；每次真正起播分配
  `var gen = ++state.readTaskSeq`，`readTask = { gen, kind, readerRevAtStart: reader.rev }`
  （在 `reader.play()` 调用后记录，此时 `reader.rev` 已 `++`）。
- `readTask` 只在两个受控函数中变化：

```js
function beginReadTask(kind) {
  var gen = ++state.readTaskSeq;
  state.readTask = { gen: gen, kind: kind, readerRevAtStart: reader.rev };
  return state.readTask;
}
function finishReadTask(token, reason) {
  if (!token || state.readTask !== token) return false;   // 令牌/代号失配 → 无效终止
  state.readTask = null;
  return true;
}
```

  比较用**对象同一性**（`state.readTask !== token`）而非仅比较数值：
  即便代号复用（实际单调不会复用）也不会误清。`token.gen` 可用于诊断和断言。

### 2.2 派生判定（锁的唯一定义）

```js
function isReadTaskActive() {
  return state.readTask !== null &&
         (state.readerState === "playing" || state.readerState === "paused");
}
function autoLockActive() {
  return state.autoLock === true && isReadTaskActive();
}
```

- 不维护第二个 `locked` 布尔量——避免"状态与任务令牌不同步"的二义性。
- 切换 `autoLock` 开关立即生效：开启时若已有活动任务（playing/paused），锁立即生效；
  关闭后立即停止丢弃。开关不停止/重启当前任务，也不改文本。
- `readerState` 为 `idle`/`error`（即便令牌因异常路径暂未清）时不会继续锁；
  清令牌仍由对应终止路径完成，作为主清理。

### 2.3 任务生命周期与令牌绑定

| 触发 | 动作 | 令牌变化 | 锁 |
|---|---|---|---|
| `startRead` 获授 Lease 且文本有句子 → `reader.play()` | `beginReadTask(kind)` | 旧令牌已被 `reader.setText → reader.stop()` 清掉；新 `gen` | 若 `autoLock` 开 → 上锁 |
| 首句 100ms 排队窗口内 | 令牌已建立；`onStateChange(PLAYING)` 已发出 | 不变 | 上锁（任务已开始） |
| `pause()`（playing→paused） | 只改 `readerState`；`reader.rev` 可能因断点回退 `++`，但**令牌不变** | 不变 | 仍上锁 |
| `resume()`（paused→playing） | 重排队/续读 | 不变 | 仍上锁 |
| 最后一句 `onend` → Reader 自然 `IDLE` | 应用层终止回调携带令牌 `finishReadTask(token, "natural")` | 清空 | 解锁 |
| `stop()`（Stop 按钮、关及时语音、`loseLease`、换文本等） | 调用点先 `finishReadTask(currentToken, reason)` 再 `reader.stop()`；或统一在 `onStateChange(IDLE)` 用当前令牌收口 | 清空 | 解锁 |
| Reader `ERROR`（真实错误 / 终次重试失败 / `not-allowed`） | 应用层终止回调 `finishReadTask(token, "error")` | 清空 | 解锁 |
| `setVoice` 切音色 | Reader `rev++` 并重启当前句；应用层视为**同一朗读任务** | 不变 | 保持（若开） |
| 同句瞬态重试（`synthesis-failed` 首次） | Reader 保 PLAYING、2000ms 后重试 | 不变 | 保持（若开） |
| `startRead` 尚未获授 / auto 被拒挂 `pendingRead` | 还没走到 `reader.play()` → 无令牌 | 不变 | 不上锁（此期间广播按既有逻辑替换文本/更新 pending） |
| 新 `startRead` 取代旧令牌（如及时语音开启时接受新文本） | 先清旧令牌，获授后 `beginReadTask` 新 `gen` | 新 `gen` | 若 `autoLock` 开 → 新任务上锁 |

**令牌绑定要求在实现中落到 Reader/App 接口**（二选一，推荐 A，具体在实现评审时定稿）：

- A（推荐）：`reader.js` 在终止状态转移时把**引起该转移的 `taskRev`** 作为第三参传给
  `onStateChange(s, err, taskRev)`（自然结束/真实错误/`interrupted` 等从 utterance 回调进入时
  传闭包捕获的 `taskRev`；`stop()` 时传 `this.rev`）；App 在 `beginReadTask` 同时记录
  `readerRev`（这里用 `token.gen` 作为应用层身份，`readerRev` 仅用于日志/断言），终止回调里
  仍以**应用层令牌**（不是裸 `taskRev`）调用 `finishReadTask`。若 `rev` 因暂停断点/切音色
  与起始值不同，不据此判失效——只校验应用层令牌。
- B：`reader.js` 新增可选 `onTaskEnd(taskRev, reason)`，仅当 `taskRev === this.rev` 时调用；
  `stop()`/`not-allowed` 等主动 `rev++` 路径由调用方显式 `finishReadTask`。
- 无论 A/B，**App 的所有终止清理都只接受调用方传入的令牌对象**：
  旧任务迟到的回调最多携带旧 `taskRev`/旧令牌 → `state.readTask !== token` → 返回 `false`，
  绝不清除新任务。`reader.js` 既有的 `self.rev !== taskRev` 守卫继续作为第一层过滤
  （旧 `onend/onerror` 不改变状态、不进 `onStateChange`）。

---

## 3. 自动广播处置（clipboard.changed）

在 `clipboard.changed` 处理器**最前面**（更新 `lastEventSeq` 之后、`tooLong` 处理之前）：

```js
var manualRid = (imp && typeof data.requestId === "number") ? data.requestId : null;
if (manualRid === null && autoLockActive()) {
  state.autoLockDiscards++;
  return;                         // 完全丢弃：无任何状态变更
}
```

`manualRid !== null`（显式导入的定向交付）永不被锁丢弃，继续走既有净化/`imp.onDelivery`/
替换/朗读路径。自动广播（无 requestId，含 `sync` 对账补发）统一在上述单点判定。

**丢弃语义（全部满足）**：

- 不写 `state.text`、不增 `textRevision`、不调用 `reader.setText/play/stop`；
- 不碰 `overLimitChars`、不清/不改 `pendingRead`/`leasePending`、不写导入反馈行
  （自动广播本来就不写反馈行）；**不排队、不缓存、不解锁**；
- 不向 Host 发送任何 RPC（Host 已按既有逻辑完成广播；页面静默忽略）。
- 重复文本（`text === state.text`）在锁内仍走丢弃分支，结果与既有"无变化"一致且不扰动计数。
- 锁外（无活动任务或 `autoLock` 关）自动广播完全保持现状：净化 → 比较 → 替换 →
  `timelyVoice` 开则 `startRead("auto")`。

**手动导入 / 粘贴 / 拖放（豁免）**：

- 手动导入：`manualRid !== null`，绕过 §3 的丢弃门；既有 `clipboard.changed` 路径用
  `reader.setText(text)`（内部停止旧任务）并按 `timelyVoice` 决定是否 `startRead("auto")`。
  实现时在替换生效前先用当前令牌 `finishReadTask(oldToken, "replace")` 清旧任务，
  防止旧异步回调干扰；若 `timelyVoice` 开且起播成功，新任务用新 `gen` 重新评估锁。
- 粘贴/拖放：不经过 `clipboard.changed`，`insertFromIncoming` 不加锁门；替换后按 §6 Q1
  的裁定处置当前朗读任务（推荐：置换文本时终止旧任务并解锁，不自动起播）。
- 文本编辑（textarea `input`）不改变任务令牌，朗读进行中仍按现状继续读旧句子，锁保持。

---

## 4. 需求行为表（逐项对应）

| 场景 | 状态/动作 | 新自动广播 | 锁结果 |
|---|---|---|---|
| 朗读中（playing）+ 新广播 | 丢弃（不排队、不覆盖） | 无任何状态变化 | 保持上锁 |
| 暂停（paused）+ 新广播 | 丢弃（不排队、不覆盖） | 无任何状态变化 | 保持上锁（暂停不算结束） |
| 自然读完（最后一句 onend → IDLE） | `finishReadTask(token, "natural")` | 之后的广播正常接收 | 解锁 |
| 用户 Stop | `finishReadTask(token, "stop")` + `reader.stop()` | 之后的广播正常接收 | 解锁 |
| 朗读错误（ERROR，含终次失败/not-allowed） | `finishReadTask(token, "error")` | 之后的广播正常接收 | 解锁 |
| 手动导入（按钮/快捷键） | 豁免锁；替换文本；旧令牌清空 | 替换流程继续既有语义 | 旧任务解锁；若及时语音开并起播新任务 → 新任务按新 `gen` 上锁 |
| 粘贴 / 拖放 | 豁免锁；替换文本（按 Q1 终止旧任务） | 替换流程继续 | 旧任务解锁（Q1 确认后定为解锁） |
| 锁内旧任务迟到 `onend/onerror` | Reader rev 失配丢弃；App 令牌失配拒绝 | 不影响 | 新任务保持上锁 |
| 暂停断点路径 `reader.rev++` / 切音色 / 同句重试 | 同一应用层令牌 | 不影响 | 保持上锁 |
| `autoLock` 运行中关→开 | 派生判定立即变化 | 关：立刻恢复接收；开：立即使能锁 | 不改任务 |
| 关闭 `autoImport` | 宿主不读剪贴板；与 `autoLock` 独立 | 无广播 | 无关 |

---

## 5. 配置与界面

- **配置字段**：`AppConfig::autoLock = false`（`app/host/config.hpp`）；`configLoad` 严格恢复
  `getBool("autoLock", false)`（仅字面 `true` 开启，缺失/类型不符/解析失败 → `false`）；
  `configSave` 写入 bool；`config.get` 返回 `autoLock`；`config.set` 合并式写入——
  仅当载荷存在且为字面 bool 才更新（与 `stripMarkdown`/`stripUrls` 同模式）。
- **界面**：主窗口 `#textAuto`「文本自动处理」区新增第 4 个真实 checkbox，
  `id="chkAutoLock"`、`data-textopt="autoLock"`，标签「读完当前段再接收」/
  英文「Finish current passage first」；tooltip 说明「朗读或暂停期间，新复制的剪贴板内容
  不会替换当前文本；手动导入、粘贴、拖放不受影响」。点击即保存（复用 Stage A 的
  click→change 时序与 `saveTextOption`）；英文 tooltip 写清 manual override。
  需要同步 `app/web/css/app.css` 的 `.text-auto-options` 换行布局（沿用现有 flex-wrap）。
- **严格恢复**：`state.autoLock = !!(cfg && cfg.autoLock === true)`；配置读取失败 → 默认关。
- `web_embed.hpp` 需按流程重新生成并 `node scripts/verify-embed.js` 验证。

---

## 6. 测试计划（实现阶段执行）

### 6.1 单元测试（不依赖真实 TTS）

- 若把令牌推进/判定提取成可注入的小纯函数（或直接对 `Reader` 回调 + 轻量 App 伪状态），
  覆盖：开始→上锁；暂停/断点 `rev++` 仍上锁；自然结束/停止/错误解锁；
  **旧令牌 `finishReadTask` 返回 false 且不清新任务**；切音色/重试不变令牌。
- 若改动 `reader.js` 回调签名，补 `app/tests/test-reader.js` 断言：失配 `taskRev` 的
  `onend/onerror` 不触发终止回调、不改变状态、不误清新任务。

### 6.2 集成门禁（`app/tests/reader/index.html` + `part4-test.ps1`，延续 S11/S13 风格）

1. 默认值：`config.get` 中 `autoLock === false`；主窗口第 4 开关存在且列在设置弹窗外；
   点击开/关独立持久化，不覆盖另三个字段。
2. playing + 自动广播 B：`state.text`/`textRevision`/`reader.sentences`/`onstart` 无变化；
   B 未排队（停止/自然结束后再推 B 才被接收）。
3. paused + 自动广播 B：同上继续丢弃；resume 后仍读 A；任务令牌/锁保持。
4. 自然读完：解锁后推 B 被接收并朗读（及时语音开时）。
5. 用户 Stop：立即解锁，推 B 被接收。
6. 朗读错误：注入/触发错误路径（沿用现有门禁用例手法）→ 解锁，B 被接收。
7. 手动导入（按钮 + `Ctrl+Shift+V`）：playing/paused 期间均可替换文本；
   timelyVoice 开时新任务保持上锁（推 B 被丢弃）；timelyVoice 关时旧任务终止并解锁。
8. 粘贴/拖放：playing 期间替换文本；按 Q1 裁定断言旧任务终止/解锁。
9. **旧代不能解锁新任务**：A 读中手动导入替换并起播 B（新 `gen`），随后模拟/触发
   A 的迟到 `onend`/`onerror`（或直接以旧令牌调用终止钩子）→ B 仍上锁，自动广播 C 被丢弃。
10. 运行期切换 `autoLock` 关/开立即生效，不打断当前任务。
11. 回归：`autoLock` 默认关时现有四入口、S11–S13、clip/r2/autoplay 门禁全部保持原有行为；
    五道门禁（unit / clip / part4 / r2 / autoplay）全绿。

---

## 7. 开放问题（实现前评审裁定）

| # | 问题 | 建议 |
|---|---|---|
| Q1 | 粘贴/拖放替换文本时，正在朗读的旧任务如何处置？ | 推荐：视为用户显式替换，`finishReadTask(oldToken, "replace")` + `reader.stop()`，解锁，不自动起播新任务（不改变现有"粘贴不自动读"语义）。若希望保持"旧朗读继续读完"则需明确锁是否保持——与"允许替换"目的相悖，不推荐。 |
| Q2 | 手动导入且 `timelyVoice` 开时，替换后的新任务立即受 `autoLock` 约束还是只约束"之后的广播"？ | 按派生定义，新任务处于 playing 即受约束；若评审认为应只对"开启时已存在的任务"生效，需加任务级快照，但会造成策略二义性，不推荐。 |
| Q3 | 锁内自动广播携带 `tooLong` 标记（状态栏超限提示）是否也完全丢弃？ | 推荐完全丢弃：锁语义是"不接受新内容"，不因被丢弃的广播改变超限提示状态。 |
| Q4 | 是否需要在锁内给用户可见提示（例如状态栏"? 已忽略 N 条新内容"）？ | 本期不做 UI 提示，仅保留 `autoLockDiscards` 诊断计数（测试/探针用），避免新增文案与布局；如产品需要另行评审。 |
| Q5 | 锁内粘贴/拖放被网关拒绝（超限/净化失败）时是否应先解锁？ | 不：替换未生效，旧任务继续持有锁。仅在替换真正写入（`r.ok`）后处置旧任务。 |
| Q6 | 锁内用户编辑 textarea 是否解锁？ | 不：现有设计明确"编辑不中断在飞朗读"，锁与任务令牌一致保持；仅任务终止事件解锁。 |

---

## 8. 预计改动边界（实现阶段，独立提交）

| 文件 | 内容 |
|---|---|
| `app/web/js/reader.js`（+ `app/tests/test-reader.js`） | 终止回调携带 `taskRev`（方案 A）或 `onTaskEnd`；现状 rev 守卫语义不变 |
| `app/web/js/app.js` | `readTask` 令牌、`begin/finishReadTask`、`autoLockActive`、`clipboard.changed` 丢弃门、替换路径清旧令牌、`config.get` 严格恢复、主窗口第 4 开关事件 |
| `app/web/css/app.css` | 视需要调整 `.text-auto-options` 布局（第 4 项换行） |
| `app/host/config.hpp` / `config.cpp` / `rpc.cpp` | `autoLock` 字段、严格读取、保存、`config.get` / 合并式 `config.set` |
| `app/tests/reader/index.html`、`app/tests/part4-test.ps1` | §6.2 集成场景与断言；必要时其它夹具做基线归位（`autoLock: false`） |
| `app/host/web_embed.hpp` | 重新生成并校验 |
| `README.md` / 本设计稿 | 状态与功能说明更新 |

不改 RPC 白名单、不改导入协议、不改 Host 自动导入 gate、不引入持久化队列。
