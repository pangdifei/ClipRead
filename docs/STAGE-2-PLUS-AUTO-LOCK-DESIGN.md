# Stage 2.x — 读完当前段再接收（autoLock）状态机设计稿 R1.2

状态：**设计定稿 R1.2；Q1–Q6 已裁定；设计已冻结为实现依据（基线 `bf743c9`）；C 批实现已正式验收（产品 `cef4d8f`、测试 `b68093e`）；本文件设计正文未变，实现与验收记录见文末 §11**
来源：Stage A 之后的追加需求（`autoLock`，配置标签「读完当前段再接收」）；R1 评审裁定；R1.1 复审修订要求
前置：`STAGE-2-PLUS-TEXT-NORMALIZATION-DESIGN.md`（统一入口 `processIncomingText` 与四入口）、
`STAGE-2-AUTO-IMPORT-MODE-DESIGN.md`（`autoImport` 语义）、`STAGE-2-AUTO-READ-DESIGN.md`（及时语音）
相关代码（只读核实）：`app/web/js/reader.js`、`app/web/js/app.js`、`app/host/config.{hpp,cpp}`、`app/host/rpc.cpp`

> 本稿记录设计定稿；设计正文不再改动。
> `autoLock` 已随 C 批实现入库（默认 `false`），不再是未提交 WIP 占位；当前实现与验收状态见 §11。

---

## 0. 结论先行

- `autoLock` 默认关；开启后，**在朗读任务进行中（pending / playing / paused）自动广播到达一律丢弃**，
  不排队、不覆盖、不打断当前任务。任务自然读完 / 用户 Stop / 朗读错误 / Lease 丢失 / 断线 / 及时语音 ON→OFF 后解锁。
- **手动导入（按钮与 `Ctrl+Shift+V` 同路）、粘贴、拖放不受锁定限制**，允许替换；
  但只有处理与写入成功后才终止旧任务（事务边界），失败的替换不改变旧任务与锁。
- **两层身份严格分离**：
  - 应用层 `taskToken { id, active, phase }`：一次完整阅读任务的身份，决定 AutoLock 是否有效；
    暂停 / 恢复 / 切音色 / 同句重试不改变令牌。
  - `reader.js` 的 `reader.rev`：内部播放/续读执行代次，只用于屏蔽旧播放回调；**不是任务 ID**。
  - Reader 回调携带 `{ ownerToken, rev, status, reason }`。**第一层（Reader 责任）**：所有异步入口
    （utterance 回调、各 timer、音色重启等）在执行状态变更前校验创建时捕获的 `rev`/完整 guard；
    过期操作不改变状态、不调用 `setState()`、不发出 `onStateChange()`。**第二层（应用层防线）**：
    应用层只接受同时满足 `ownerToken === currentTaskToken`、`ownerToken.active === true`、
    `meta.rev === reader.getExecutionRev()` 的回调；三重校验全部通过才可改变任务状态或终止任务。
- **所有清理收敛到唯一的 `finishReadTask(token, reason)`**：幂等、只清理自己的 token；
  显式终止命令先使令牌失效，再 `reader.stop()`，不等待 Reader 回调。
- **任务交接无解锁空档**：及时语音开启的手动导入（及任何替换旧任务的新起播）先建立并安装
  新 pending token，再使旧 token 失效、停止旧 reader、申请 Lease、起播；新起播失败则终止新 token 并解锁。
- **AutoLock 是派生量**，不维护独立布尔锁：
  `state.autoLock === true && currentTaskToken.active && phase ∈ {pending, playing, paused}`。
- 不改 Host 协议、不改 RPC 白名单、不在 Host 侧加锁（Host 不知道页面朗读状态）、不引入持久化队列；
  只新增 `config.get` / `config.set` 的 `autoLock` 字段、页面侧任务状态机与 Reader 归属回调。

---

## 1. 术语与现状核实

| 概念 | 现状（代码级） |
|---|---|
| 朗读任务 | `reader.play()` 分配 `taskRev = ++this.rev`；utterance 的 `onstart/onend/onerror` 闭包捕获 `(taskRev, index)`，失配只计 `staleEvents` 并丢弃。`setText()` 内部先 `stop()`。 |
| 任务结束 | ① 最后一句 `onend` → `speakSentence(taskRev, index+1)` 中 `index >= sentences.length` → `setState(IDLE)`（自然结束）② `stop()` → `rev++`、清队列、cancel、`setState(IDLE)` ③ 真实 `onerror` → `setState(ERROR)`（`not-allowed` 额外 `rev++` 并 cancel；`interrupted/canceled` 在 rev 匹配且 PLAYING 时只转 IDLE）④ `loseLease`/`setVoice`/`setText` 等内部 `rev++` + cancel/重启。 |
| 暂停/恢复 | `pause()`：首句排队窗口内清 timer 转 PAUSED；或 `opToken++` → 200ms 后 native 暂停或断点路径（**断点路径 `rev++` 并 cancel、cancel 当前 utterance，但状态保持 PAUSED**）。`resume()` 断点续读使用当时 `rev` 捕获新的 guard 重新提交；`rev` 已变化但仍是同一朗读任务。 |
| 切音色/重试 | `setVoice()` 在 PLAYING 时 `rev++` 并重启当前句；同句瞬态失败首次重试保持 PLAYING/同 `rev`。均仍是同一应用层任务。 |
| 状态回调 | `Reader.onStateChange(state, err)` 目前**不带任务归属**；应用层 `state.readerState` 由它同步。R1.2 要求 `setState` 同步携带完整 `meta`（`ownerToken/rev/status/reason`），且所有异步入口先经 `rev`/三元组守卫。 |
| 入口 | `clipboard.changed` 处理器内 `manualRid = (imp && typeof data.requestId === "number") ? data.requestId : null` 区分手动定向交付与自动广播（无 requestId，含 `sync` 对账补发）。当前先处理 `tooLong`，再净化/比较；替换成功调用 `reader.setText(text)`，仅 `state.timelyVoice === true` 时 `startRead("auto")`。Paste/drop 走 `insertFromIncoming → processIncomingText → ta.value → commitText`，当前不触碰 reader。 |
| 起播 | `startRead(kind)`：`readIntent++` + `readStopGen` 捕获 → 异步 `acquireLease` → 校验 intent/stop → 若 auto 被拒挂 `pendingRead` → 成功则 `reader.setText(state.text)`、`state.leaseHeld = true`、`reader.play()`。**只有走到 `reader.play()` 才真正开始 reader 播放**；但应用层阅读任务从建立 pending token 起就存在。 |
| Lease 丢失 / 断连 | `loseLease()` 当前直接 `reader.stop()`；`lease.changed` preempting 路径直接 `reader.stop()`；断连处理 `readStopGen++`、`leaseHeld=false`、`reader.stop()`。R1.2 要求这些路径先显式使 token 失效。 |

结论：`reader.rev` 会因暂停断点、恢复、切音色而变化，不能作为应用层任务身份；
仅凭 `state.readerState` 也不足以安全绑定任务。必须引入应用层稳定 `taskToken`，
并由 Reader 回调携带稳定归属 `ownerToken`。

---

## 2. 双令牌模型

### 2.1 应用层阅读任务令牌（`taskToken`）

```js
// state 中新增（全部仅页面内存，不落盘）
readTaskSeq: 0,              // 单调递增任务编号分配器（不持久化）
currentTaskToken: null,      // null | { id, active, phase }
autoLockDiscardCount: 0,     // 仅诊断计数（不进 UI、不参与业务判断）
autoLockLastDiscard: null,   // null | { reason, phase, taskId }（仅诊断）
```

`taskToken` 结构：

```js
{
  id: 1,              // 单调递增；仅用于诊断/断言
  active: true,       // 应用层令牌是否有效；false = 已被明确终止
  phase: "pending"    // "pending" | "playing" | "paused"
}
```

- 每次创建新阅读任务时 `id = ++state.readTaskSeq`。
- 同一阅读任务的**暂停、恢复、切音色、同句重试**均不创建新 token，`id` 不变；
  `phase` 只表示任务阶段，不决定任务身份。
- 令牌身份比较用**对象同一性**：`state.currentTaskToken === token`。
- `active=false` 表示任务已被明确终止；终止后不得再恢复为 `true`。
- `phase` 流转：
  - 创建 → `pending`（已写入 `currentTaskToken`，尚未 `reader.play()` 成功）；
  - `reader.play()` 成功进入播放 → `playing`；
  - 有效 Reader 暂停回调 → `paused`；
  - 有效恢复回调 → `playing`；
  - 终止由 `finishReadTask` 清空，不新增终态 phase。
- **`phase` 不等于 `reader.rev`**：暂停断点或切音色可令 `reader.rev++`，token 对象与 `id` 不变。

### 2.2 Reader `ownerToken` 归属与异步守卫契约（R1.2 修订）

Reader 对外契约分两层保护，缺一不可：

- **第一层（Reader 执行层，第一责任方）**：所有异步入口携带创建时的 `rev`（需要时含完整
  `{ taskRev, leaseEpoch, opToken }` 三元组 guard）；执行任何状态变更前校验其仍有效，
  失效操作不得调用 `setState()`、不得发出 `onStateChange()`。同一任务内旧 `rev` 的迟到回调
  在 Reader 内部被拦下，不进入应用层。
- **第二层（应用任务层，额外防线）**：应用层收到回调后再校验 `ownerToken` 同一性、
  `ownerToken.active === true`、`meta.rev === reader.getExecutionRev()`；全部通过才可作为
  当前任务事件处理。即使旧代次回调意外到达，也无法通过校验。

#### 2.2.1 启动接口与归属令牌

```js
reader.play(text, { ownerToken: taskToken })
```

- `text`：要朗读的当前权威文本；Reader 在一次调用内完成停止旧播放、切句并启动新执行代次
  （内部仍分配新的 `rev`）。内部清理旧播放若产生 IDLE 回调，`ownerToken=null`（见 2.2.3）。
- `ownerToken`：稳定的应用层任务令牌；Reader 保存为当前任务的归属令牌并原样回传，不解读其结构。
  暂停、恢复、切音色、同句重试不更换 `ownerToken`。
- 兼容性：现有测试/夹具的无参 `reader.setText(text) + reader.play()` 仍可保留，
  此路径 `ownerToken` 视为 `null`；应用产品路径必须使用 `play(text, { ownerToken })`。
- `play()`（无 ownerToken）与 `setText(text)` 产生/保留的归属为 `null`。
- `setText(text)` 可以是兼容/数据更新接口（内部先 `stop()`），但**不得承担应用层任务清理职责**（见 Q6）。

#### 2.2.2 Reader 暴露当前有效执行代次

```js
Reader.prototype.getExecutionRev = function () { return this.rev; };
```

- `reader.getExecutionRev()` 是**只读**查询，返回 Reader 当前有效执行代次；唯一权威存储仍是
  Reader 内部的 `this.rev`。产品应用层只通过该方法读取，不得写入；现有测试直接读 `reader.rev`
  保持兼容。
- 执行代次只由 Reader 内部推进：`play()` / 带文本的 `play(text, {ownerToken})` 起播、`setVoice()`
  播放中重启、暂停 200ms 断点路径、`stop()`、`not-allowed` 处理等分支中的 `rev++`。
- **`meta.rev` 与 `getExecutionRev()` 同源**：`setState(s, err, meta)` 内用同一个 `this.rev`
  构造 `meta.rev`，并在同一调用栈**同步**调用 `onStateChange(s, err, meta)`；不得延后到
  microtask、Promise、timer 或下一轮事件循环。`onStateChange` 执行期间 Reader 不得再改 `rev`，
  因此应用层在回调内读取 `reader.getExecutionRev()` 必与 `meta.rev` 相等。
- 对在通知前先自增 `rev` 作废旧代次的分支（如 `not-allowed`：校验通过 → `rev++` → 发 ERROR），
  `meta.rev` 取**发出时点**的当前代次（自增后的值），而非被作废的旧代次。

#### 2.2.3 回调元数据

```js
onStateChange(state, err, meta)
// meta = { ownerToken, rev, status, reason }
```

| 字段 | 说明 |
|---|---|
| `ownerToken` | 启动时传入的令牌对象原样回传（对象同一性）。有效任务回调（`playing` / `paused` / 自然结束或有效中断的 `idle` / 真实 `error` / `not-allowed` 等）均携带当前任务的 `ownerToken`。`stop()` / `setText()` 等显式清理产生的 IDLE 回调 `ownerToken=null`（不得作为任务结束依据）。 |
| `rev` | 发出回调瞬间 Reader 的当前有效执行代次，恒等于 `reader.getExecutionRev()`（见 2.2.2）。暂停断点 `rev++`、恢复、切音色后可以变化；旧代次 `rev` 不会出现在有效任务回调中。 |
| `status` | 恒等于 `state` 参数：`"playing"` / `"paused"` / `"idle"` / `"error"`。 |
| `reason` | 细分原因：`"playing"`、`"resumed"`、`"paused"`、`"natural"`、`"stopped"`、`"interrupted"`、`"canceled"`、`"error"`、`"not-allowed"` 等（仅用于诊断/测试/具体反馈，不替代令牌与 rev 校验）。 |

**状态回调出口规则**：

- `onStateChange` 是 Reader 向应用层通知任务相关状态的**唯一出口**，且只能由 `setState` 发出。
- 每个有效任务回调必须携带完整 `meta`；`meta` 缺失、畸形或 `status !== state` 时，应用层按
  无效回调忽略（不改变 token/phase/AutoLock），不得猜测归属。
- `meta.ownerToken=null` 只允许来自显式清理（`stop()`/`setText()` 内部 `stop()`）或兼容无令牌路径；
  应用层只可做被动 UI 状态同步，绝不能据此调用 `finishReadTask`、清 `currentTaskToken` 或解锁。
- 自然结束（最后一句 `onend` → `speakSentence(index+1)` 命中 `index >= sentences.length` → IDLE）
  与真实错误（含 `not-allowed`、终次重试失败）必须携带该任务 `ownerToken` 与当时 `rev`。
- `stop()` 立即 `rev++`、cancel 并进入 IDLE，其回调 `ownerToken=null`、`rev` 为自增后的当前代次；
  应用层必须已先行显式清理令牌，且此回调不参与终止判定。
- 新 `play(text, { ownerToken: B })` 后，旧任务 A 的任何迟到回调要么被 Reader 守卫丢弃（第一层），
  要么即便到达应用层也因 `ownerToken`/`rev` 不匹配被拒绝（第二层）。

#### 2.2.4 Reader 异步入口守卫规则（第一层，必须覆盖全部异步入口）

1. **创建时捕获**：每个异步操作在创建时捕获执行上下文，至少包含创建时的 `rev`；需要操作级互斥的
   定时器同时捕获完整三元组 `captureGuard() = { taskRev: this.rev, leaseEpoch, opToken }`；
   utterance 回调闭包捕获 `(taskRev, index)`。不得在回调触发时再读取“当前 rev”作为创建代次。
2. **执行前校验**：异步入口在做任何状态变更、提交 `speak()`、推进句子、调用 `setState()` /
   发出 `onStateChange()` 或调用其他面向应用层的功能回调（`onSentence` / `onSpeakSubmit` /
   `onSpeakStart` / `onRetry`）之前，必须验证捕获的 `rev === reader.getExecutionRev()`；
   捕获完整 guard 的还须 `leaseEpoch` 与 `opToken` 全部匹配（沿用 `guardValid()` 语义）。
3. **失效操作完全作废**：任一字段失配即直接返回——不得改 `state`、`currentIndex`、`submittedInTask`、
   `pauseMode` 等任何 Reader 状态，不得调用 `setState()`，不得发出 `onStateChange()`，不得提交
   新 `speak()`。只允许累加 `metrics.staleEvents` / `metrics.staleDrops` 及调用诊断用
   `onStaleCallback`（诊断回调不得参与任务生命周期/AutoLock 判定）。
4. **取消定时器只是优化**：`clearTimeout` 不能替代守卫——已排入事件循环的回调仍必须通过校验；
   守卫是唯一权威。
5. **通过后的通知**：通过校验后经 `setState(s, err, meta)` 发出回调；`meta.rev` 取发出时点
   `this.rev`，`meta.ownerToken` 取当前任务的归属令牌；`onStateChange` 同步执行，期间不改 `rev`。

**必须纳入守卫的异步入口清单**（现有实现已有的按现状提升为正式契约；新增异步入口必须按此办理）：

| 异步入口 | 创建时捕获 | 执行前校验（失配即完全丢弃，不发状态事件） |
|---|---|---|
| SpeechSynthesis `onstart` | `(taskRev, index)` | `rev === taskRev`；失配不调用 `onSpeakStart`、不改状态 |
| SpeechSynthesis `onend` | `(taskRev, index)` | `rev === taskRev`；失配不推进 `currentIndex`、不调用 `speakSentence`、不发回调；通过后推进下一句或最后一句发自然结束 IDLE |
| SpeechSynthesis `onerror` | `(taskRev, index)` | `rev === taskRev`；失配不重试、不置 ERROR、不发回调；通过后才处理 `interrupted/canceled`、瞬态重试、`not-allowed`、真实错误 |
| 首句启动延迟 `pendingTimer`（100ms，`play` 内） | `taskRev` | 触发时 `rev === taskRev && state === PLAYING`；失配不 `speakSentence`、不发回调 |
| 暂停后 200ms 状态验证 timer（`pause` 内） | `captureGuard()` 三元组 | `guardValid(guard) && state === PAUSED`；失配不置 `pauseMode`、不 `rev++`、不 cancel、不发回调 |
| 2s 瞬态重试 timer（`onerror` 内） | `captureGuard()` 三元组 | `guardValid(guard) && state === PLAYING`；失配不 `speakSentence`、不发 `onRetry`/状态回调 |
| 恢复重排队 timer（100ms，`resume` 未提交分支） | `captureGuard()` 三元组 | `guardValid(guard) && state === PLAYING`；失配不提交、不发回调 |
| 恢复断点续读 timer（100ms，`resume` 断点分支） | `captureGuard()` 三元组 | `guardValid(guard) && state === PLAYING`；失配不提交、不发回调 |
| `setVoice` 播放中重启 timer（100ms） | 新 `taskRev` | `setVoice` 内 `++rev` 作废旧代次并取消旧 timer；触发时 `rev === taskRev && state === PLAYING`；失配不提交、不发回调（`ownerToken` 不变） |
| 其他任何可能跨执行代次执行的异步回调/timer | 创建时 `rev`（必要时完整 guard） | 先校验后代；未纳入守卫的异步入口不得合入 |

### 2.3 令牌校验、唯一终止入口与应用层二次校验

```js
function isCurrentReadToken(token) {
  return !!token &&
         state.currentTaskToken === token &&
         token.active === true;
}

// 唯一应用层终止入口：幂等、只清理自己的 token
function finishReadTask(token, reason) {
  if (!token || token.active !== true) return false;   // 已终止/无效 → 无操作
  token.active = false;                                // 1. 先使旧 token 失效
  if (state.currentTaskToken === token)                // 2. 仅当仍指向旧 token 才清空
    state.currentTaskToken = null;
  return true;
}
```

**应用层回调二次校验（第二层，额外防线）**：

```js
// 有效任务回调的三重校验：ownerToken 同一性 + active + 当前 Reader 执行代次
function isCurrentReaderMeta(meta) {
  var t = state.currentTaskToken;
  return !!meta &&
         !!t &&
         meta.ownerToken === t &&
         t.active === true &&
         meta.rev === reader.getExecutionRev();
}
```

`onStateChange(s, err, meta)` 的应用层处理契约：

1. **显式清理回调**（`meta && meta.ownerToken === null`）：仅可同步被动 UI 字段
   （如 `state.readerState`）；不得调用 `finishReadTask`、不得改 `currentTaskToken`/`phase`、
   不得影响 AutoLock（AutoLock 只由 token 派生，不由 `readerState` 推导）。
2. **有效任务回调**（`isCurrentReaderMeta(meta)` 为真且 `meta.status === s`）：才允许按
   `meta.status` 更新 `token.phase` 或调用 `finishReadTask(token, meta.reason || meta.status)`：
   - `"playing"`（`reason`：`"playing"` / `"resumed"`）→ `token.phase = "playing"`；
   - `"paused"` → `token.phase = "paused"`；
   - `"idle"`（自然结束或有效引擎中断）→ `finishReadTask(token, meta.reason || "natural")`；
   - `"error"`（真实错误 / `not-allowed`）→ `finishReadTask(token, meta.reason || "error")`。
3. **其余一律拒绝**（`meta` 缺失/畸形、`ownerToken` 不匹配、`token.active !== true`、
   `meta.rev !== reader.getExecutionRev()`、`status !== s`）：完全忽略，不得修改 `currentTaskToken`、
   `phase`、AutoLock 或 `readerState`；最多记录诊断计数，不参与任何业务判定。
4. 应用层不得缓存“上次 `meta.rev`”作为权威，也不得把 `reader.rev` 当作任务 ID；每次回调都在
   处理时以 `reader.getExecutionRev()` 做当前代次比较（2.2.2 的同步调用契约保证二者同源）。
5. `finishReadTask` 仍只按 token 自身（`active === true` + 对象同一性）幂等清理；二次校验失败时
   不得走任何终止路径——包括不能解锁、不能清 `currentTaskToken`。
6. 同一阅读任务内 `reader.rev` 可变（暂停断点/恢复/切音色），因此应用层只要求 `meta.rev`
   等于**发出时点**的 `getExecutionRev()`，不要求它在任务生命周期内保持不变；任务归属只由
   `ownerToken` 同一性决定。

- `finishReadTask` 对旧令牌、已失效令牌调用均为无副作用 no-op，绝不清除新令牌。
- 所有终止路径统一顺序：
  1. 先使旧 token 失效（`finishReadTask`）；
  2. 再清除 `currentTaskToken`（仅当它仍指向旧 token）；
  3. 再调用 `reader.stop()`（或进入新任务交接）；
  4. 旧任务产生的异步回调不得影响之后创建的新 token（Reader 第一层守卫 + 应用层三重校验拦截）。
- 应用层已明确发出终止命令时**立即**使 token 失效，不等待 `reader.stop()` 的 IDLE 回调；
  `reader.stop()` 的回调只作状态同步，不是应用层任务结束的唯一依据。

### 2.4 派生判定（锁的唯一定义）

```js
function isReadTaskActive() {
  var t = state.currentTaskToken;
  return !!t && t.active === true &&
         (t.phase === "pending" || t.phase === "playing" || t.phase === "paused");
}
function autoLockActive() {
  return state.autoLock === true && isReadTaskActive();
}
```

- 不维护第二个 `locked` 布尔量。
- `pending` 也持有锁：任务交接与起播申请窗口同样禁止自动广播插入，消除解锁空档。
- 暂停 `phase="paused"` 仍持有锁；暂停不算结束。
- `state.autoLock` 运行期开→关/关→开立即改变派生结果，不停止/重启当前任务、不改文本。
- `currentTaskToken` 为 null 或 `active=false` 时无锁。

### 2.5 任务交接（新任务取代旧任务，锁无空档）

任何新起播（含手动导入及时语音开启、替换旧任务的新 `startRead`、快速连续替换）统一走交接顺序：

```text
旧任务有效 (token A)
  ↓  新任务申请：分配 token B（id 递增、active=true、phase="pending"）
  ↓  state.currentTaskToken = B          ← 新 pending token 先建立，锁无空档
  ↓  finishReadTask(A, "replace")        ← 仅使 A.active=false；当前已是 B，不清除 B
  ↓  reader.stop()                       ← 旧播放清理（IDLE 回调 ownerToken=null，被忽略）
  ↓  acquireLease(...)                   ← 响应额外校验 token B 仍是 current 且 active
  ↓  成功：state.leaseHeld=true；reader.play(state.text, { ownerToken: B })；B.phase="playing"
```

- 若 `acquireLease` 失败/被拒/超时，或 `reader.play()` 启动失败（空句/无 speech 等）：
  `finishReadTask(B, reason)` → `currentTaskToken=null` → 解锁，并走既有错误反馈/挂起语义。
- 若在 `acquireLease` 在途时又发生新的替换（T15 连续快速替换）：
  - 新的手动导入且 `timelyVoice` 开启：先建立并安装 C（`current=C`），再 `finishReadTask(B)`、
    `reader.stop()`，按本节顺序申请 Lease 起播；在途的 B 迟到响应因 `current !== B` 被丢弃。
  - Paste / Drop 成功替换（Q1/Q5）：先完成净化、长度检查并写入新文本，成功后
    `finishReadTask(B, "replace")` + `reader.stop()`，不建立新 token、不自动起播、无残留锁；
    若其前置步骤失败则 B 仍有效、锁保持。
  - 旧回调携带 A/B 的 `ownerToken` 均无法影响后续令牌或新任务；B 在途的 `acquireLease`
    响应到达时必须校验 `isCurrentReadToken(B)`，失败/替换后一律丢弃。
- 普通 `startRead("auto")` 被 Lease 拒绝而挂 `pendingRead` 时：
  先 `finishReadTask(B, "auto-denied")` 撤销本次 pending token（无锁、无令牌），
  按既有 `pendingRead` 语义等待手势/释放事件；下一次真正起播重新分配新 token。
- `startRead` 进入前既有守卫（空文本、超限、语音清单为空 `pendingStart`）仍按现状返回，
  不建立 token。

---

## 3. 完整任务终止路径

| 路径 | 旧任务处理 | AutoLock |
|---|---|---|
| 自然结束（最后一句 `onend` → IDLE，有效 `ownerToken`；含有效引擎中断 IDLE） | 通过三重校验后 `finishReadTask(currentToken, meta.reason \|\| "natural")` | 解除 |
| 用户 Stop | 立即使 token 失效（`finishReadTask`），再 `reader.stop()` | 解除 |
| 真实播放错误（含终次重试失败） | 有效 `ownerToken` 回调 → `finishReadTask(token, "error")` | 解除 |
| `not-allowed` | 有效 `ownerToken` 错误回调 → `finishReadTask(token, "not-allowed")` | 解除 |
| `loseLease` / Lease preempting | 立即使 token 失效，再 `reader.stop()`（不依赖 IDLE 回调） | 解除 |
| Host 断线重连（wasConnected → disconnected） | 先使 token 失效，再 `readStopGen++`、`reader.stop()`；重连不自动恢复旧任务 | 解除 |
| 手动导入成功，`timelyVoice` 关闭 | 成功提交文本后终止旧任务；`reader.stop()`/不自动起播 | 解除 |
| 手动导入成功，`timelyVoice` 开启 | 先建立新 pending token 为 current，再失效旧 token → stop → acquire → play | 保持锁（交接无空档） |
| 手动导入失败 / 重复交付 `apply=false` | 不改动旧任务、文本与 reader | 保持原状态 |
| Paste 成功替换（净化、长度、写入均成功） | 终止旧任务 + `reader.stop()`，不自动起播（无论及时语音） | 解除 |
| Drop 成功替换（净化、长度、写入均成功） | 同 Paste | 解除 |
| Paste / Drop 失败（净化失败、超限、文件 Drop 等） | 不改动旧任务、文本、textarea、reader | 保持原状态 |
| 自动广播在解锁态被接受，`timelyVoice` 关闭 | 成功提交文本后终止旧任务 + stop，不自动起播 | 解除（本来未锁） |
| 自动广播在解锁态被接受，`timelyVoice` 开启 | 成功提交文本后交接到新 pending token（等同新起播） | 新任务按新 token 上锁（若 autoLock 开） |
| 新起播 `acquireLease` / `reader.play` 失败 | 终止本次 pending token | 解除 |
| 及时语音 ON→OFF（pending / playing / paused） | 立即使 token 失效（`finishReadTask`）→ 清自动路径（`readStopGen++`、`pendingRead`、`leasePending`、auto 的 `pendingStart`、`autoTask=false`）→ `reader.stop()`；不修改 `state.autoLock` | 解除（当前任务结束；AutoLock 开关独立） |
| 普通 `setText()` / textarea 编辑（输入、删除、选区、同步） | 不终止任务 | 保持原状态 |
| 暂停 | 不终止任务，token 不变（`phase="paused"`） | 保持锁 |
| 恢复 | 沿用原 token（`phase="playing"`；Reader `rev` 可变） | 保持锁 |
| 切换音色 | 沿用原 token（Reader `rev++`） | 保持锁 |
| 同句瞬态重试（首次） | 沿用原 token | 保持锁 |
| 旧任务迟到 `onend` / `onerror` / `IDLE` 或旧 timer / 重试 / 恢复 / 音色重启 | Reader 第一层守卫丢弃（不调用 `setState`/不发 `onStateChange`）；若意外到达应用层，三重校验拒绝（`ownerToken` / `active` / `meta.rev`） | 不影响新任务 |
| `autoLock` 运行中开→关 / 关→开 | 不改任务 | 派生判定立即生效 |

手动导入的事务顺序（`timelyVoice` 开启，Q2/Q5）：

```text
旧任务 A 有效
  ↓  手动导入请求 → clipboard.changed（manualRid 存在，豁免锁）
  ↓  净化 + 长度校验 + imp.onDelivery accept/apply 成功（失败则原地返回，A 不受影响）
  ↓  建立新 pending token B，state.currentTaskToken = B
  ↓  finishReadTask(A, "replace")（A.active=false；当前仍是 B）
  ↓  停止旧 reader / 更新文本状态（state.text、textRevision）
  ↓  acquireLease（响应校验 B 仍为 current 且 active）
  ↓  成功：reader.play(state.text, { ownerToken: B })，B.phase="playing"
  ↓  失败：finishReadTask(B, reason)，当前清空，按既有错误路径反馈
```

- 若 `timelyVoice` 关闭：不建立 B；成功提交文本后 `finishReadTask(A, "replace")` + 停止 reader，解锁。
- 若手动导入处理失败或 `imp.onDelivery` 返回 `apply=false`：不进入替换事务，A、文本、锁均不变。
- 新任务建立前旧任务仍有效；建立 B 后任何时刻 `autoLockActive()` 均为 true（若开关开启），
  自动广播没有插入空档。若最终起播失败，再明确终止 B 解锁。
- **及时语音 ON→OFF 与 AutoLock 相互独立**：ON→OFF 会终止当前任务（副作用）并解锁，
  但**不修改 `state.autoLock` 的开关值**；它不是“关闭 AutoLock”。关闭后 `pendingRead`、
  `leasePending`、`pendingStart(auto)` 等自动路径状态须一并清理，旧任务迟到回调经第一层守卫与
  第二层三重校验均无法影响之后新建的任务。断连终止后也不自动恢复旧任务。

---

## 4. 自动广播统一丢弃门

### 4.1 统一业务判断

自动交付（不带 `manualRid` 的 `clipboard.changed`）必须经过同一个页面侧业务判断，而不是只在某条
事件分支里临时写条件。R1.2 要求将该判断实现为单一共享函数（例如 `discardLockedAutoDelivery(data)`），
所有自动交付路径入口均调用它：

- 正常剪贴板广播（无 `requestId`）；
- 重连后的 `sync` 补发 / Host 同步过程中的重新投递（无 `requestId`）；
- 未来新增的任何自动交付通道（必须复用同一入口，禁止绕过）。

`manualRid !== null` 的手动定向交付不经过丢弃门（豁免），但仍走完整净化与长度检查。

### 4.2 放置位置与丢弃语义

在 `clipboard.changed` 处理器中，更新 `lastEventSeq` 之后、判断 `data.tooLong` 与文本/净化之前：

```js
var manualRid = (imp && typeof data.requestId === "number") ? data.requestId : null;
if (manualRid === null && autoLockActive()) {
  state.autoLockDiscardCount++;
  state.autoLockLastDiscard = {
    reason: "autoLock",
    phase: state.currentTaskToken ? state.currentTaskToken.phase : null,
    taskId: state.currentTaskToken ? state.currentTaskToken.id : 0
  };
  return;                         // 完全丢弃：无任何业务状态变更
}
```

**丢弃语义（全部满足）**：

- 不写 `state.text`、不增 `textRevision`、不调用 `reader.play/stop/setText`；
- 不碰 `overLimitChars`、不清/不改 `pendingRead`/`leasePending`、不写导入反馈行；
- **不排队、不缓存、不解锁**；
- 不向 Host 发送任何 RPC（Host 已按既有逻辑完成广播；页面静默忽略）；
- 超长自动广播（`data.tooLong`）同样在 `tooLong` 处理之前被丢弃，不进入超限提示流程；
- 重复文本（`text === state.text`）在锁内仍走丢弃分支，结果与既有“无变化”一致且不扰动文本状态；
- 诊断计数/最近丢弃记录只用于观察与测试，**不参与任何业务判断**；
- 不新增 UI 提示、弹窗、状态栏文案或布局。

**锁外**（无活动任务或 `autoLock` 关）自动广播完全保持现状：净化 → 比较 → 替换 →
`timelyVoice` 开则新起播，否则只更新文本。

### 4.3 事件序号推进与不可恢复丢弃语义

- `lastEventSeq` 在 `clipboard.changed` 处理器入口、丢弃门之前更新（与 `lease.changed` 共用 Host
  单调事件序号）；`sync` 请求携带页面的 `lastEventSeq` 用于 Host 对账补发。
- 因此，**自动广播在 AutoLock 锁定期间被丢弃时，事件序号仍然推进**：正常长度、超长
  （`tooLong`）、`sync` 补发、重复文本一律如此。被丢弃的事件已被页面确认“见过该序号”，
  **不会因为解锁而重新进入页面，也不会被后续 `sync` 补发**。
- 这是**有意的不可恢复丢弃语义**（不可重放、不缓存、不排队、不补读），不是临时忽略，也不是
  延迟到解锁后处理；解锁后页面只接收之后产生的新事件。
- 不引入任何待补发队列/缓存，也不因丢弃改写或回退 `lastEventSeq`。测试见 §8.2 T11：
  锁定期间 `sync` 补发被丢弃，且解锁后再次 `sync` 不重放此前被丢弃的事件。

### 4.4 输入类型与锁定期行为

| 输入类型 | 锁定期间行为 |
|---|---|
| 自动广播，正常长度 | 丢弃 |
| 自动广播，超长（`tooLong`） | 丢弃（不触发 tooLong） |
| 自动广播，`sync` 补发 / 重新投递 | 丢弃（同上） |
| 手动导入 `manualRid` | 允许进入正常净化/长度/交付流程（豁免锁，不豁免校验） |
| Paste / Drop | 允许用户主动替换，按 §5 事务与 Q1/Q5 处理 |

---

## 5. Q1–Q6 正式裁定

| # | 裁定 | 设计约束 |
|---|---|---|
| Q1 | **Paste / Drop 成功替换后终止旧任务并解锁；不自动起播** | 净化、长度检查均成功且新文本成功写入 `state.text` 与 textarea 后：终止旧任务（`finishReadTask(oldToken, "replace")`）→ `reader.stop()` → AutoLock 解除。即使 `timelyVoice` 开启也不自动开始朗读新文本。失败（净化失败、超限、文件 Drop 被拒绝、无文本等）不得结束旧任务或改变锁、text、textarea、reader。 |
| Q2 | **手动导入且 `timelyVoice` 开启：建立新 pending token，立即上锁，交接无空档** | 新 pending token 必须先建立并成为 `currentTaskToken`，旧 token 才可失效/清理（§2.5、§3）。`acquireLease` 或 `reader.play()` 失败则终止新 token、解锁并反馈实际错误。`timelyVoice` 关闭时只替换文本、不建立新任务；旧任务终止后解锁。 |
| Q3 | **锁定期间超长自动广播也完全丢弃** | 丢弃门位于 `tooLong` 处理之前；`manualRid` 手动定向交付豁免，但豁免不等于跳过正常长度与净化检查。 |
| Q4 | **不加 UI 提示，仅诊断计数** | 记录 `autoLockDiscardCount`、最近一次丢弃原因/阶段（`autoLockLastDiscard`），必要时含任务 ID；不弹窗、不改 textarea、不排队、不干扰朗读。诊断数据不参与业务判断。 |
| Q5 | **只有处理与写入成功后才清理旧任务（事务边界）** | Paste/Drop：原始文本 → 净化 → 长度检查 → 成功写入新文本 → 终止旧任务。手动导入：请求发出时不清理旧任务，必须等新文本通过处理并成功提交后再交接；失败或 `apply=false` 保持原 `state.text`/textarea/reader/锁。 |
| Q6 | **编辑 textarea 不解除 AutoLock** | 输入、删除、修改选区、textarea 与 `state.text` 同步均不改变任务令牌与锁。普通 `setText()` 不自动承担任务清理职责；只有成功提交的新文本替换事务或显式终止路径才能触发旧任务终止。 |

---

## 6. AutoLock 应用层状态机

```text
IDLE（无有效 taskToken）
  │ 开始阅读 / 建立 pending token
  ▼
LOCKED · PENDING（phase=pending，已持有当前 token，尚未 reader.play 成功）
  │ acquireLease + reader.play 成功
  ▼
LOCKED · PLAYING（phase=playing）  ◄──►  LOCKED · PAUSED（phase=paused）
  │       暂停：phase=paused，token 不变        恢复：phase=playing，token 不变
  │       切音色 / 同句重试：token 不变（reader.rev 可变）
  │
  │ 自然结束 / Stop / 错误 / not-allowed / loseLease / 断线 / 起播失败
  │ 及时语音 ON→OFF（PENDING / PLAYING / PAUSED 任一阶段均可触发）
  │   finishReadTask(currentToken) → 清 pendingRead/leasePending/pendingStart(auto) → reader.stop()
  ▼
IDLE（旧 token active=false，currentTaskToken=null；自动广播重新可接收；
      及时语音 ON→OFF 只结束任务与解锁，state.autoLock 开关值保持不变）

手动替换的特殊路径：
旧任务 A → 建立新 pending token B（current=B，立即持锁）→ A 失效 → 停止旧 reader
         → acquireLease → 成功：B 进入 PLAYING；失败：终止 B → IDLE
```

- `LOCKED · PENDING / PLAYING` 共同语义：自动广播丢弃；手动导入、Paste、Drop 仍可替换，
  但必须遵守事务边界。
- `LOCKED · PAUSED`：暂停不结束任务，继续丢弃自动广播；恢复沿用原 token。
- **及时语音 ON→OFF 终止路径**：无论当前处于 `LOCKED · PENDING`、`LOCKED · PLAYING` 还是
  `LOCKED · PAUSED`，关闭及时语音都立即 `finishReadTask(currentToken, "timely-off")` 使 token
  失效并清空 `currentTaskToken`，再清理自动路径状态（`readStopGen++`、`pendingRead=null`、
  `leasePending=false`、auto 的 `pendingStart=null`、`autoTask=false`）并 `reader.stop()`，进入
  `IDLE`。该路径**不修改 `state.autoLock`**：关闭及时语音只是终止当前任务并解锁的副作用，
  不等于关闭 AutoLock；两个开关语义独立。旧任务迟到回调无法影响之后新建任务。
- 有效任务回调只有通过 §2.3 三重校验（`ownerToken` 同一性 + `active` + `meta.rev ===
  reader.getExecutionRev()`）才可驱动 phase 更新或终止；`ownerToken=null` 的清理回调只做被动 UI 同步。
- 旧 token 失效后，其迟到自然结束/错误/`stop()` IDLE 回调均无法改变新 token 与锁状态；
  Reader 第一层守卫保证旧 `rev` 的异步操作连 `onStateChange` 都不会发出。
- 锁的生命周期只由当前阅读任务令牌决定，不由 textarea 内容变化或普通 `setText()` 决定。

---

## 7. 配置与界面

- **配置字段**：`AppConfig::autoLock = false`（`app/host/config.hpp`）；
  `configLoad` 严格恢复 `getBool("autoLock", false)`（仅字面 `true` 开启，缺失/类型不符/解析失败
  → `false`）；`configSave` 写入 bool；`config.get` 返回 `autoLock`；`config.set` 合并式写入——
  仅当载荷存在且为字面 bool 才更新（与 `stripMarkdown`/`stripUrls` 同模式）。
- **界面**：主窗口 `#textAuto`「文本自动处理」区新增第 4 个真实 checkbox：
  - `id="chkAutoLock"`、`data-textopt="autoLock"`；
  - 中文标签「读完当前段再接收」/ 英文「Finish current passage first」；
  - tooltip 说明「朗读或暂停期间，新复制的剪贴板内容不会替换当前文本；手动导入、粘贴、拖放不受影响」
    / 英文写清 manual override；
  - 点击即保存（复用 Stage A 的 click→change 时序与 `saveTextOption` 单字段补丁）；
  - 需要确认 `.text-auto-options` 现有 `flex-wrap` 布局对第 4 项换行的显示效果。
- **严格恢复与 Stage A 竞态保护**：
  - `state.autoLock = !!(cfg && cfg.autoLock === true)`；恢复/读取失败 → 默认关；
  - 必须把 `autoLock` 纳入 `cbaee72` 的逐字段 `textOptionTouched`：
    用户在本页面生命周期内已切换 `autoLock` 时，迟到的 `config.get` 响应不得覆盖其选择；
  - `change` 事件的 `data-textopt` 白名单包含 `"autoLock"`。
- **与 Stage A 基线的关系**：Stage A 验收基线为 `cbaee72`；当前工作区 `autoLock: false`
  仅是未提交 WIP 占位。实现阶段开始前必须基于已提交基线清晰隔离，且未经授权不得修改
  `app/host/web_embed.hpp` 或产品代码。

---

## 8. 测试计划（实现阶段执行，需另行授权）

### 8.1 单元测试（不依赖真实 TTS）

- 应用层令牌纯逻辑（可注入伪 reader 状态）：开始→持锁；暂停/断点 `rev++` 仍同 token/锁；
  自然结束/Stop/错误解锁；`finishReadTask` 幂等；旧令牌/已失效令牌调用为 no-op 且不清新 token；
  切音色/重试不换 token；pending 建立与失败清理。
- `reader.js` 归属与异步守卫契约（扩展 `app/tests/test-reader.js`）：
  - **元数据与代次同源**：`play(text, { ownerToken })` 的有效任务回调 `meta` 完整，`ownerToken`
    为传入对象同一性、`status === state`、`meta.rev === reader.getExecutionRev()`；
    `onStateChange` 同步调用，回调期间 `getExecutionRev()` 不变；`stop()` 的 IDLE 仅
    `ownerToken=null`；`not-allowed` 的 ERROR 携带自增后的当前 `meta.rev` 与原 `ownerToken`。
  - **同任务内 `rev` 变化**：暂停 200ms 断点路径 `rev++` 无 `onStateChange`；恢复后的 PLAYING
    `meta.rev` 为新代次；切音色 `rev++` 后新句回调仍携带原 `ownerToken` 与新 `rev`；自然结束
    在新 `rev` 下携带原 `ownerToken` 并被应用层正确接受。
  - **第一层守卫逐类过期测试**（每个用例在旧操作待触发期间执行使其过期的命令，记录该命令自身的
    同步效果后再让旧异步操作触发；断言没有来自旧操作的额外 `onStateChange`——spy 增量 0、
    `state`/`currentIndex`/`speakCalls` 不再变化，仅 stale 计数增加）：
    1. 旧 utterance `onstart` / `onend` / `onerror`（经 stop/替换/切音色/暂停断点使 `rev++`）；
    2. 旧首句启动延迟 `pendingTimer`（100ms 内 stop/替换/暂停/lease 丢失）；
    3. 旧暂停 200ms 状态验证 timer（窗口内 resume/stop/替换/切音色/lease 丢失）——不置
       `pauseMode`、不 `rev++`、不 cancel；
    4. 旧 2s 瞬态重试 timer（窗口内 stop/替换/暂停/切音色/lease 丢失）——不重试、不发 `onRetry`；
    5. 旧恢复重排队 / 断点续读 100ms timer（窗口内 stop/替换/新 pause/切音色/lease 丢失）；
    6. 旧 `setVoice` 播放重启 100ms timer（窗口内 stop/替换/再次切音色/暂停）；
    7. 任一过期操作的 `setState` / `onStateChange` spy 均无调用；过期回调即使已进入事件循环
       （`clearTimeout` 未及生效）也由守卫拦截。
  - **第二层应用校验**：对 `onStateChange` 注入伪造/迟到 meta——`ownerToken` 不匹配、`active=false`、
    `meta.rev` 为旧代次、meta 缺失或畸形、`status !== state`——均不得修改 token/phase、
    不得调用 `finishReadTask`、不得解锁；`ownerToken=null` 清理回调不改任务与 AutoLock；
    三重条件全部满足的 PLAYING/PAUSED/IDLE/ERROR 才分别更新 phase 或终止 token。

### 8.2 必测验收项 T1–T16

| 测试 | 必须证明 |
|---|---|
| T1 旧任务自然结束回调迟到 | 不能解锁新 token |
| T2 旧任务 Stop 后 IDLE 回调迟到 | 不能清除新 token |
| T3 暂停 200ms 后 `rev` 增加 | token 不变，锁不变 |
| T4 恢复后自然结束 | 新 `rev` 回调携带原 `ownerToken`，正确结束原 token 并解锁 |
| T5 切换音色导致 `rev` 增加 | token 不变，锁不变 |
| T6 Paste / Drop 净化失败或超限 | 旧任务继续朗读，锁保持，文本/textarea/reader 不变 |
| T7 Paste / Drop 成功替换 | 旧任务终止 + `reader.stop()`，不自动起播，锁解除 |
| T8 手动导入且 `timelyVoice` 开启 | 新 pending token 先建立、锁无空档，旧 token 失效后起播新任务并按新 token 上锁 |
| T9 新任务 `acquireLease` 失败 / `reader.play` 失败 | 新 token 失效，当前清空，正确解锁与反馈错误 |
| T10 锁定期间超长自动广播 | 丢弃，不触发 `tooLong`/超限状态，不改变文本 |
| T11 锁定期间 `sync` 补发与解锁后不重放 | ① 锁定期间收到 `sync` 补发/重新投递的自动事件经过同一丢弃门，完全丢弃、不改文本/reader/超限/pending 状态，且 `lastEventSeq` 仍推进；② 解锁后再次执行 `sync`（携带当前 `lastEventSeq`），此前被丢弃的事件不会重放、不触发文本变更或朗读 |
| T12 锁定期间手动导入 `manualRid` | 豁免锁，进入正常净化/长度/交付路径 |
| T13 用户编辑 textarea（输入/删除/选区/同步） | 不解锁，token 与锁保持 |
| T14 断线后重连 | 断连先废弃旧 token 再 stop；旧回调不能影响重连后新任务 |
| T15 连续快速替换两次 | A 正在播放，手动导入创建 pending B，B 尚未完成 `acquireLease` 时用户再次 Paste 替换：Paste 前置校验/写入失败则 B 与锁保持；成功后 B 被正确废弃（`finishReadTask(B)` + `reader.stop()`）、B 在途 `acquireLease` 响应被令牌校验丢弃；A 的迟到回调不能清理后续状态；无残留锁、无意外自动起播 |
| T16 及时语音 ON→OFF | 播放中（并分别覆盖 PAUSED 与 PENDING 阶段）关闭及时语音：立即 `finishReadTask` 使当前 token 失效、`currentTaskToken=null`、`reader.stop()`、AutoLock 解锁；`pendingRead`/`leasePending`/auto 的 `pendingStart` 等自动路径状态被清空、无旧任务残余；旧任务迟到的 `onend`/`onerror`/IDLE 不影响之后新建任务；`state.autoLock` 开关值保持不变（两个开关语义独立） |

### 8.3 场景与门禁补充

1. 默认值与 UI：`config.get` 中 `autoLock === false`；主窗口第 4 开关位于 `#textAuto` 且在设置弹窗外；
   点击开/关独立持久化、单字段 `config.set`、不覆盖另三个字段；label 文字点击与 `config.get` 竞态保护
   均覆盖。
2. 行为表：playing + 自动广播丢弃；paused + 自动广播丢弃；自然读完解锁；Stop 解锁；错误/`not-allowed`
   解锁；及时语音 ON→OFF 解锁（见第 3 项）；手动导入按钮与 `Ctrl+Shift+V` 在 playing/paused 期间均可
   替换并按 Q2 处理；粘贴/拖放按 Q1 处理；自动广播在锁外保持现状。
3. 及时语音 ON→OFF 专项：分别在 playing / paused / pending 期间关闭及时语音，断言当前 token 失效、
   `currentTaskToken=null`、`reader.stop()` 被调用、AutoLock 解除；`pendingRead`、`leasePending`、
   auto 的 `pendingStart` 等自动路径状态清空；旧任务迟到 `onend`/`onerror`/IDLE 不影响随后新建任务；
   `state.autoLock` 开关值在关闭及时语音前后不变（关闭及时语音 ≠ 关闭 AutoLock）。
4. 运行期切换 `autoLock` 关/开立即生效，不打断当前任务、不改文本/reader。
5. 序号推进与不可重放（T11 两点）：锁定期间被丢弃的自动事件（含超长与 `sync` 补发）仍推进
   `lastEventSeq`；解锁后再次执行 `sync`，此前已丢弃事件不会重放，不触发文本/textarea/朗读变化。
6. 回归：`autoLock` 默认关时现有四入口、S11–S13、clip/r2/autoplay 门禁保持原有行为；
   各夹具基线归位 `autoLock: false`。
7. 五道门禁（unit / clip / part4 / r2 / autoplay）+ `verify-embed.js` + Host Release 构建全绿。

---

## 9. 预计改动边界（实现阶段，需单独授权，独立提交）

| 文件 | 内容 |
|---|---|
| `app/web/js/reader.js`（+ `app/tests/test-reader.js`） | `play(text, { ownerToken })` 归属契约；`getExecutionRev()` 只读暴露当前代次；`onStateChange` 同步携带 `{ ownerToken, rev, status, reason }`；将现有 `rev` / 三元组 guard 提升为覆盖全部异步入口（utterance 回调、各 timer、音色重启等）的正式守卫契约，过期操作不 `setState`/不发回调；`stop()` 不提供任务终止所有权 |
| `app/web/js/app.js` | `taskToken` 状态、`isCurrentReaderMeta` 三重校验（`ownerToken` 同一性 + `active` + `meta.rev === reader.getExecutionRev()`）、`isCurrentReadToken`、`finishReadTask`、派生 `autoLockActive`、任务交接与新 `startRead`、自动交付统一丢弃门、手动导入/Paste/Drop 事务边界、各终止路径清令牌（含及时语音 ON→OFF）、`config.get` 严格恢复 + `textOptionTouched.autoLock`、第 4 开关事件 |
| `app/web/css/app.css` | 视需要调整 `.text-auto-options` 对第 4 项的换行布局 |
| `app/host/config.hpp` / `config.cpp` / `rpc.cpp` | `autoLock` 字段、严格读取/保存、`config.get` 返回、合并式 `config.set` |
| `app/tests/reader/index.html`、`app/tests/part4-test.ps1` | §8.2 T1–T16 与 §8.3 集成场景/断言；其它夹具基线归位 |
| `app/host/web_embed.hpp` | 授权实现后按最终 web 文件重新生成并校验 |
| `README.md` / 本设计稿 | 实现交付后更新状态与说明 |

不修改 RPC 白名单、不修改导入协议、不修改 Host 自动导入 gate、不引入持久化队列、
不改变 Stage A 已验收基线行为（`autoLock` 默认关时零回归）。

---

## 10. 修订记录

| 版本 | 日期 | 修订 |
|---|---|---|
| R1 | 2026-12-17 | 初版设计评审稿：派生锁、应用层令牌雏形、行为表、Q1–Q6 开放问题 |
| R1.1 | 2026-12-17 | 按评审裁定定稿：①明确双令牌模型——应用层稳定 `taskToken {id,active,phase}` 与 `reader.rev` 严格分离；Reader `play(text,{ownerToken})` 与回调 `{ownerToken,rev,status,reason}` 归属契约；`finishReadTask` 唯一幂等终止入口与显式终止顺序；②Q1–Q6 全部裁定落稿（Paste/Drop 事务与不自动起播、手动导入新 pending token 无空档交接、超长广播丢弃、仅诊断计数、成功写入后才清旧任务、textarea 编辑不解锁）；③补全任务终止路径表（含 loseLease、断连、普通 setText、暂停/恢复/切音色等）；④自动交付统一丢弃门涵盖 sync 补发与 tooLong 前置；⑤AutoLock 应用层状态机；⑥新增 T1–T15 必测项（含连续快速替换两次） |
| R1.2 | 2026-12-17 | 按 R1.1 正式复审「有条件通过」完成三项必须修订与一致性补齐：①§0/§2.2 将 Reader `rev` 守卫提升为覆盖全部异步入口（utterance onstart/onend/onerror、100ms 首句 timer、暂停 200ms 验证、2s 重试、恢复重排队/断点 timer、setVoice 重启及任何新异步入口）的正式契约——创建时捕获、执行前校验、失效不得 `setState`/发 `onStateChange`；明确 `getExecutionRev()` 只读暴露、同步 `onStateChange` 且 `meta.rev` 恒等于发出时点当前代次；②§2.3 增加应用层第二道防线 `isCurrentReaderMeta`：`ownerToken` 同一性 + `active` + `meta.rev === reader.getExecutionRev()` 三重校验，规定 `ownerToken=null` 清理回调与无效回调处理；③§3/§6/§8 补齐及时语音 ON→OFF 终止路径（PENDING/PLAYING/PAUSED 均可触发，清自动路径状态、`reader.stop()`、解锁，且不修改 `state.autoLock`）并新增 T16 及场景断言；④§4.3 明确 `lastEventSeq` 在丢弃门之前推进、被丢弃自动事件解锁后不会经 `sync` 重放（有意不可恢复丢弃）；T11 拆分两点；§8.1 增加各异步入口过期测试与应用层二次校验测试，§8.3 增加序号不重放断言；§9 同步改动边界 |

---

## 11. 实现与验收记录（非设计变更）

> 本节仅记录实现与验收事实，不修改 R1.2 设计正文。

| 项 | 记录 |
|---|---|
| 产品提交 | `cef4d8fa783c9adcd009e6dcc7dc5e96ac53586a` |
| 测试提交 | `b68093e693c73459fc320b36ea5d1225b2d7cd0c` |
| 日期 | 2026-12-19 |
| 单元测试 | 四套件 164 项：app-task 62/62、reader 31/31、import-fail 6/6、normalize 65/65 |
| 集成门禁 | 113/113 PASS：part4 56/56、clip 18/18、r2 25/25、autoplay 14/14；`sync_timeout=0` |
| 交付范围 | 自动广播丢弃门、统一文本替换事务（手动导入/Paste/Drop）、Reader 故障状态与恢复、Host testMode 诊断（`CLIP_MSG`/`CLIP_RESULT`/`CLIP_CONFIG`） |
| 边界说明 | `autoLock` 默认关闭；锁定期自动广播丢弃，但手动导入、Paste、Drop 仍可替换；Host 诊断仅 testMode 生效，不记录正文 |
