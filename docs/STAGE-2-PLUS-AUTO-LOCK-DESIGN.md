# Stage 2.x — 读完当前段再接收（autoLock）状态机设计稿 R1.1

状态：**设计定稿 R1.1（仅设计，未编码）；Q1–Q6 已裁定；待最终复审；实现需另行授权**
来源：Stage A 之后的追加需求（`autoLock`，配置标签「读完当前段再接收」）；R1 评审裁定
前置：`STAGE-2-PLUS-TEXT-NORMALIZATION-DESIGN.md`（统一入口 `processIncomingText` 与四入口）、
`STAGE-2-AUTO-IMPORT-MODE-DESIGN.md`（`autoImport` 语义）、`STAGE-2-AUTO-READ-DESIGN.md`（及时语音）
相关代码（只读核实）：`app/web/js/reader.js`、`app/web/js/app.js`、`app/host/config.{hpp,cpp}`、`app/host/rpc.cpp`

> 本稿只做设计定稿：不修改产品代码、不修改 embed、不进入实现阶段。
> 当前工作区 `autoLock: false` 仍是未提交 WIP 占位，不属于任何已验收基线。

---

## 0. 结论先行

- `autoLock` 默认关；开启后，**在朗读任务进行中（pending / playing / paused）自动广播到达一律丢弃**，
  不排队、不覆盖、不打断当前任务。任务自然读完 / 用户 Stop / 朗读错误 / Lease 丢失 / 断线后解锁。
- **手动导入（按钮与 `Ctrl+Shift+V` 同路）、粘贴、拖放不受锁定限制**，允许替换；
  但只有处理与写入成功后才终止旧任务（事务边界），失败的替换不改变旧任务与锁。
- **两层身份严格分离**：
  - 应用层 `taskToken { id, active, phase }`：一次完整阅读任务的身份，决定 AutoLock 是否有效；
    暂停 / 恢复 / 切音色 / 同句重试不改变令牌。
  - `reader.js` 的 `reader.rev`：内部播放/续读执行代次，只用于屏蔽旧播放回调；**不是任务 ID**。
  - Reader 回调携带 `{ ownerToken, rev, status, reason }`；应用层只接受
    `ownerToken === currentTaskToken && ownerToken.active === true` 的回调。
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
| 状态回调 | `Reader.onStateChange(state, err)` 目前**不带任务归属**；应用层 `state.readerState` 由它同步。R1.1 要求增加 `ownerToken` 归属元数据。 |
| 入口 | `clipboard.changed` 处理器内 `manualRid = (imp && typeof data.requestId === "number") ? data.requestId : null` 区分手动定向交付与自动广播（无 requestId，含 `sync` 对账补发）。当前先处理 `tooLong`，再净化/比较；替换成功调用 `reader.setText(text)`，仅 `state.timelyVoice === true` 时 `startRead("auto")`。Paste/drop 走 `insertFromIncoming → processIncomingText → ta.value → commitText`，当前不触碰 reader。 |
| 起播 | `startRead(kind)`：`readIntent++` + `readStopGen` 捕获 → 异步 `acquireLease` → 校验 intent/stop → 若 auto 被拒挂 `pendingRead` → 成功则 `reader.setText(state.text)`、`state.leaseHeld = true`、`reader.play()`。**只有走到 `reader.play()` 才真正开始 reader 播放**；但应用层阅读任务从建立 pending token 起就存在。 |
| Lease 丢失 / 断连 | `loseLease()` 当前直接 `reader.stop()`；`lease.changed` preempting 路径直接 `reader.stop()`；断连处理 `readStopGen++`、`leaseHeld=false`、`reader.stop()`。R1.1 要求这些路径先显式使 token 失效。 |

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

### 2.2 Reader `ownerToken` 归属契约（方案 A 定稿）

为保证自然结束、错误等回调能稳定归属到应用层任务，`reader.js` 回调必须携带启动时传入的
`ownerToken`，而不是由 app.js 猜测 `taskRev` 属于哪个应用任务。

**启动接口（应用层唯一任务起播入口）**：

```js
reader.play(text, { ownerToken: taskToken })
```

- `text`：要朗读的当前权威文本；Reader 在一次调用内完成停止旧播放、切句并启动新执行代次
  （内部仍分配新的 `rev`）。
- `ownerToken`：稳定的应用层任务令牌；Reader 只保存并原样回传，不解读其结构。
- 兼容性：现有测试/夹具的无参 `reader.setText(text) + reader.play()` 仍可保留，
  此路径 `ownerToken` 视为 `null`；应用产品路径必须使用 `play(text, { ownerToken })`。
- `setText(text)` 可以是兼容/数据更新接口，但**不得承担应用层任务清理职责**（见 Q6）。

**回调元数据**：

```js
onStateChange(state, err, meta)
// meta = { ownerToken, rev, status, reason }
```

| 字段 | 说明 |
|---|---|
| `ownerToken` | 启动时传入的令牌对象原样回传；自然结束/真实错误/`not-allowed`/暂停/恢复等有效任务回调均携带当前任务的 `ownerToken`。`stop()` 等显式清理产生的 IDLE 回调 `ownerToken` 为 `null`（不得作为任务结束依据）。 |
| `rev` | 该回调对应的 Reader 执行代次（暂停断点/恢复/切音色后可以变化）。 |
| `status` | `"playing"` / `"paused"` / `"idle"` / `"error"`。 |
| `reason` | 细分原因，如 `"natural"`、`"error"`、`"not-allowed"`、`"stopped"`、`"paused"`、`"resumed"`、`"playing"` 等（仅用于诊断/测试，不替代令牌校验）。 |

**Reader 内部约束**：

- 每次执行仍使用 `rev` 闭包守卫拦截旧 `onend/onerror`；失配回调不改变状态、不触发 `onStateChange`。
- 同一 `ownerToken` 内暂停断点 `rev++`、恢复、切音色 `rev++`、同句重试均保留原 `ownerToken`。
- 自然结束（最后一句 `onend` → IDLE）与错误（含 `not-allowed`、终次重试失败）回调携带该任务
  `ownerToken` 与当前 `rev`。
- `stop()` 立即 `rev++`、cancel 并进入 IDLE，其回调 `ownerToken=null`；应用层必须已先行显式清理令牌。
- 新 `play(text, { ownerToken: B })` 后，旧任务 A 的任何迟到回调要么被 Reader `rev` 守卫丢弃，
  要么即便到达应用层也携带旧 `ownerToken=A`，无法通过当前令牌校验。

### 2.3 令牌校验与唯一终止入口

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

- 令牌校验必须同时满足**对象同一性**与 `active === true`，才允许改变任务/锁状态。
- `finishReadTask` 对旧令牌、已失效令牌调用均为无副作用 no-op，绝不清除新令牌。
- 所有终止路径统一顺序：
  1. 先使旧 token 失效（`finishReadTask`）；
  2. 再清除 `currentTaskToken`（仅当它仍指向旧 token）；
  3. 再调用 `reader.stop()`（或进入新任务交接）；
  4. 旧任务产生的异步回调不得影响之后创建的新 token（由同一性 + `active` 双重拦截）。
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
| 自然结束（最后一句 `onend` → IDLE，有效 `ownerToken`） | `finishReadTask(currentToken, "natural")` | 解除 |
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
| 及时语音 ON→OFF | 立即使 token 失效，再停自动路径 + `reader.stop()` | 解除 |
| 普通 `setText()` / textarea 编辑（输入、删除、选区、同步） | 不终止任务 | 保持原状态 |
| 暂停 | 不终止任务，token 不变（`phase="paused"`） | 保持锁 |
| 恢复 | 沿用原 token（`phase="playing"`；Reader `rev` 可变） | 保持锁 |
| 切换音色 | 沿用原 token（Reader `rev++`） | 保持锁 |
| 同句瞬态重试（首次） | 沿用原 token | 保持锁 |
| 旧任务迟到 `onend` / `onerror` / `IDLE` | Reader `rev` 守卫丢弃；应用层 `ownerToken` 同一性/active 校验拒绝 | 不影响新任务 |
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

---

## 4. 自动广播统一丢弃门

### 4.1 统一业务判断

自动交付（不带 `manualRid` 的 `clipboard.changed`）必须经过同一个页面侧业务判断，而不是只在某条
事件分支里临时写条件。R1.1 要求将该判断实现为单一共享函数（例如 `discardLockedAutoDelivery(data)`），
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

### 4.3 输入类型与锁定期行为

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
  ▼
IDLE（旧 token active=false，currentTaskToken=null；自动广播重新可接收）

手动替换的特殊路径：
旧任务 A → 建立新 pending token B（current=B，立即持锁）→ A 失效 → 停止旧 reader
         → acquireLease → 成功：B 进入 PLAYING；失败：终止 B → IDLE
```

- `LOCKED · PENDING / PLAYING` 共同语义：自动广播丢弃；手动导入、Paste、Drop 仍可替换，
  但必须遵守事务边界。
- `LOCKED · PAUSED`：暂停不结束任务，继续丢弃自动广播；恢复沿用原 token。
- 旧 token 失效后，其迟到自然结束/错误/`stop()` IDLE 回调均无法改变新 token 与锁状态。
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
- `reader.js` 归属契约（扩展 `app/tests/test-reader.js`）：
  - `play(text, { ownerToken })` 的 `onStateChange` 元数据包含正确 `ownerToken/rev/status`；
  - 暂停断点 `rev++`、恢复、切音色后 `ownerToken` 不变、`rev` 按实际执行变化；
  - 旧 `rev` 的 `onend/onerror` 被守卫丢弃、不触发有效终止回调；
  - `stop()` 的 IDLE 回调不携带可终止任务的 `ownerToken`。

### 8.2 必测验收项 T1–T15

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
| T11 锁定期间 `sync` 补发 / 重新投递 | 经过同一丢弃门，同样丢弃 |
| T12 锁定期间手动导入 `manualRid` | 豁免锁，进入正常净化/长度/交付路径 |
| T13 用户编辑 textarea（输入/删除/选区/同步） | 不解锁，token 与锁保持 |
| T14 断线后重连 | 断连先废弃旧 token 再 stop；旧回调不能影响重连后新任务 |
| T15 连续快速替换两次 | A 正在播放，手动导入创建 pending B，B 尚未完成 `acquireLease` 时用户再次 Paste 替换：Paste 前置校验/写入失败则 B 与锁保持；成功后 B 被正确废弃（`finishReadTask(B)` + `reader.stop()`）、B 在途 `acquireLease` 响应被令牌校验丢弃；A 的迟到回调不能清理后续状态；无残留锁、无意外自动起播 |

### 8.3 场景与门禁补充

1. 默认值与 UI：`config.get` 中 `autoLock === false`；主窗口第 4 开关位于 `#textAuto` 且在设置弹窗外；
   点击开/关独立持久化、单字段 `config.set`、不覆盖另三个字段；label 文字点击与 `config.get` 竞态保护
   均覆盖。
2. 行为表：playing + 自动广播丢弃；paused + 自动广播丢弃；自然读完解锁；Stop 解锁；错误/`not-allowed`
   解锁；手动导入按钮与 `Ctrl+Shift+V` 在 playing/paused 期间均可替换并按 Q2 处理；粘贴/拖放按 Q1 处理；
   自动广播在锁外保持现状。
3. 运行期切换 `autoLock` 关/开立即生效，不打断当前任务、不改文本/reader。
4. 回归：`autoLock` 默认关时现有四入口、S11–S13、clip/r2/autoplay 门禁保持原有行为；
   各夹具基线归位 `autoLock: false`。
5. 五道门禁（unit / clip / part4 / r2 / autoplay）+ `verify-embed.js` + Host Release 构建全绿。

---

## 9. 预计改动边界（实现阶段，需单独授权，独立提交）

| 文件 | 内容 |
|---|---|
| `app/web/js/reader.js`（+ `app/tests/test-reader.js`） | `play(text, { ownerToken })` 归属契约；`onStateChange` 携带 `{ ownerToken, rev, status, reason }`；内部 `rev` 守卫语义不变；`stop()` 不提供任务终止所有权 |
| `app/web/js/app.js` | `taskToken` 状态、`isCurrentReadToken`、`finishReadTask`、派生 `autoLockActive`、任务交接与新 `startRead`、自动交付统一丢弃门、手动导入/Paste/Drop 事务边界、各终止路径清令牌、`config.get` 严格恢复 + `textOptionTouched.autoLock`、第 4 开关事件 |
| `app/web/css/app.css` | 视需要调整 `.text-auto-options` 对第 4 项的换行布局 |
| `app/host/config.hpp` / `config.cpp` / `rpc.cpp` | `autoLock` 字段、严格读取/保存、`config.get` 返回、合并式 `config.set` |
| `app/tests/reader/index.html`、`app/tests/part4-test.ps1` | §8.2 T1–T15 与 §8.3 集成场景/断言；其它夹具基线归位 |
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
