# Stage 2.x AutoAppend — 实现执行计划

状态：**执行计划（未编码）；用于实现授权评审。D1.5 设计已冻结，本文件不改设计正文。**

- 设计基线：`docs/STAGE-2-PLUS-AUTO-APPEND-DESIGN.md`（D1.5，已冻结）
- 代码基线：产品 `cef4d8f`、测试 `b68093e`、文档 `b06927e`
- 原则：只实现 D1.5 已冻结行为；不新增 Lease 协议、不改 Reader 核心调度、不改 Host 剪贴板协议/RPC 白名单。

---

## 0. 文件边界

### 产品（允许修改）

- `app/web/js/app.js`
- `app/host/config.hpp`
- `app/host/config.cpp`
- `app/host/rpc.cpp`
- `app/host/web_embed.hpp`（仅构建生成）

### 测试（允许修改）

- `app/tests/test-app-task.js`
- `app/tests/reader/index.html`
- `app/tests/part4-test.ps1`

### 明确不改

- `app/web/js/reader.js` 核心调度与代次机制
- `app/web/js/rpc.js`、`import.js`（除非仅新增反馈映射并另行授权）
- Host `clipboard.cpp`、Lease 协议/所有权实现
- Edge 启动参数、其他门禁产品逻辑

---

## 1. Phase 0：设计冻结（已完成）

- D1.5 设计文档状态已改为“D1.5 设计冻结（实现待授权）”。
- 不修改设计正文。

---

## 2. Phase 1：配置与 UI

### Host

`app/host/config.hpp`

- `AppConfig` 新增 `bool autoAppend = false;`、`bool clearAfterRead = false;`
- 注释明确严格恢复、默认 false、与 autoLock 互斥归正。

`app/host/config.cpp`

- `configLoad`：`getBool("autoAppend", false)`、`getBool("clearAfterRead", false)`。
- `configSave`：写入两个 bool。
- 加载时若 `autoLock && autoAppend` 同时为 true：保留 `autoLock`，强制 `autoAppend=false`（D1.5）。

`app/host/rpc.cpp`

- `config.get` 返回 `autoAppend`、`clearAfterRead`。
- `config.set` 合并式写入：仅字面 bool 生效；缺字段保持原值。
- 互斥：若设置 `autoAppend=true` → `autoLock=false`；若设置 `autoLock=true` → `autoAppend=false`；只保存一次。
- 不改变现有 RPC 字段/返回结构，只新增两个字段。

### 页面

`app/web/js/app.js`

- state 新增：`autoAppend=false`、`clearAfterRead=false`、`appendQueue`、`nextAppendId`、`userEditSeq`、`readingSession`、`appendTransition`、`sessionEpoch`。
- `textOptionTouched` 增加 `autoAppend`、`clearAfterRead`。
- STRINGS 中英文：AutoAppend 标签/说明、Clear、ClearAfterRead、追加超限、续读超限/失败提示。
- 主窗口 `#textAuto` 第 5 开关 `chkAutoAppend`；`chkAutoLock` 与它互斥（切换时自动关闭另一个）。
- 设置弹窗新增 `chkClearAfterRead`；`btnClear` 放在 Stop 旁，`data-action="clear"`。
- `updateView` 同步两个新开关。
- `change` 白名单加入 `autoAppend`、`clearAfterRead`；单字段 `config.set`。
- `config.get` 严格恢复；`textOptionTouched` 防迟到覆盖；加载时互斥归正。
- `onAction("clear")` 调用手动清除事务。

### 测试（Phase 1 自检）

- `test-app-task.js`：默认值、严格恢复、互斥归正、单字段保存。
- `reader/index.html`：UI 开关/设置弹窗/持久化 + 互斥切换。

---

## 3. Phase 2：追加队列与会话

`app/web/js/app.js`

- `enqueueAutoAppend(text, source)`：
  - 仅无 `requestId` 自动广播。
  - 优先序：`readerFault` → `autoAppend && 活动任务` → `autoLock && 活动任务` → 现有 AutoImport。
  - 活动任务严格为 `currentTaskToken.active===true && phase ∈ pending/playing/paused`；`pendingStart` 不算。
  - 去重：与 `state.text`、队列任一项相同则丢弃。
  - 长度：`charCount(state.text)+Σqueue+charCount(text) > maxInputChars` → 整条拒绝并提示。
  - 成功：`appendQueue.push({id: ++nextAppendId, text, source})`；不调用 `reader.setText()`/`startRead()`；不改 token/Lease。
- `readingSession`：
  - 唯一表示：`null` = 无会话；非 null = `{sessionUserEditSeq}`（不再使用 `active:false`）。
  - 任务建立时若会话为 null，创建并记录 `sessionUserEditSeq`。
  - Stop/Clear/替换/异常/clearAfterRead 结束时统一置 `null`；所有判断只用 `readingSession !== null`。
- **队列消费规则**：`appendQueue[0]` 只是候选；只有 B 的播放任务建立成功并完成文本提交后才 `shift()` 确认消费；失败时按 D1.5 终止会话、清空剩余队列，候选 B 一并丢弃。
- **有效 transition 的追加归属**：只有 `appendTransition` 仍有效且 `readingSession !== null` 时，release/acquire 等待期间的自动广播才进入该追加会话；已失效 transition 不得把事件从空闲 AutoImport 中截走。
- `commitText`：用户输入唯一入口，递增 `userEditSeq`；追加写入不得调用它。
- 追加事件在 `clipboard.changed` 中接入统一策略；保持现有 manual/auto 分流。

---

## 4. Phase 3：续读、Lease 与提交边界

### 4.1 `startRead(kind, origin, playText)`

- 新增可选 `playText`，Reader 只读该段；不传时沿用 `state.text`。
- `prepareReaderText` 使用 `playText`；不得绕过 token/rev/三重校验/故障门控。
- `origin="append"` 时的失败处理：
  - acquire 拒绝/play 失败/voices 未就绪 → 终止追加会话、清队列、保留 A 文本、提示；不进入 `pendingRead`/`pendingStart` 隐式重试。
- 非 append 的既有行为保持不变。

### 4.2 `appendTransition` 串行转移

- 新增 `runAppendTransition()`（名称可调整）：唯一消费队列/推进续读的函数。
- natural-end 进入该函数：取得 `{id:++, active:true}`；使用 `sessionEpoch` 与 token 归属校验。
- 普通追加事件在转移等待期间只入队；Stop/Clear/替换可递增 `sessionEpoch`、失效 transition、清队列。
- 最终队列检查/clearAfterRead 提交在排空当前已到达追加事件后执行。
- 每次异步 acquire 返回后重新校验 transition id、sessionEpoch、任务归属；失败则不 play/不提交/不消费。

### 4.3 Lease 交接与迟到结果

A→B 正常续读：

1. `finishReadTask(A,"natural-end")`；
2. 按现有归属规则调用 `releaseIfHeld()`（release 调用发出）；
3. 不并行申请 B；
4. B `acquireLease`（同连接，Host 顺序处理）；
5. 获取成功后再 prepare/play B。

**身份与 epoch 捕获**：

- `expectedToken`、`expectedRequestToken` 必须是 B 的 acquire **发出时**捕获的对象/身份，不能在响应返回后从当前任务重新读取。
- `expectedEpoch` 必须是 B 的 acquire **发出时**的 `state.leaseEpoch`；若任一预期身份或 epoch 缺失，直接按“无法证明”处理。
- acquire 回调不得先覆盖 `state.leaseEpoch` 或清理 request/owner；必须先完成 epoch/身份判定，再走正常清理。

新增页面辅助（只做身份检查，不是任务级所有权证明）：

```js
releaseExpectedLease(expectedToken, expectedRequestToken, res, expectedEpoch, where)
```

规则（硬性门槛，按顺序）：

1. `res.held !== true` → 不处理。
2. **epoch 必须一致**：`typeof res.epoch === "number" && res.epoch === expectedEpoch && state.leaseEpoch === expectedEpoch`；任一不满足/无法确认 → 不释放、保留证据。防止用旧 epoch 调用 `releaseIfHeld()` 而释放 C 的新 epoch。
3. **两个身份必须同时匹配** 才继续：
   ```js
   var ownerMatches = state.leaseOwnerToken === expectedToken;
   var requestMatches = state.leaseRequestToken === expectedRequestToken;
   if (!ownerMatches || !requestMatches) {
     recordLeaseStaleUnresolved(...);
     return;
   }
   ```
   任一不匹配（包括已被正常流程清空）→ **不释放**；保留证据。
4. 两个身份匹配后，仍需 `leaseInUseByOther(expectedToken)` 为 false；否则 **不释放**。
5. 只有 2+3+4 都满足 → 允许调用现有 `releaseIfHeld()`；调用前不得先清可能属于 C 的 `leaseOwnerToken`/`leaseRequestToken`。
6. 无法证明时：不释放、不 play、不提交文本、不消费队列；保留 acquire 返回值、token、epoch、Lease 状态证据。
7. **不得影响 C**：B 的过期收尾只能终止 B 自己的续读路径；不得清除/重置 C 已接管的 `readingSession`、队列、task token 或 Lease 身份。
8. `res.held` 不能解释为“B 获得了独立任务级 Lease”；Host 仍是连接级 holder+epoch。

### 4.4 B 文本提交与起播成功的一致边界

**编码前必须核实的 `reader.play()` 契约**（已按现有 `reader.js` 读取）：

- `play()` **同步**返回 `true`/`false`：
  - `true`：已执行 `setState(PLAYING)`（同步回调可能已发生），随后 100ms timer 才提交首句；
  - `false`：已执行 `setState(ERROR, empty-text/no-speech)`，带 ownerToken 元数据；
  - `speech.cancel` 可能抛异常（由 `startReaderPlay` 捕获并进入故障路径）；
  - **没有异步“播放成功”回调**；自然结束是后续异步事件。
- 因此“play 成功”定义为：未抛异常且返回 true；不是“浏览器已实际发声”。

**B 候选与提交事务**（全部在同一同步路径内，不跨 await）：

1. 只 **peek** `appendQueue[0]` 为候选 B；不得先 shift。
2. 预计算 `nextText` 并做累计上限/空值校验；不修改 `state.text`。
3. **play 前最终校验**：`appendQueue[0].id === candidate.id`，且 transition id/sessionEpoch/任务归属仍有效；任一失败 → 终止追加路径，不 play。
4. `prepareReaderText(B)` → `startReaderPlay(B)`。
5. 返回 true 后、提交前，再次校验 transition id/sessionEpoch/任务归属/候选 id；失败 → 不提交、不消费，按 Reader 已被接受但流程失效的终止路径处理。
6. 返回 true 且校验通过后，在**同一同步栈**内提交：
   - `state.text = nextText`；`textRevision++`；
   - **立即** `appendQueue.shift()` 并校验候选 id，确认 B 已消费；
   - 然后 `updateView()`；若 `updateView` 抛异常：记录渲染错误，但 **不得回退 A、不得阻止已完成的队列消费**（否则 B 会重复消费）；后续更新重试渲染。
7. 返回 false / 抛异常 / 空句 / voices 不可用：
   - 不提交 B 文本、不 shift 消费；
   - 终止追加会话、清空剩余队列（候选 B 一并丢弃）；
   - 保留 A 文本，提示失败；不自动重试。
8. 若 `state.text` 提交前发生同步异常：终止追加会话，不留下半提交文本；若 Reader 已被接受但提交无法完成，按 Reader 故障/终止路径处理，绝不让旧文本与新朗读长期不一致。

### 4.5 同会话手动 Play

- `readingSession !== null && 队列非空` 时，手动 Play 为同会话恢复：保留队列/`sessionUserEditSeq`，使旧 `appendTransition` 失效；新任务 natural-end 后继续消费队列。
- 无活动会话时：新会话，清空旧队列/旧 transition，记录新 `sessionUserEditSeq`。

---

## 5. Phase 4：清除、停止与 clearAfterRead

- 手动清除 `clear`：
  - 终止当前 token（若有），按现有 Lease 归属/撤销/释放协议处理；不得直接清空 Lease 所有权字段。
  - 清空 `state.text`/textarea/队列/pending；`sessionEpoch++`；旧 transition 失效；旧回调不得恢复任务/消费队列/改新文本。
  - 不写剪贴板、不自动朗读。
- Stop：终止会话、清队列、旧 transition 失效；不触发 clearAfterRead；文本保留。
- 手动导入/Paste/Drop：保持现有替换语义；清队列；不继承旧会话。
- clearAfterRead 最终提交点：同一串行转移内同时满足 natural-end 归属、队列空、无同 tick 追加、`userEditSeq===sessionUserEditSeq`、无新任务接管；才清空文本/textarea/队列。
- 恢复窗口（无活动任务、session active）：自动广播走 AutoImport；替换提交成功结束旧会话/清空旧队列；voices pendingStart 只提交文本、不算新会话。

---

## 6. Phase 5：测试计划

### 6.1 单元（test-app-task.js）

- 队列：入队/唯一 id/去重/累计上限；暂停只入队。
- 自然续读：A end→B；B end→C；队列空停止。
- 同 tick：B 在 natural-end 前/后到达，仅两种合法结果。
- 启动失败：终止会话、清队列、保留文本、不重试。
- Stop/替换/手动清除清队列；同会话手动 Play 保留队列。
- clearAfterRead：自然/Stop/编辑/新任务接管。
- 互斥归正、严格恢复。
- Lease：A release 调用先于 B acquire；过期 acquire 按身份判断；无法证明不释放；不误释放 C。
- 队列消费：候选 peek 不 shift；只有 play true + 文本提交成功才 shift；失败清队列且候选不重复消费。
- B 提交边界：play true 后 state.text/textRevision 先提交，updateView 抛异常不得回退 A；play false/throw 不提交、不消费。
- 同会话恢复与 readingSession===null 的唯一判断。

### 6.2 集成 S16（reader/index.html + part4）

- S16 追加续读 Lease：页面层断言 release 调用先于 acquire；Host 层断言单 holder/epoch，无双重所有权；明确任务级归属不可验证的限制。
- S16 clearAfterRead 同 tick。
- S16 异步 release 期间 Clear。
- S16 B acquire 在途、Clear、acquire 后成功。
- S16 B 迟到、C 接管、无法安全归还（不释放、不播放/提交/消费 B、不清除 C 的 readingSession/队列/token/Lease、保留证据）。
- S16 恢复窗口广播（AutoImport 替换/voices pendingStart）。
- S16 同会话手动 Play 恢复队列。

S16 报告必须写明：

- **页面层**：验证 `lease.release` 调用先于 `lease.acquire`、身份检查、过期结果处理。
- **Host 层**：验证连接级单 holder 与 epoch 变化，不存在双 holder。
- **能力限制**：“任务级 Lease 归属不可由现有 Host 接口直接验证。”不得把页面调用顺序与 Host 单 holder 快照拼接成任务级所有权证明。

### 6.3 回归

- Reader 31/31、app-task 现有 + 新用例、import-fail 6/6、normalize 65/65。
- part4/clip/r2/autoplay 仅单独授权后执行；本次计划不包含门禁授权。

---

## 7. Phase 6：构建与交付

- `node --check`、单元四套件、Release 构建、`verify-embed`。
- 交付完整 diff/SHA/原始输出；门禁与 commit 均需单独授权。
- 不修改 C 批冻结基线之外的代码；不顺手重构 Reader/Host Lease。

---

## 8. 停止条件

- 发现现有 `releaseIfHeld`/acquire 无法按上述页面身份检查实现，停止并报告，不自行改 Host/Lease 协议。
- 发现 B 文本提交与 play 无法形成同步一致边界，停止并报告。
- 发现 `pendingStart`、token、Reader rev 的既有契约被破坏，停止。
- 任何测试/门禁失败：保留现场，不扩大修改范围。
