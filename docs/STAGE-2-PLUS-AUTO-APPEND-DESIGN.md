# Stage 2.x — 朗读中自动追加（autoAppend）、手动清除与读完后清空 设计稿

状态：**D1.5 设计冻结（实现待授权）；本文件只定义行为边界与状态机，不修改产品代码、测试或 embed；实现需另行授权。**

前置：

- `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`（AutoLock R1.2、任务令牌、Reader 故障态）
- `docs/STAGE-2-AUTO-IMPORT-MODE-DESIGN.md`（autoImport）
- `docs/STAGE-2-AUTO-READ-DESIGN.md`（及时语音）
- 当前基线：产品 `cef4d8f`、测试 `b68093e`、文档 `b06927e`

---

## 0. 结论先行

1. **AutoAppend 不修改正在执行的阅读任务**：朗读/暂停期间的新自动广播只进入应用层追加队列，不调用 `reader.setText()`、不建立新 token、不改变 Lease。
2. **只有当前任务自然结束（natural-end）后**，才把队首追加内容接入显示文本并启动新任务；Reader 只读新段，不重读已读内容。
3. **追加总量受 `maxInputChars` 约束**：`当前文本 + 待读队列 + 新内容` 超限时，整条新内容拒绝并提示，不截断。
4. **Stop、手动导入、Paste、Drop 一律清空追加队列**；手动清除额外清空文本并终止会话。
5. **`clearAfterRead` 只表示“全部自然读完后清空当前文本与队列”**，不表示“丢弃下一次剪贴板广播”。后者不在本设计范围内。
6. `autoAppend` 与 `autoLock` 互斥；`autoLock` 仍是朗读/暂停期间丢弃自动广播的现有策略。

---

## 1. 功能关系

| 功能 | 行为 |
|---|---|
| AutoImport | 空闲时自动导入并（按 timelyVoice）起播 |
| AutoLock | 朗读/暂停期间丢弃新的自动广播，保护当前任务 |
| AutoAppend | 朗读/暂停期间把新的自动广播追加到待读队列，当前任务继续 |
| Manual Clear | 用户显式终止任务、清空文本与队列；不写剪贴板、不自动朗读 |
| clearAfterRead | 当前任务及追加队列全部自然读完后，清空文本与队列（可选） |

**互斥**：`autoAppend` 与 `autoLock` 不能同时开启。加载配置时若两者均为 true，保留 `autoLock`，强制 `autoAppend=false`；UI 切换任一开关时自动关闭另一个。

**明确非目标**：

- 不新增剪贴板历史、文本持久化、跨会话恢复、后台队列。
- 不改变手动导入 / Paste / Drop 的现有替换语义。
- 不把“读完后丢弃下一次剪贴板”并入 `clearAfterRead`；如需要，另立设计。
- 不改变 Host 的自动导入 gate、RPC 白名单或剪贴板协议。

---

## 2. 数据与接口

### 2.1 应用层状态

```js
state.appendQueue = [];        // [{ id, text, source }]，仅内存
state.nextAppendId = 0;        // 队列项唯一序号
state.userEditSeq = 0;         // 仅用户主动编辑递增
state.readingSession = null;   // { sessionUserEditSeq, active } | null
state.appendTransition = null; // { id, active }：应用层串行转移所有权
state.sessionEpoch = 0;        // 仅会话结束递增（Stop/Clear/替换/异常/clearAfterRead）
state.autoAppend = false;      // 与 autoLock 互斥
state.clearAfterRead = false;
```

- 队列项 `id` 单调递增，消费时校验身份，避免重复消费。
- 追加队列不是任务：不创建 `taskToken`、不占 Lease、不改变当前任务 phase。
- 会话在首个任务建立时开始；在 Stop、手动清除、手动替换、异常终止、clearAfterRead 完成时结束。
- **“活动任务”严格定义**：`currentTaskToken` 存在且 `active===true`，phase ∈ `pending / playing / paused`。  
  `pendingStart`（voices 未就绪、尚未建立 token、未申请 Lease、无锁）**不属于活动任务**；它存在时自动广播仍按现有 AutoImport 规则处理，不进入追加队列。
- **会话与任务分离**：新任务启动只失效 `appendTransition`，**不结束** `readingSession`、不递增 `sessionEpoch`。手动 Play 在 `readingSession.active` 且队列非空时属于“同会话恢复”：保留队列与 `sessionUserEditSeq`，只让旧异步转移失效；没有活动会话时才建立新会话并清空旧队列。
- **无活动任务的会话恢复窗口**：`readingSession.active===true`、队列非空、但 `currentTaskToken` 为空时，自动广播**不进入追加队列**，按现有 AutoImport 语义处理。
  - **替换提交成功**：C 已成为 `state.text` 的权威文本（`textRevision++`），旧 `readingSession` 结束、旧队列清空、旧 `appendTransition` 失效；此时**不等于**新会话已建立。
  - **阅读任务建立成功**：新 `taskToken` 真正创建时，才建立新的 `readingSession` 并记录新的 `sessionUserEditSeq`。
  - 若 C 被接受但 voices 未就绪，走现有 `pendingStart`：文本替换已提交、旧会话已结束，但**没有新阅读会话**（`pendingStart` 不属于任务）；voices 就绪并建立 token 后才算新会话建立。
  - 若 AutoImport 未成功（关闭/拒绝/超限等），旧会话与队列保留，直到用户 Play（同会话恢复）或 Stop/Clear/替换。

### 2.2 用户编辑基准

- `commitText`（textarea 输入的唯一入口）递增 `state.userEditSeq`。
- AutoAppend 把内容写入 textarea **不经过** `commitText`，因此不递增。
- 会话开始时记录 `sessionUserEditSeq = state.userEditSeq`。
- natural-end 且队列为空时：
  - `userEditSeq === sessionUserEditSeq` → 可执行 `clearAfterRead`；
  - 不相等 → 用户编辑过文本，跳过清空，保留文本。

### 2.3 起播接口

`startRead(kind, origin, playText)` 增加可选 `playText` 快照：

- 未传时沿用 `state.text`（现有行为）。
- 传 `playText` 时，Reader 只读该段（`prepareReaderText(playText, token)`），**不重读已读部分**。
- `playText` 只是 Reader 文本快照，**不得绕过**现有任务令牌、`reader.rev`、应用层三重校验、Lease 归属或故障门控。
- `origin` 使用封闭值：`manual-play` / `manual-import` / `clipboard-auto` / `append` / `auto`。
- 续读任务启动成功后才把该段追加到 `state.text`/textarea；启动失败时文本保持 A，不留下未读的 B 片段。

---

## 3. 状态机与串行转移

追加与 natural-end 必须在**同一个串行状态转移函数**中处理，不能在各自事件处理器里独立消费队列。

```text
IDLE
  └─ 自动广播（无活动任务）→ 现有 AutoImport 行为

任务 A（pending / playing / paused），autoAppend=true
  └─ 自动广播 B
       ├─ 净化 / 去重
       ├─ 累计长度检查
       └─ appendQueue.push(B)
            └─ 不改 state.text / reader / taskToken / Lease

A natural-end（必须通过当前 token 的归属校验）
  ├─ 取得 appendTransition（同一串行 dispatcher；记录 sessionEpoch）
  ├─ finishReadTask(A, "natural-end")       // 本地失效 + 按现有归属释放
  ├─ 按现有协议完成/等待 A 的 Lease 释放     // 不新增 ACK/队列
  ├─ 同一串行转移中检查追加队列
  │    ├─ 队列为空 → clearAfterRead 最终提交点（原子条件）→ 清空/保留
  │    └─ 队列非空 → 取队首 B（校验 id）
  │         ├─ 启动前再检查累计上限；因用户编辑超限 → 丢弃 B + 提示，停止自动续读
  │         ├─ startRead("auto", "append", playText=B)   // 必须在 A release 之后
  │         └─ 启动成功 → 提交 B 到 state.text/textarea；B 结束后继续
  └─ 启动失败 → 终止本次追加会话、清空剩余队列、保留 A 文本、提示；不自动重试
```

> **Lease 交接顺序**：B 的 `lease.acquire` 不得早于 A 的 `finishReadTask` 触发的释放调用。若现有 `releaseIfHeld()` 是“先清本地归属、再发 release RPC、无显式 ACK”，则设计只要求 B 的 acquire 在该调用之后发起，由 Host 现有 acquire/release 串行语义仲裁；**不新增等待 ACK、不新增 Lease 所有权机制、不绕过三重校验**。如果现有协议无法保证顺序，必须停止续读并保留证据，而不是自行扩大 Lease 语义。

### 3.1 追加事件

- 仅处理无 `requestId` 的自动广播（`manualRid === null`）。
- 优先顺序：
  1. `readerFault` → 丢弃（现有故障门）。
  2. `autoAppend && 活动任务（pending/playing/paused）` → 入队。
  3. `autoLock && 活动任务` → 丢弃（现有 C 批行为）。
  4. 否则 → 现有 AutoImport 替换/起播路径。
- **无活动任务但 `readingSession.active`**（超限停止续读后的恢复窗口）：自动广播不满足“活动任务”，按第 4 条走 AutoImport；替换提交成功则结束旧会话并清空旧队列；新会话要等新 `taskToken` 建立才开始（voices 未就绪时只有 `pendingStart`，不算新会话）。若 AutoImport 未成功，旧会话/队列保留。
- 暂停期间追加只入队，**不改变 paused**；恢复后 A 继续，A 结束后再读 B。
- 重复文本：与 `state.text` 或队列中任一项相同 → 丢弃，不重复入队。
- 累计上限：`charCount(state.text) + Σ charCount(queue) + charCount(B) > maxInputChars` → 整条拒绝并提示，不截断、不入队。

### 3.2 自然结束与续读

- 只有通过当前 token 归属校验的 natural-end 才能消费队列；旧任务迟到的 IDLE/onend 不得消费队列或启动新朗读。
- 取 B 后先检查累计上限（用户可能在 A 期间编辑过文本）：
  - 超限 → 丢弃 B 并提示，停止自动续读；保留文本与后续队列，会话不结束。用户下一次手动 Play 按“同会话恢复”处理：`readingSession`/队列/`sessionUserEditSeq` 保留，旧 `appendTransition` 失效，新任务取得 token 后 A 重新起播；其 natural-end 后可继续消费队列。Stop/手动清除/替换才结束会话并清空队列。
  - **恢复窗口内收到自动广播 C**：此时无活动任务，C 按 §3.1 第 4 条走 AutoImport；替换提交成功则结束旧会话并清空旧队列，新会话要等新 `taskToken` 建立；voices 未就绪时只提交文本替换与 `pendingStart`，不建立新会话。未成功则旧会话/队列保留。
  - 未超限 → 启动 B；启动成功后才追加显示。
- 启动失败（acquire 拒绝 / play 失败 / Reader 故障 / 断连 / Lease 丢失）：
  - 终止本次追加会话；
  - 清空剩余队列；
  - 保留当前文本；
  - 提示启动失败；
  - **不自动重试、不进入 pendingRead 隐式重试**，避免重复朗读。
- **Lease 交接**：A 的 `finishReadTask` 先完成本地失效与按归属释放；B 的 acquire 只能在其后发起。现有实现若没有 release ACK，B 由 Host 现有 acquire/release 串行语义仲裁；页面不得并行申请、不得伪造等待状态，也不得新增第二套 Lease 所有权。
- **pendingRead / voices / pendingStart 边界**：
  - A 原有的 pending 起播流程沿用既有语义，不受 AutoAppend 改变。
  - 有任务身份的 `pending` 才算活动任务；`pendingStart` 没有 token、Lease、锁，不属于 AutoAppend 会话。
  - B 因 acquire 拒绝或 play 失败 → 按“启动失败”处理，不进入 `pendingRead`。
  - B 因 voices 暂时不可用 → **终止本次追加会话**（保守方案），不挂 `pendingStart`、不进入等待态、不清空 A 文本；不引入新的 voices-ready 续读状态。
- **clearAfterRead 最终提交点**：必须在同一串行转移内同时满足以下全部条件后才执行清空：
  1. 当前任务 natural-end 已通过 token 归属校验；
  2. 追加队列为空；
  3. 没有同 tick 待处理的追加事件；
  4. `userEditSeq === sessionUserEditSeq`；
  5. 没有新的阅读任务接管会话。
  任一条件不满足或检查后又有事件到达 → 不清空；该事件按串行顺序得到唯一结果（入队或空闲 AutoImport），不得被清空吞掉。
- `B` 成功后，`B` 成为当前任务；其自然结束继续处理队列，直到为空。

### 3.3 异步 Lease 释放期间的串行转移

`appendTransition` 是应用层**唯一**的续读转移所有权；dispatcher 串行化的是“状态转移步骤”，不是阻塞等待 I/O：

1. **事件分类与入队**
   - 普通追加事件在转移进行中只入队，不因当前没有活动 token 而走空闲 AutoImport；释放/acquire 等待期间到达的 B 属于追加会话，不是空闲输入。
   - 同一时刻只允许一个 natural-end 续读转移；第二个 natural-end 只能作为旧任务迟到事件被三重校验拒绝。
   - Stop / 手动清除 / 手动替换属于会话终止事件，可越过正在等待的 release/acquire：立即递增 `sessionEpoch`、清空/失效 `appendTransition`、清队列，旧异步继续步骤必须失效。
   - 新任务启动只失效 `appendTransition`（旧续读不得继续启动 B），但**不结束会话**；手动 Play 的同会话恢复保留队列与 `sessionUserEditSeq`。只有无活动会话的 Play 才建立新会话。
2. **最终提交点顺序**
   - natural-end 的队列检查与 `clearAfterRead` 提交必须在 dispatcher 排空当前已到达的追加事件之后执行；提交前到达的 B 先入队，提交后到达的 B 才按空闲 AutoImport。
   - 只有仍持有 `appendTransition.id`、`sessionEpoch` 未变化、且任务归属校验通过的续读流程才能启动 B。
3. **过期 acquire 的资源收尾**
   - 每次异步 acquire 返回后都重新校验 `appendTransition.id`、`sessionEpoch`、任务归属。
   - 校验失败：禁止 play、禁止提交 B 到 `state.text`、禁止消费队列；若 acquire 已成功返回 held，**在能证明释放只作用于该次 acquire 原归属时**，按原任务/所有权身份归还，不遗留有效 Lease。
   - **禁止跨任务误释放**：不得仅因“当前存在 Lease”就释放当前 Lease；若新任务 C 已接管 Lease，B 的迟到 acquire 不得改变 C 的 token、Lease 归属或 Reader 状态。
   - **安全优先级（异常边界）**：若现有释放接口无法证明只作用于 B 的原归属，则**不得执行释放**；立即终止 B 的续读收尾路径，保留 acquire 返回值、任务身份与 Lease 状态证据。此情形属于“未能安全回收”的异常状态，不得宣称 Lease 已释放，也不得影响 C；后续只能依赖现有 Host 机制中能安全识别归属的路径，禁止自行引入无条件释放。该边界不允许长期遗留 Lease，但“不能误释放 C”优先于“立即释放 B”。
   - B 已进入播放后发生 Stop/Clear/替换：按现有任务失效与 Lease 释放流程终止 B。
4. **边界**
   - 不新增 Lease ACK、第二套所有权、第二个队列；不改变 `taskToken`/`reader.rev`/三重校验。只定义“谁能继续启动 B”和“过期结果由谁收尾”。

---

## 4. 清除、停止与替换

| 操作 | 行为 |
|---|---|
| 手动清除 | 使当前任务失效，并按现有 Lease 撤销/释放协议处理归属；清空 `state.text`/textarea/队列/pending；旧任务迟到回调不得恢复任务、消费队列或修改新文本；不写剪贴板、不自动朗读 |
| Stop | 立即终止会话、清空队列；**不触发 clearAfterRead**；文本保留 |
| 手动导入 / Paste / Drop | 保持现有替换语义；清空队列；不继承旧会话 |
| AutoAppend 运行中关闭 | 停止接收新追加；已入队内容继续读完（不丢弃） |
| AutoLock 运行中开启 | 互斥关闭 AutoAppend；已入队内容继续读完 |
| Reader 故障 / 断连 / Lease 丢失 / 非自然结束 | 终止会话、清空队列；保留文本；不自动续读 |
| clearAfterRead | 仅 natural-end 且队列空且未编辑时清空文本/textarea/队列 |

- 手动清除可在 Reader 故障态执行：清空文本/队列，终止 token（若有），Lease 按现有归属/撤销协议处理；故障门控仍在，直到显式恢复成功。不得把 `leaseOwnerToken` 简单清空当作 Lease 生命周期已完成。
- 所有迟到回调必须由现有 `ownerToken + active + meta.rev` 三重校验拒绝；追加会话不得引入第二套令牌。

---

## 5. 竞态与同 tick 规则

**A 正在自然结束，同时剪贴板 B 到达**，只允许两种结果：

1. B 在 natural-end 状态转移前入队 → A 结束后续读 B。
2. natural-end 已完成、无活动任务 → B 按现有 AutoImport 行为处理，不自动启动旧任务。
3. 不允许：B 被消费两次、A 重启、B 静默丢失。

其他竞态：

- 连续追加 B、C：按到达顺序入队，FIFO；去重只与当前文本和队列比较。
- 暂停/恢复：追加不改 paused；恢复不额外起播，等 A 自然结束。
- 用户编辑导致续读超限：丢弃 B 并提示，停止自动续读；文本和后续队列保留。
- AutoAppend/AutoLock 切换：互斥归正，不改变当前任务；已入队内容继续。
- 旧任务迟到 natural-end/onend：不得消费队列、启动新任务或清除文本。
- 手动清除后迟到回调：不得重新起播或清空新文本。
- `clearAfterRead` 与 B 同 tick：在最终提交点之前到达的 B 必须先按追加规则入队（从而阻止清空）；在提交点之后到达的 B 属于空闲 AutoImport。不得出现 B 已入队却被 clearAfterRead 一并清空。
- 异步 Lease 释放期间手动清除：A natural-end 已开始释放，但 release 尚未完成时用户 Clear → `sessionEpoch++`、清空文本/队列；旧续读流程即使 release/acquire 返回也不得启动 B、不得修改新文本或消费队列；Lease 按现有协议完成撤销/释放，不出现双重所有权。
- **B 的 acquire 已发出、Clear 先发生、acquire 后成功返回**：旧续读流程失效，禁止 play/提交文本/消费队列；若 acquire 返回 held，必须按该次 acquire 的原归属归还，不能遗留有效 Lease。
- **B 失效、C 接管、B 迟到返回**：Clear 后用户启动 C 并获得 Lease，B 的旧 acquire 最后返回 held；只允许按 B 的原归属安全归还，绝不能释放 C 的 Lease 或改变 C 的 token/Reader 状态；无法区分归属时停止续读并保留证据。

---

## 6. 配置与 UI

### 6.1 配置

| 字段 | 默认 | 语义 |
|---|---|---|
| `autoAppend` | false | 朗读/暂停期间自动追加 |
| `clearAfterRead` | false | 全部自然读完后清空文本与队列 |
| `autoLock` | false | 朗读/暂停期间丢弃自动广播（既有） |

- 严格 bool 恢复；缺失/类型不符/解析失败 → 默认 false。
- `config.set` 合并式写入；宿主在 `autoAppend=true` 时把 `autoLock` 置 false，在 `autoLock=true` 时把 `autoAppend` 置 false；加载时两者同 true 保留 autoLock。
- 所有设置持久化并在启动时恢复；不新增 RPC 字段以外的协议。

### 6.2 UI

- 主窗口 `#textAuto` 新增 `chkAutoAppend`（第 5 个开关），与 `chkAutoLock` 互斥。
- 设置弹窗新增 `chkClearAfterRead`（与 `maxInputChars` 同区），不在主窗口重复。
- 控制区新增“清除”按钮 `btnClear`（Stop 旁），`data-action="clear"`。
- i18n 新增中英文：AutoAppend 标签/说明、Clear、ClearAfterRead、追加超限、续读超限/失败提示。
- 追加期间可显示“待读 N 段”诊断提示；不改变 textarea 文本。

---

## 7. 测试矩阵（设计阶段）

### 7.1 单元

- 入队/去重/唯一 id/累计上限（含用户编辑后超限）。
- 暂停追加只入队，保持 paused；恢复后 A 继续。
- A natural-end 续读 B；B 结束后 C；队列空后停止。
- 同 tick：B 在 A 结束前/后到达，仅两种合法结果。
- Stop / 手动导入 / Paste / Drop 清空队列。
- 手动清除：文本/textarea/队列/pending/Lease 归属清空，旧回调不重启。
- clearAfterRead：natural-end 且队列空且未编辑才清空；Stop 不清空；编辑过跳过。
- autoAppend/autoLock 互斥与加载归正。
- 续读启动失败：终止会话、清剩余队列、保留 A 文本、提示；不自动重试。
- AutoAppend 关闭后已有队列继续读完。

### 7.2 集成（S16）

- A 播放中推 B/C：A 未结束时 textarea 不变；A 结束后依次显示并续读。
- 暂停追加：保持暂停；恢复后 A 完成再读 B。
- 手动清除：Stop 当前 + 清文本/队列；不自动朗读。
- 累计超限：整条拒绝并提示。
- clearAfterRead：自然结束清空；Stop 不清空；编辑后不清空。
- 旧任务迟到 natural-end 不消费队列。
- **S16-追加续读的 Lease 交接**：A 播放中 → B 入队 → A natural-end → A Lease 释放 → B 获取 Lease → B 成功播放。
  - **页面层断言**：B 的 acquire 调用必须发生在 A 的 release 调用之后，不得并行发起。
  - **Host 层断言**：A、B 不得同时拥有有效 Lease，由现有 Host 所有权机制验证。
  - 若页面无法观察 A 的 release 完成，不得用页面调用顺序替代 Host 所有权证明；无法直接验证时明确记录为验证能力限制。
- **S16-clearAfterRead 与追加同 tick**：A natural-end → 队列检查 → B 自动广播到达 → clearAfterRead 提交。断言：只能有一个串行结果——B 被接受入队且文本不清空，或会话已正式结束、B 按空闲 AutoImport 处理；绝不能 B 已入队又被清空。
- **S16-异步 Lease 释放期间手动清除**：A natural-end → `finishReadTask(A)` → A release RPC 尚未完成 → 用户 Clear → Clear 失效 A、清空文本/队列 → A release 后续返回。断言：B 不得启动；Clear 后新文本不被旧流程修改；旧 natural-end 不重新消费队列；Lease 按现有协议完成撤销/释放；无双所有权。
- **S16-B acquire 在途、Clear 先发生、acquire 后成功**：B 的 acquire 已发出但未返回 → 用户 Clear → epoch 失效 → acquire 返回 held。断言：不 play、不提交 B 文本、不消费队列；held 按该次 acquire 原归属归还；Clear 后文本不被修改。
- **S16-B 迟到、C 接管**：B 旧 acquire 在途 → Clear → 用户启动 C 并获得 Lease → B acquire 返回 held。断言：不得释放/覆盖 C 的 Lease，不改变 C 的 token/Reader 状态；B 只按原归属安全归还或停止并保留证据。
- **S16-无法安全归还**：B 迟到返回 held，C 已接管，现有释放接口无法证明只作用于 B 原归属。断言：不执行释放、不影响 C、不宣称 Lease 已释放；保留 acquire 返回值/任务身份/Lease 证据，终止 B 收尾路径。
- **S16-恢复窗口自动广播**：超限丢弃 B 后、用户 Play 前收到自动广播 C。断言：C 按 AutoImport；替换成功 → 旧会话/队列结束并清空；替换未成功 → 旧会话/队列保留；voices 未就绪时只提交文本替换、旧会话结束，但不建立新阅读会话（pendingStart）。
- **S16-同会话手动 Play 恢复队列**：续读超限丢弃 B 后，手动 Play 不结束 `readingSession`，保留队列与 `sessionUserEditSeq`；旧 transition 失效，新任务 natural-end 后继续消费队列。

### 7.3 回归

- part4 56+、clip 18、r2 25、autoplay 14；Reader 单元 31；app-task 现有 + 新用例。
- 不改变 AutoLock C 批契约、Lease 归属、自动导入 gate。

---

## 8. 未来实现边界（仅设计说明，不在本文件实施）

| 文件 | 预期改动 |
|---|---|
| `app/web/js/app.js` | 队列、串行转移、startRead playText、清除按钮、配置/UI、会话编辑基准 |
| `app/host/config.hpp` / `config.cpp` / `rpc.cpp` | `autoAppend`/`clearAfterRead` 严格恢复与合并写入、互斥归正 |
| `app/tests/test-app-task.js` | 队列/会话/清除单元用例 |
| `app/tests/reader/index.html`、`part4-test.ps1` | S16 集成场景 |
| `app/host/web_embed.hpp` | 构建生成 |

明确不改：Reader 核心调度接口、Host 剪贴板协议、RPC 白名单、Edge 启动参数。

---

## 9. 非目标

- 不新增剪贴板历史、文本持久化、跨会话恢复、后台队列。
- 不改变手动导入/Paste/Drop 的现有替换语义。
- 不把 `clearAfterRead` 解释为“丢弃下一次剪贴板”。
- 不引入“读完后暂停接收一次”的隐式状态。

---

## 10. 修订记录

| 版本 | 日期 | 修订 |
|---|---|---|
| D1 | 2026-12-19 | 初版设计稿：AutoAppend 队列、手动清除、clearAfterRead、互斥策略、串行转移、启动失败与竞态边界 |
| D1.1 | 2026-12-19 | 按复审意见修订：明确 A→B Lease 释放/申请顺序；补 pendingRead/voices 边界；clearAfterRead 定义为会话最终提交点（原子条件）；手动清除改按 Lease 撤销/释放协议描述；新增 S16 Lease 交接与 clearAfterRead 同 tick 场景 |
| D1.2 | 2026-12-19 | 补异步 Lease 释放期间的 `appendTransition`/`sessionEpoch` 串行转移规则；S16 Lease 断言拆分为页面调用顺序与 Host 所有权两层；明确 `pending` 与 `pendingStart` 边界；新增异步 release 期间手动清除竞态场景 |
| D1.3 | 2026-12-19 | 明确 dispatcher 串行范围/取消优先级与最终提交顺序；新增过期 acquire 成功返回的 Lease 收尾规则；区分会话结束与任务启动，定义超限后手动 Play 为同会话恢复；新增 acquire 在途 Clear 与同会话恢复 S16 场景 |
| D1.4 | 2026-12-19 | 定义 readingSession.active 但无活动任务时的 AutoImport 归属与旧会话清空规则；明确过期 acquire 只能按原归属归还、不得误释放新任务 Lease；新增恢复窗口广播、B 迟到/C 接管 S16 场景 |
| D1.5 | 2026-12-19 | 区分“替换提交成功”与“阅读任务建立成功”，明确 voices pendingStart 时不建立新会话；明确无法安全归还过期 Lease 时的安全优先级：不得释放、保留证据、不得宣称已释放、不得影响新任务；新增对应 S16 场景 |
