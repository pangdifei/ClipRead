# Stage 2.x autoLock — Reader 层实现前只读代码勘察报告

状态：**只读审计（未修改产品代码、测试或 embed；本报告不提交 Git）**
审计对象：冻结设计基线 `bf743c9`（`docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md` R1.2）
审计代码版本：工作树与 `8e9a44c` 一致的 `app/web/js/reader.js`、`app/tests/test-reader.js`、`app/web/js/app.js`（仅读取）
审计范围：仅 Reader 层（R1.2 §2.2/§2.3 的 Reader 侧契约）；应用层 `taskToken` 状态机、Host 配置、第 4 开关不在本报告范围
目的：在第一批实现授权前，核对 R1.2 契约与现有代码的差距，回答五个问题并列出第一批实现必须处理的事项

---

## 0. 结论先行

1. **`reader.js` 未发现 R1.2 异步入口清单之外的异步回调**：现有异步面与 R1.2 §2.2.4 清单一一对应
   （utterance 三类回调、100ms 首句 timer、暂停 200ms 验证、2s 重试 timer、恢复重排队/断点 timer、
   `setVoice` 重启 timer）。未使用 `onpause/onresume/onboundary` 等其他 SpeechSynthesis 回调。
2. **`rev` 变化语义与设计一致**（play/stop/setText/setVoice/pause/resume/not-allowed 的推进点全部吻合），
   但发现一个必须在第一批修正的**顺序缺口**：`play()` 的空句与无 `speechSynthesis` 早退路径发生在
   `rev++` 之前，失败起播不会作废旧播放代次（详见 §3.2）。
3. **`setState()` 目前没有 `meta`，Reader 也没有任何 `ownerToken` 存储**；第一批必须新增
   `this.ownerToken`、`getExecutionRev()`、同步 `setState(s, err, meta)` 与自然结束/错误/`not-allowed`
   的归属保留顺序（详见 §2、§4）。
4. **现有测试能确定性模拟旧 utterance 回调，但不能可靠模拟“已入队未执行”的过期 timer 回调**
   （暂停 200ms、恢复两路 timer、`setVoice` 重启、2s 重试均无过期测试），也尚无 meta 断言能力
   （详见 §5）。第一批测试需要引入可控 timer 注入或等价的确定性驱动。
5. 总体判断：**Reader 可以作为第一批独立实施**，改动是加法式（新增 ownerToken/meta/getExecutionRev、
   调整 `play()` 早退顺序），不需要改设计、不需要改 `app.js` 状态机或 Host；`app.js` 现有
   `onStateChange(s, err)` 只读取第一个参数，追加第三参向后兼容。

---

## 1. 审计方法

- 逐行阅读 `app/web/js/reader.js`（1–449 行，当前工作树与已提交版本一致）。
- 枚举全部 `setTimeout`、`setState`、`rev++`、`opToken++`、`guardValid`、`onStateChange` 调用点，
  分类为“同步命令入口”与“异步回调入口”，并逐一核对 R1.2 §2.2.4 清单。
- 阅读 `app/tests/test-reader.js`（1–380 行），评估其模拟过期回调的能力。
- 阅读 `app/web/js/app.js` 的 `onStateChange` 消费点（约 288 行）确认签名兼容性。
- 未运行测试、未修改任何文件（本报告除外）。

---

## 2. 问题 1 与 2：异步入口清单与 `setState` 出口

### 2.1 现有异步入口清单（reader.js 行号）

| 异步入口 | 位置 | 创建时捕获 | 执行前校验（现状） | 与 R1.2 §2.2.4 对应 |
|---|---|---|---|---|
| utterance `onstart` | 233–245 | `(taskRev, index)` | `self.rev !== taskRev` → stale 丢弃 | 一致 |
| utterance `onend` | 247–259 | `(taskRev, index)` | `rev !== taskRev` → stale；通过后调 `speakSentence`（入口再查一次 rev/state） | 一致 |
| utterance `onerror` | 261–316 | `(taskRev, index)` | `rev !== taskRev` → stale；通过后处理 interrupted/canceled、重试、not-allowed、真实错误 | 一致 |
| `play()` 首句启动 `pendingTimer`（100ms） | 201–208 | `taskRev` | `self.rev === taskRev && state === PLAYING` | 一致 |
| `pause()` 200ms 能力验证 timer | 349–364 | `captureGuard()` 三元组 | `guardValid(guard) && state === PAUSED`；失配不改状态/不 `rev++`/不 cancel | 一致 |
| `onerror` 瞬态重试 timer（2s） | 298–302 | `captureGuard()` 三元组 | `guardValid(retryGuard) && state === PLAYING` | 一致 |
| `resume()` 重排队 timer（100ms，未提交分支） | 386–393 | `captureGuard()` 三元组 | `guardValid(requeueGuard) && state === PLAYING` | 一致 |
| `resume()` 断点续读 timer（100ms） | 406–413 | `captureGuard()` 三元组 | `guardValid(bpGuard) && state === PLAYING` | 一致 |
| `setVoice()` 播放重启 timer（100ms） | 162–168 | 新 `taskRev` | `self.rev === taskRev && state === PLAYING` | 一致 |

补充核实：

- 未发现 `onpause` / `onresume` / `onboundary` / `onmark` 等其他 SpeechSynthesis 回调被使用
  （暂停走能力验证式 200ms timer，见 338–364 行）。
- 未发现 `requestAnimationFrame`、`Promise.then`、`queueMicrotask`、事件监听器等其他异步入口。
- `onSentence` / `onSpeakSubmit` / `onSpeakStart` / `onRetry` / `onStaleCallback` 均在守卫通过后
  或（stale）诊断路径中同步调用，不属于独立异步源。
- `getLeaseEpoch` 是页面注入的同步读取函数；若实现方把它变成异步，属于违反冻结契约，不在本次假设内。

**结论（问题 1）**：现有异步面与 R1.2 清单完全一致，无遗漏入口。第一批只需把已有守卫提升为正式契约
并补齐 meta，不需要新增异步源。

### 2.2 `setState()` 现状与需要的 meta 映射

现状（131–137 行）：

```js
Reader.prototype.setState = function (s, err) {
  this.state = s;
  if (err) this.lastError = err;
  if (typeof this.onStateChange === "function") {
    try { this.onStateChange(s, err); } catch (e) { console.error(e); }
  }
};
```

- 签名没有 `meta`；`Reader` 构造函数中也没有任何 `ownerToken` 字段（47–103 行）。
- `onStateChange` 同步调用，符合 R1.2 §2.2.2；但缺少 `meta.rev` / `ownerToken` / `status` / `reason`。
- `app.js` 消费点（约 288 行）是 `onStateChange: function (s, err) { state.readerState = s; ... }`，
  只读第一参数；**追加第三参 `meta` 向后兼容，第一批不改 `app.js` 也不会破坏现有行为**。

第一批需要为每个 `setState` 调用点确定 `meta.reason`（`ownerToken` 取发出时点的当前归属，
`rev` 取发出时点 `this.rev`，`status === s`）：

| 调用点 | 位置 | status | 建议 reason | ownerToken |
|---|---|---|---|---|
| `play()` 成功起播 | 197 | `playing` | `"playing"` | 本次 `play(text,{ownerToken})` 传入的令牌 |
| `play()` 无 `speechSynthesis` | 183 | `error` | `"error"`（或 `"no-speech"`） | 同上（见 §3.2 顺序要求） |
| `speakSentence` 自然结束 | 214–216 | `idle` | `"natural"` | 当前任务令牌（非 null） |
| `onerror` interrupted/canceled | 273–277 | `idle` | `"interrupted"` / `"canceled"` | 当前任务令牌（非 null） |
| `onerror` 真实错误 | 315 | `error` | `"error"` | 当前任务令牌（非 null） |
| `onerror` `not-allowed` | 309–315 | `error` | `"not-allowed"` | 当前任务令牌（非 null，见 §4） |
| `pause()` 排队窗口分支 | 334 | `paused` | `"paused"` | 当前任务令牌 |
| `pause()` 正常分支 | 347 | `paused` | `"paused"` | 当前任务令牌 |
| `resume()` | 373 | `playing` | `"resumed"` | 当前任务令牌 |
| `stop()` / `setText()` 内部 `stop()` | 434（经 425–435） | `idle` | `"stopped"` | **null**（先清归属再发） |

**结论（问题 2）**：所有 `setState` 出口都能统一携带正确的四元组 meta；唯一结构性缺口是 Reader 没有
`ownerToken` 存储与 meta 构造点。第一批实现就是在上述 10 个调用点统一接入一个内部
`emitState(s, err, reason)`（或给 `setState` 加 `meta` 参数），并保证 §4 的归属保留顺序。

---

## 3. 问题 3：`rev` 变化与设计一致性

### 3.1 现状对照表

| 操作 | 现状 `rev` 行为 | 位置 | R1.2 设计要求 | 一致？ |
|---|---|---|---|---|
| `play()` | 每次调用 `++rev`，清 timer、cancel 旧 utterance、重置计数、同步 `PLAYING` | 188–197 | 新执行代次，旧回调全部作废 | 是（但早退顺序见 §3.2） |
| `stop()` | 先 `rev++`，清 timer、cancel，再 `IDLE` | 425–435 | 显式终止先作废代次；IDLE 回调 `ownerToken=null` | 是（需加 meta/null 归属） |
| `setText()` | 内部 `stop()` → `rev++`，再写句子 | 174–178 | 兼容接口，不承担任务清理 | 是 |
| `setVoice()`（播放中且变化） | `++rev`、清 timer、cancel、100ms 后从当前句重启；**不发状态回调** | 145–169 | 同任务 `ownerToken` 不变，`rev++` | 是 |
| `pause()` 排队窗口分支 | 不 `rev++`（尚未提交任何 utterance），清 timer 后同步 `PAUSED` | 331–336 | 无异步在途，无需作废 | 是 |
| `pause()` 正常分支 | 同步 `PAUSED`；200ms timer 通过守卫后断点路径才 `rev++` | 342–364 | 暂停断点 `rev++` 且不发状态事件 | 是 |
| `resume()` | `opToken++`、同步 `PLAYING`；两路 100ms timer 带三元组 guard | 367–423 | 恢复沿用任务，`rev` 可不变 | 是 |
| 瞬态重试 | `opToken++` + 三元组 guard，**不改 `rev`** | 287–304 | 同句重试同 token/同代次 | 是 |
| `not-allowed` | 校验通过后 `rev++`、清 timer、cancel，再发 `ERROR` | 309–315 | 发 ERROR 前自增代次，meta.rev 取自增后值 | 是（需 meta） |
| 自然结束 | `speakSentence(index>=len)` 在 `rev===taskRev` 与 `PLAYING` 校验后同步 `IDLE` | 211–217 | 有效任务 IDLE，携带原 ownerToken | 是（需 meta） |

### 3.2 发现的顺序缺口（第一批必须处理）

`play()` 当前顺序（180–209 行）：

```js
Reader.prototype.play = function () {
  if (!this.sentences || this.sentences.length === 0) return;      // ① 空句早退：未 rev++
  if (!this.speech) { this.setState(State.ERROR, ...); return; }   // ② 无语音早退：未 rev++、未 cancel
  var taskRev = ++this.rev;                                        // ③ 之后才作废旧代次
  ...
};
```

问题：

1. **失败起播不作废旧播放代次**。若旧任务 A 的 utterance 尚在途，而应用层已为新任务 B 调用
   `play()`，①/② 路径不 `rev++`、不 `cancel()`，A 的旧回调仍可能通过 `rev` 校验继续推进/报错，
   与 R1.2“新 `play(text,{ownerToken: B})` 后旧 A 回调无法影响新任务”的要求冲突。
   （产品路径通常先 `setText()`→`stop()` 已作废 A，但 Reader 契约不能依赖调用方顺序。）
2. **空句路径静默返回**，没有可观察的失败信号；R1.2 §2.5 要求“`reader.play()` 启动失败
   （空句/无 speech 等）→ `finishReadTask(B)`”。目前靠 `app.js` 在调用前自行检查
   `reader.sentences.length`（约 1039 行）规避，属于应用层补丁而非 Reader 契约。
3. 无语音路径在 `rev++` 前发 `ERROR`，meta.rev 会是旧代次（若直接按现状发）；且旧播放未被取消。

**第一批处理建议（实现细节，不改设计）**：

- `play(text, { ownerToken })` 一进入就：保存 `this.ownerToken = options.ownerToken || null`、
  `++rev`、清 timer、cancel 旧 utterance、重置计数，**然后**再做空句/无语音判断；
- 空句与无语音两种失败都统一走 `emitState(ERROR/IDLE, reason, ownerToken)` 或返回可观察结果，
  使应用层能按 §2.5 `finishReadTask(B)`；推荐 Reader 返回布尔值/失败原因并同时发一次带
  `ownerToken=B` 的失败回调，保持与 §2.5 一致；
- 这样即使失败，旧代次也已作废，满足“失败起播不得留下旧回调影响新任务”。

### 3.3 其他观察（无需改设计）

- `stop()` 在已经 IDLE 时仍 `rev++` 并再发一次 IDLE：无害，但第一批测试要允许重复 IDLE
  （`ownerToken=null`，应用层只做被动 UI 同步）。
- `setVoice()` 重启 timer 只用 `rev + state` 校验（无 `opToken`）：现状安全，因为使其过期的
  操作要么 `rev++`（stop/替换/再切音色/新 play），要么在 timer 触发前 `clearPendingTimer()`
  （pause 排队窗口分支），要么改 state（pause/resume）。第一批测试需覆盖“`setVoice` 重启
  100ms 内 pause/stop”两种边界。
- 2s 重试 timer 不存入 `pendingTimer`、不被 `stop()` 主动清除，仅靠三元组 guard 作废：
  符合 R1.2“守卫是唯一权威”，但第一批必须补过期测试。
- `interrupted/canceled` 在 `rev` 匹配且 `PLAYING` 时转 IDLE（273–277 行）：这是有效任务回调，
  第一批 meta reason 应区分 `"interrupted"`/`"canceled"`，应用层按有效 IDLE 终止 token 解锁。

---

## 4. 问题 4：自然结束 / 真实错误 / `not-allowed` 的 `ownerToken` 保留顺序

现状：**Reader 完全没有任务归属信息**（构造函数无 `ownerToken` 字段），因此“清理前保留”目前无从谈起；
第一批必须新增并固定顺序。R1.2 已明确的要求逐条落实方式：

| 场景 | 必须顺序（第一批实现约束） |
|---|---|
| `play(text,{ownerToken})` | 先保存 `this.ownerToken`，再 `rev++`/清理，再判断成功/失败；任何同步 `setState` 的 meta 都用本次 `ownerToken` |
| 自然结束（`speakSentence` 214–216） | `rev===taskRev && PLAYING` 校验通过 → 用**当前** `this.ownerToken` 构造 meta → `setState(IDLE, meta)`；**不得在发回调前把归属清成 null**；发完后可保留归属直到下一次 `play()`/`stop()`（R1.2 只要求 `stop()`/`setText()` 产生 null） |
| 真实错误（315 行） | 同上：先校验 rev → 构造 meta（ownerToken 当前非 null）→ `setState(ERROR, meta)`；归属清理只能在回调之后或由下一次 `play()` 覆盖 |
| `not-allowed`（309–315） | rev 校验通过 → `rev++` 作废旧代次（此时 `this.ownerToken` 仍必须保留）→ 构造 meta（ownerToken 当前、rev=自增后值）→ `setState(ERROR, meta)` → 之后才可按需清理归属 |
| `interrupted/canceled`（273–277） | rev 校验通过 → meta ownerToken 当前 → `setState(IDLE, meta, "interrupted"/"canceled")` |
| `stop()` / `setText()` | `rev++`、清 timer、cancel → **先把 `this.ownerToken = null`** → 构造 meta（ownerToken=null, rev=自增值）→ `setState(IDLE, meta, "stopped")` |

要点（对应你的提醒）：`ownerToken` 的“清理”只能发生在**本次回调 meta 已捕获之后**，或由下一次
`play()` 覆盖；绝不能在自然结束/真实错误路径上先清归属再发回调，否则应用层 `isCurrentReaderMeta`
会因 `ownerToken=null`/不匹配而拒绝合法终止，导致锁不释放。

`not-allowed` 的现有顺序（先 `rev++` 再发 ERROR）与 R1.2 §2.2.2 一致，第一批只需确保 `rev++`
与 `setState(ERROR)` 之间不清理 `this.ownerToken`。

---

## 5. 问题 5：现有测试能否模拟“已入队未执行”的过期回调

### 5.1 现有能力（test-reader.js）

| 能力 | 现状证据 | 覆盖的过期类型 |
|---|---|---|
| 确定性触发旧 utterance 回调 | 第 4 例（189–236 行）：任务 A 播出后替换为 B，人工调用 `uA.onend()`，断言 `onend-stale`、新任务 `currentIndex` 不变 | 旧 `onend`（同样手法可覆盖 `onstart/onerror`） |
| 旧音色回调过期 | 第 7 例（300–339 行）：切音色后人工触发 `uOld.onend()`，断言 stale 与不重复提交 | 旧 `onend`（切音色代次） |
| `not-allowed` 后旧回调失效 | 第 8 例（343–370 行）：`not-allowed` 后 `u.onend()` 记 stale | 终止后旧 `onend` |
| timer 过期（间接） | 第 2 例（125–150 行）连续 5 次 `play` 后等 150ms，只允许最后一次提交 | 旧首句 `pendingTimer`（通过等待真实时钟验证无多余提交） |
| pause/resume 有效路径 | 第 3、6 例：真实 100ms 等待，断言提交计数 | 有效路径，不是过期路径 |

### 5.2 缺口

1. **没有可控 fake-timer 注入**：沙箱把真实 `setTimeout/clearTimeout` 传入 vm（18 行），所有 timer
   测试靠 `await150ms` 等真实时钟；无法把“已入队但尚未执行”的 timer 回调冻结后在 `rev++`
   之后手动触发。对 2s 重试 timer 等长窗口尤其不可靠（当前单元测试还关闭了 `retryOnTransientError`，
   2s 重试路径完全未被覆盖）。
2. **以下过期路径无测试**：
   - 暂停 200ms 验证 timer 过期（pause 后 200ms 内 resume/stop/替换/切音色）；
   - 恢复重排队 / 断点续读 100ms timer 过期；
   - `setVoice` 重启 100ms timer 过期；
   - 2s 瞬态重试 timer 过期（含 lease 前进导致的 guard 失配）。
3. **没有 `onStateChange` meta 断言**：测试构造 Reader 时大多不传 `onStateChange`，即使传了，
   现状回调也没有 meta 可断言。
4. **旧测试断言冻结**（文件头注释与 Stage 1 验收绑定）：第一批只能**追加**测试，不能改写既有
   8 个用例的断言语义；追加用例应继续使用 MockUtterance/MockSpeechSynthesis，避免依赖真实 TTS。

### 5.3 第一批测试建议（实现阶段执行）

- 在 vm 沙箱中注入**可控 timer 工厂**（记录 `(fn, delay)`，提供 `flushTimers()` / `runNext()`），
  用它精确模拟“回调已入队、尚未执行”：先 `play()/pause()/setVoice()` 让 timer 入队，再执行使其
  过期的命令（`rev++`/state 变化），最后手动 `flush` 该 timer，断言 `onStateChange` 无新增、
  `state/currentIndex/speakCalls` 不变、仅 `metrics.staleEvents/staleDrops` 增加。
- 对每个异步入口各建一条过期用例（R1.2 §8.1 第一层清单 1–6 项）。
- 新增 meta 断言：自然结束/真实错误/`not-allowed` 的 `ownerToken` 非 null 且为传入对象同一性、
  `rev === getExecutionRev()`、`status===s`、reason 正确；`stop()` IDLE 的 `ownerToken===null`；
  `not-allowed` 的 `rev` 为自增后值。
- 保留现有 8 个用例原样作为回归基线。

---

## 6. 第一批实现缺口清单（Reader 层，供授权评审）

| 级别 | 缺口 | 位置/说明 | 处理 |
|---|---|---|---|
| P0 | 无 `ownerToken` 存储与 meta 构造 | 构造函数、`setState`（47–137 行） | 新增 `this.ownerToken`、`getExecutionRev()`、`emitState`/`setState(s,err,meta)` |
| P0 | `play()` 早退在 `rev++` 之前 | 180–209 行 | 进入即保存 ownerToken、`rev++`、清理旧播放，再判空句/无语音；失败也发带 ownerToken 的回调（满足 §2.5） |
| P0 | 自然结束/错误/`not-allowed` 归属清理顺序 | 214–216、273–277、309–315 行 | meta 捕获 ownerToken 后才允许清理；`stop()` 先清归属再发 IDLE |
| P0 | `getExecutionRev()` 只读接口 | 无 | 新增，与 `readerTaskRevision` 并存（后者保持兼容） |
| P1 | 全异步入口过期测试（timer 注入） | test-reader.js | 追加 §5.3 建议用例，不改旧断言 |
| P1 | meta 四元组单测 | test-reader.js | 追加用例 |
| P2 | `app.js` 消费点确认 | app.js 约 288 行 | 第一批不改；追加第三参向后兼容，应用层改造留给第二批 |

**明确不需要做的**：不修改 `app.js` 任务状态机、不修改 Host 配置/RPC、不修改第 4 个 UI 开关、
不修改 embed、不改变 `autoLock` 默认值、不引入排队/缓存/补读。

---

## 7. 审计边界与后续

- 本报告为只读审计结果；除新建本文件外，未修改任何产品代码、测试或 embed，未运行测试，未提交 Git。
- 设计基线仍是 `bf743c9`（R1.2 冻结内容）；README 记录提交 `8e9a44c`；Stage A 基线 `cbaee72` 不变。
- 等待本报告审查通过后，再单独授权第一批（仅 Reader：`play(text,{ownerToken})`、
  `getExecutionRev()`、同步 meta 回调、全部异步入口守卫、Reader 独立测试）。
- `app.js` 的 `autoLock: false` WIP 占位继续隔离，不纳入第一批。
