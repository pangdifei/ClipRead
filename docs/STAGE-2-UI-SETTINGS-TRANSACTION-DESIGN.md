# Stage 2.x 主窗口开关持久化事务化 + 设置弹窗语言控件（UI-2）设计

> 状态：**UI-2A 修订稿 v3，待只读复审**（本文档与实施计划为 UI-2A 唯一交付物；
> v3 按复审意见修订：互斥联动字段的失败归属回滚（R-C4/R-C5 + affectedFields + U14）、
> I2 逐字段判定澄清；v2 修订：全局序号记账模型、互斥持久化责任核实、失败文案去结果化、
> 校准失败状态定义、config.get/confirmed 协同规则）
> 前序：`STAGE-2-UI-REFRESH-DESIGN.md`（设置弹窗与设置事务，UI-1）、
> `STAGE-2-AUTO-IMPORT-MODE-DESIGN.md`（Stage A 三开关移入主窗口）、
> `STAGE-2-PLUS-AUTO-APPEND-DESIGN.md`（第 5 开关与互斥）
> 批次边界：不修改 Host/C++；不处理 S11 夹具修复、timelyVoice、语音三件套、Push、`.deveco/` 与三个 diff。

---

## 0. 背景与定位

UI-1 建立了「设置事务」：`settingsDraft` 只在内存、Save 单次字段级 patch、Host ok 后采纳归正
值、失败保留 draft 不落盘、Save 期间控件禁用、取消/Esc/遮罩丢弃。

但主窗口「文本自动处理」面板的 5 个开关仍是**即时保存 + 静默吞错**：

| 现状 | 代码 |
|---|---|
| `change` → 立即改 state → `saveTextOption()` 单字段 `config.set`，`.catch` 吞掉一切失败 | `app.js:2462-2471`、`922-927` |
| 失败后 UI 与 Host 永久分叉（页面认为已改，Host 未落盘），且用户无任何提示 | 同上 |
| 设置事务打开期间，主窗口开关仍可点击并即时写同一组字段，与 draft 并行写 | `app.js:2440-2472` |
| 界面语言：标题旁按钮立即 `config.set`；设置事务已预留 `uiLang` draft 全链路，但**弹窗内无控件** | `app.js:2122-2140`、`817/867-874/893-894/2450-2452`；markup `564-602` 缺 `data-setting="uiLang"` |

**本设计要解决的**：让 5 个主窗口开关的持久化进入与设置事务同口径的「受跟踪提交」——
乐观生效、Host 确认采纳、失败回滚 + 可见反馈、与设置事务互斥；并把界面语言控件接入既有
事务链路（第二个入口共存）。

**不解决的**（明确排除，见 §9）：开关位置迁移、`timelyVoice`/语音三件套、S11 夹具时序
竞态修复、Host 侧并发写入加固。

---

## 1. 决策记录（已裁决，实施不得偏离）

| # | 决策 | 内容 |
|---|---|---|
| D1 | 落点 | 5 个开关**留在主窗口**；Stage A 布局需求与 S11/S13 的 `notInSettings` / `threeSwitches` 断言保持有效 |
| D2 | 语义 | 持久化**事务化**：不再 fire-and-forget，改为受跟踪提交（成功采纳 / 失败回滚 + 反馈） |
| D3 | 范围 | 5 开关 + **设置弹窗语言控件接入**；不含 `timelyVoice`、语音三件套 |
| D4 | 生效时机 | **乐观生效、失败回滚**：点击即改 state/UI，异步提交；仅失败时回滚 |
| D5 | 回滚基准 | 以 **Host 最近确认值**为回滚基准，不回滚到可能过期的本地旧值；必要时 `config.get` 校准 |
| D6 | 互斥 | 设置事务打开期间，主窗口 5 开关**禁用**（两编辑入口不并行写同一组字段） |
| D7 | 语言入口 | 标题旁按钮（立即切换 + 立即提交）与设置弹窗控件（draft + Save）**共存** |
| D8 | 失败反馈 | 复用**主窗口反馈行**（导入反馈同一机制），不引入第二套反馈系统 |

---

## 2. 现状盘点（受管对象）

### 2.1 主窗口 5 开关（本设计的提交状态机对象）

`data-textopt`：`autoImport` / `stripMarkdown` / `stripUrls` / `autoLock` / `autoAppend`
（markup `app.js:510-528`；单测 P1-1 钉死计数 = 5）

- 生效路径：`change` → `state[optKey]` → `applySwitchExclusion()`（autoLock/autoAppend 互斥）
  → `updateView()`；
- 持久化路径：`saveTextOption(name, value)` → 单字段 `config.set` → `.catch(function(){})`；
- 防迟到回滚：`textOptionTouched` + `config.get` 条件采纳（`app.js:2598-2622`）——**保留不变**。

### 2.2 设置事务既有字段（不在本状态机内）

`maxInputChars` / `clearAfterRead`（+ 本批新增的 `uiLang` 控件）继续走 `settingsDraft` →
`saveSettings()` → `applySettingsSaveResult()`，机制不变。

### 2.3 反馈行（复用对象）

`fbLast` / `fbHidden` / `fbTimer` + `feedbackKey()` 映射（`app.js:950-959`）：成功类 2s 后
消失、错误类保留至下次触发。本设计新增「保存失败」类反馈，**复用同一行、同一套规则**。

---

## 3. 总体架构

```
主窗口 5 开关 change
   │ ① 乐观生效（同步，0ms）
   ├─ state[f] = 新值；applySwitchExclusion；updateView()
   │ ② 受跟踪提交（异步）
   ├─ op = { gseq=++globalSeq, primaryField=f, affectedFields }（含互斥联动字段）
   │  对 affectedFields 每个 g：latestSeq[g]=gseq；pending[g] ∪= {gseq}
   │  config.set { f: value }（单字段，保持"每次点击恰 1 条"契约）
   │ ③ 响应处理（逐字段以各自的 latestSeq[g] 与 r 判定，见 R-C3/I2）
   ├─ 成功 → 采纳 Host 归正值（latestSeq[g] ≤ r 才更新 confirmed/state）
   └─ 失败 → 归属回滚 { g | latestSeq[g] === r } 到 confirmed[g] + 反馈行（R-C4/C5）

设置弹窗（既有 draft 事务）
   ├─ 打开：主窗口 5 开关禁用（R-I1）
   ├─ Save：字段级 patch（含新增 uiLang）→ Host 归正 → 采纳 → applyUiLang
   └─ Cancel：只丢 draft，不回滚任何已完成的主窗口开关提交（R-I4）
```

---

## 4. 提交状态机（并发与回滚安全，核心章节）

### 4.1 记账模型（全局序号 + 字段级记账）

> v2 修订：原稿的 `inflight[f]` 单值无法表达同一字段多个在途提交，且 per-field `seq`
> 跨字段不可比（不同字段的序号没有共同时间基准）。改为**全局提交序号 + 字段级记账**，
> 所有新旧比较都发生在同一序号空间内。

对每个受管字段 `f ∈ {autoImport, stripMarkdown, stripUrls, autoLock, autoAppend}` 维护：

| 记账项 | 含义 |
|---|---|
| `globalSeq` | 全局单调递增序号；**每次发起 `config.set` 或 `config.get` 时分配一个**（提交与校准快照共用同一序号空间） |
| `latestSeq[f]` | 字段 `f` 最近一次乐观变更被分配的全局序号（从未变更 = 0） |
| `pending[f]` | 字段 `f` **在途提交的全局序号集合**（无在途 = 空集）；支持同一字段多个在途 |
| `confirmed[f]` | 最近一次 **Host 确认**的值（初始 = 启动 `config.get` 恢复值，见 R-C9） |

**操作（operation）与影响字段（v3 新增）**：一次用户可见变更 = 一个操作
`op = { gseq, primaryField, affectedFields }`——

- `primaryField`：用户直接点击的字段（请求只发它的单字段 `config.set`）；
- `affectedFields`：**本次操作的全部乐观影响字段** = `{primaryField}` ∪ 互斥联动字段
  （如开 autoAppend 联动关 autoLock → `affectedFields = {autoAppend, autoLock}`）；
- 一个操作只分配**一个** `gseq`，对 `affectedFields` 中**每个** `g` 置 `latestSeq[g] = gseq`、
  `pending[g] ∪= {gseq}`——不引入新 RPC、不发第二条 `config.set`；
- 由此每个字段的 `latestSeq[g]` 表示「**该字段当前乐观值归属于哪个操作**」（归属判定，
  见 R-C4/R-C5）；对 `g ∈ affectedFields(op)`，恒有 `latestSeq[g] ≥ op.gseq`
  （后续操作只会把它推高，不会推低）。

`state[f]` 即乐观值：有在途提交时 `state[f]` 可能领先于 `confirmed[f]`。

**响应与序号的绑定**：页面在发起调用时把该次的 `gseq` 闭包进 Promise 处理链，
响应到达时按 `gseq = r` 判定——`r` 是页面本地记账，**不上 wire**（不新增 RPC 字段，Host 无感）。

**不变式**：

- I1：`pending[f] ⊆ 已分配给 f 的序号`，且 `max(pending[f]) ≤ latestSeq[f]`；
- I2：`latestSeq[f]` 只增不减；**采纳/回滚判断一律是「该字段自己的 `latestSeq[g]`」与响应
  `r` 的比较，逐字段独立执行——不同字段的 `latestSeq` 之间不直接互相比较**。`globalSeq`
  全局唯一递增只保证所有序号处于同一时间轴、先后关系有意义（因此「`> r` = 有更新操作」
  的判定合法），**不表示可以拿字段 A 的 `latestSeq` 去决定字段 B 的采纳**；
- I3：真实 Host 时序下 `pending[f]` 内序号按序结算；乱序结算只可能来自人工注入（纵深防御，见 §4.4）；
- I4：失败回滚的合法范围 = **归属该失败操作的字段**，即 `{ g | latestSeq[g] === r }`
  （v3 新增，见 R-C4/R-C5）。

### 4.2 规则

- **R-C1 乐观生效**：`change` 同步完成 `state[f]`、互斥联动、`updateView()`，随后才发起提交。
  运行态零延迟（S13l 的 200ms 窗口、S15 的 350ms、S17 的即时互斥断言均不受 RPC 往返影响）。
- **R-C2 提交**：构造操作 `op = { gseq = ++globalSeq, primaryField = f, affectedFields }`
  （`affectedFields` 含互斥联动字段，见 §4.1）；对 `affectedFields` 中每个 `g` 置
  `latestSeq[g] = gseq`、`pending[g] ∪= {gseq}`；**请求只发 `primaryField` 的单字段
  `config.set`**。快速连点产生多个在途序号（同一字段可有多个 pending）。
  **裁决：保留「每次点击立即发起一条单字段 `config.set`」契约**，不采用单字段提交队列
  串行方案（后者会改变既有请求契约与 S13b 断言口径）。
- **R-C3 成功响应**（携带 `gseq = r`，payload 为**完整归正 config**，Host `configToJson` 全字段）：
  1. 对该操作 `affectedFields` 中每个 `g`：`pending[g]` 中若含 `r` 则移除
     （v3 修正：联动字段与主字段共享同一 `gseq`，须一并移除，否则其 `pending` 永不清空、
     第 4 步的采纳条件永久不满足）；
  2. 对每个受管字段 `g`：**若 `latestSeq[g] > r` → 该字段存在更新操作，完全跳过**
     （不更新 `confirmed[g]`、不覆盖 `state[g]`——过期响应不得以任何方式触碰更新的乐观状态）；
  3. **若 `latestSeq[g] ≤ r` → `confirmed[g] = config[g]`**（Host 权威值记账）；
  4. 接着若 `confirmed[g] !== state[g]` 且 `pending[g]` 为空 → 以 Host 值覆盖 `state[g]`
     并刷新 UI（互斥归正、钳制归正由此收敛——页面不复制互斥规则，与既有口径一致）。
- **R-C4 失败响应（`r === latestSeq[primaryField]`，主字段仍由本次操作拥有最新乐观值）**：
  按 **I4 归属回滚**处理 `affectedFields` 中的每个字段 `g`：
  1. `latestSeq[g] > r` → **跳过**（该字段已被后续用户操作接管，其乐观值不许被旧失败覆盖）；
  2. `latestSeq[g] === r` 且 `confirmed[g]` 已知 → 回滚 `state[g] = confirmed[g]`
     （**各字段用各自的 `confirmed[g]`，不是点击前的本地快照**——主字段与互斥联动字段
     **一并回滚**，防止联动字段残留乐观值造成页面与 Host 分叉）；
  3. `latestSeq[g] === r` 且 `confirmed[g]` 未知（启动 `config.get` 尚未返回或失败）→
     **不盲目回滚**，发起一次 `config.get` 校准（序号规则见 R-C9）；
  4. 对 `affectedFields` 中每个 `g`：`pending[g]` 移除 `r`；
  5. `updateView()`；反馈行显示 R-F1 文案；校准失败的状态定义见 **R-C7b**（逐字段适用）。
- **R-C5 失败响应（`r < latestSeq[primaryField]`，主字段已被后续操作接管）**：
  **主字段不回滚、不覆盖**新乐观状态（新值的最终成败由其自身响应决定）；
  **但 `affectedFields` 中其余仍归属本次操作（`latestSeq[g] === r`）的字段——尤其是互斥
  联动字段——仍按上述 1~3 逐字段回滚/校准**（v3 修订：原稿「不回滚任何字段」会使
  联动关闭字段的乐观值永久残留，与 D5/R-C6 冲突）；各 `pending[g]` 移除 `r`；
  反馈行仍显示 R-F1 文案。
- **R-C6 互斥联动与持久化责任（v2 已完成 Host 侧核实，非推定）**：
  1. 页面侧：`applySwitchExclusion` 关闭的字段并入同一操作的 `affectedFields`、共享同一
     `gseq`（§4.1），乐观更新 `state` 并纳入 `latestSeq`/`pending` 记账，但
     **不单独发第二条 `config.set`**（保持「每次点击恰 1 条」契约）；其失败回滚归属
     由 R-C4/R-C5 的逐字段判定覆盖；
  2. **Host 侧核实结论**：互斥归正由 **Host 配置层**保证并持久化——`config.set` 中
     「仅显式 `autoAppend=true` → 同时写 `autoLock=false`」「仅显式 `autoLock=true` →
     关闭 `autoAppend`」「两者同时 true → autoLock 优先」随**同一次 `configSave` 落盘**
     （`rpc.cpp:341-355`）；加载归正同规则（`config.cpp:91-92`）；
  3. **结论**：单字段 `{autoAppend:true}` 提交不会产生「页面显示关、Host 存开」的分叉；
     响应完整 config 回传归正后的两字段，页面按 R-C3 采纳。**页面不复制该互斥规则**；
  4. 若 Host 侧归正规则将来变动，属 Host 改动，须另行授权（§9）。
- **R-C7 超时/连接断**：按 **R-C4/R-C5 的逐字段归属回滚**处理（无响应体时按 `pending` 中
  该操作的 `gseq` 判定归属），并强制 `config.get` 校准（保守：以 Host 为准）。
- **R-C7b 校准失败的状态定义（v2 新增）**：
  - `confirmed[f]` **已知** → 回滚至该最近已知 Host 确认值（不等校准结果）；
  - `confirmed[f]` **未知且 `config.get` 校准也失败** → **保留当前显示值**（不伪称已还原、
    不回退到初始值），反馈行显示 R-F5「状态未知」文案，等待**下一次成功的 `config.get`**
    （启动恢复、下次 Save 成功返回、或下次校准成功）再收敛。
- **R-C8 与 draft 互斥**：`settingsDraft !== null` 期间 5 开关 `disabled`（见 §5），不产生新 `gseq`。
- **R-C9 `config.get` / Save 完整 config 与 `textOptionTouched` 的协同（v2 新增）**：
  1. **启动 `config.get`**：发起时分配 `gseq = s`（快照时点）；响应到达时对每个受管字段 `g`：
     仅当 `latestSeq[g] ≤ s` 才 `confirmed[g] = cfg[g]`（`latestSeq[g] > s` 的字段不更新，
     避免过期快照覆盖更新的确认状态）；
  2. **state 采纳门控不变**：`textOptionTouched[g]` 仍阻止迟到的 `config.get` 覆盖用户
     已操作的 `state[g]`（旧机制 `app.js:2598-2622` 保留）；
  3. **`confirmed` 更新与 `textOptionTouched` 解耦**：`textOptionTouched` 只挡 `state`，
     **不挡 `confirmed` 记账**——被阻止采纳的字段仍按第 1 步的 `gseq` 门控更新 `confirmed`
     （否则旧机制会连带阻止 Host 确认值更新，使回滚基准过期）；
  4. **运行期间的校准 `config.get`**（R-C4/C7 触发）：同第 1 步规则；
  5. **设置事务 Save 返回完整 config**：Save 请求分配 `gseq = s`；对受管字段 `g` 仅当
     `latestSeq[g] ≤ s` 时刷新 `confirmed[g]`（与 R-I3 同一口径）；`state` 采纳仍按
     既有 `applySettingsSaveResult` 链路。

### 4.3 Host 顺序性核对结论（实施前已核对，非推定）

要求「不能仅凭 WS 有序就假定落盘与响应有序」——已核对实现：

| 事实 | 位置 |
|---|---|
| 每个 WS 连接由独立 detached 线程服务 | `server.cpp:676` `std::thread(clientThread, c).detach()` |
| `wsLoop` 严格串行：recv → parse → `rpcDispatch`（**同步**）→ send 响应 → 下一帧 | `server.cpp:415-460` |
| `config.set` 在 `rpcDispatch` 内同步完成 `configLoad` → 合并 → `configSave`（同步文件写） | `rpc.cpp:290-356` |
| 唯一的异步线程缝是 `clip.read` 事件延迟注入（testMode 专用），不涉 `config.*` | `rpc.cpp:24-38` |

**结论**：单页面连接内 **请求序 = 处理序 = 响应序** 成立；成立的原因是「处理同步」，
不是「TCP/WS 有序」。因此页面侧的 `globalSeq`/`latestSeq`/`pending` 记账属于**纵深防御**
（不依赖 Promise 微任务顺序作为正确性依据），而非性能妥协。

### 4.4 响应时序的两类测试场景（v2 新增，测试准确性）

真实 Host 时序下同一连接内响应**按请求序返回**，因此：

| 类别 | 场景 | 性质 |
|---|---|---|
| T-A 真实时序 | 快速连续提交 → 按序响应 → 最终 `state`/`confirmed`/`config.get` 三方一致 | **常规运行路径**，验收必须覆盖 |
| T-B 人工乱序 | 人为控制 Promise 完成顺序（延迟/反转某次响应），验证过期响应不覆盖新乐观值、过期失败不回滚新值 | **纵深防御测试**，仅验证状态机健壮性；**不得描述为真实 Host 的常规运行场景** |

**既有边界（本批不修，记录在案）**：`configLoad/configSave` 无全局锁，`config.set` 是
读-改-写 → **跨连接并发写存在丢失更新**。产品形态为单页面（单连接），故不构成本批风险；
如需加固属 Host 改动，须另行授权（§9）。

---

## 5. 与设置事务的互斥与快照语义

| 场景 | 语义 |
|---|---|
| R-I1 打开事务 | 快照取**当前乐观 `state`**（`settingsDraft` 初始化口径不变）；同时把主窗口 5 开关置 `disabled`（扩展 `setSettingsControlsDisabled` 的 id 清单，或并列一个 `setMainSwitchesDisabled`） |
| R-I2 在途提交时打开事务 | **允许**。不等待在途提交；Save 的 patch 只含弹窗管理字段（字段级，`app.js:888-894` 不变），不包含 5 开关字段 |
| R-I3 Save | 以事务 patch 为准 → Host 返回完整归正 config → `applySettingsSaveResult()` 统一采纳；其中对受管字段按 **Save 请求的 `gseq` 门控**刷新 `confirmed`（`latestSeq[g] ≤ s` 才更新，见 R-C9-5） |
| R-I4 Cancel / Esc / 遮罩 | 只丢 `settingsDraft`；**不得回滚**打开事务之前已经发生的主窗口开关提交（`confirmed`/`state` 不动）；不重建语言骨架（事务期间按钮禁用 ⇒ `state.uiLang` 未变 ⇒ `state.uiLang === uiLangBuilt`，现状 `cancelSettings` 逻辑 `app.js:842` 天然满足，需测试钉住） |
| R-I5 关闭事务 | 恢复 5 开关可用 |

**已核对**：现有全部夹具点击这 5 个开关时设置弹窗均为关闭态（S13m/S13l 均在
`settings-save` 之后点击，`index.html:903-983`），R-I1 的禁用不击穿任何既有断言。

---

## 6. 界面语言双入口（事务边界）

| 入口 | 行为 |
|---|---|
| L1 标题旁按钮 `data-action="uilang"` | 立即改 `state.uiLang` → 立即 `config.set {uiLang}` → `applyUiLang()` 重建骨架；**`settingsDraft !== null` 时保持禁用**（现状 `app.js:2135`） |
| L2 弹窗内 `data-setting="uiLang"` 控件（**本批新增 markup**） | 只改 `settingsDraft.uiLang` + `uiLangDirty = true`；**不改 `state`、不重建骨架**（弹窗保持可见） |
| L3 Save | `patch.uiLang` → Host 归正 → `applySettingsSaveResult()` 采纳 `state.uiLang` → `applyUiLang()`（既有链路 `867-874`、`893-894`、`910`） |
| L4 Cancel | 丢 draft；**不回退**主窗口语言（L1 已生效的语言不被 Cancel 覆盖——事务期间 L1 禁用，二者天然不交叉，测试钉住） |

**互不覆盖的唯一防线 = 事务期间按钮禁用（L1∩事务 = ∅）**，实施中不得移除该护栏。

**体验约定（须知悉）**：弹窗内改语言只改 draft，**Save 成功后整页才切换**；取消则丢弃。
这是事务语义的自然结果，不提供 draft 阶段预览。

---

## 7. 失败反馈（复用反馈行）

- **R-F1**：提交失败（R-C4/C5/C7）→ 反馈行显示新增文案，**保留至下次操作**（与导入错误类
  同规则）；双语文案入 `STRINGS`（zh/en 各一条）。
  **v2 修订：文案不描述回滚结果**（原稿「保存失败，已还原」在 R-C5（不回滚）与 R-C7b
  （保留当前值）场景下会产生错误反馈）：
  - zh：`保存失败，请检查设置。`
  - en：`Save failed. Please check your settings.`
- **R-F2**：提交成功 → **不提示**（避免噪音；导入成功提示规则不变）。
- **R-F3**：与导入反馈共存——同一反馈行，**后触发者显示**；开关提交失败提示不主动清除导入
  错误提示之外的状态（即按现有 `fbLast` 单条语义，不做队列）。
- **R-F4**：`settingsErr`（弹窗内错误）与反馈行分工不变：弹窗 Save 失败仍走 `settingsErr`；
  主窗口开关失败走反馈行。
- **R-F5**：R-C7b 的「`confirmed` 未知且校准失败」场景 → 反馈行显示**状态未知**文案
  （不伪称已还原），待下次成功 `config.get` 后随 R-F1/R-C9 收敛：
  - zh：`无法确认保存状态，请检查连接。`
  - en：`Could not confirm save status. Please check the connection.`

---

## 8. 风险与缓解

| # | 风险 | 缓解 |
|---|---|---|
| K1 | S13l 要求点击后 **200ms** 内 `st().stripMarkdown === true` | R-C1 乐观生效使 state 同步更新，与 RPC 无关；实施须保证 `change` 处理首行同步完成 state+UI，异步部分不得阻塞 |
| K2 | 快速连点下的回滚基准过期 | R-C4/C5 以 `confirmed` 为基准 + `globalSeq` 判新旧 + `config.get` 校准（R-C9 gseq 门控） |
| K3 | 过期成功响应覆盖新乐观值 | R-C3 第 2 步显式跳过（`latestSeq[g] > r` 时不更新 `confirmed`、不覆盖 `state`） |
| K3b | 同一字段多在途提交的记账漏洞（v2 复审发现） | `pending[f]` 改为序号集合而非单值；`globalSeq` 提供共同比较基准（§4.1/§4.2） |
| K3c | 互斥联动字段未提交导致重启后恢复错误（v2 复审发现） | R-C6 已核实 Host 配置层归正并随同一 `configSave` 落盘（`rpc.cpp:341-355`），单字段提交无分叉 |
| K3d | 互斥联动字段在提交失败时不回滚，乐观值残留造成页面与 Host 分叉（v3 复审发现） | R-C4/R-C5 按 I4 归属回滚：`{ g \| latestSeq[g] === r }` 逐字段回滚到各自 `confirmed[g]`，被后续操作接管的字段不回滚；单测 U14 钉住 |
| K4 | 语言 draft 阶段不预览 | §6 体验约定，写入验收说明，不作为缺陷 |
| K5 | 反馈行被导入提示覆盖 | R-F3 规则明确为「后触发者显示」，不引入队列 |
| K6 | 68 项 part4 证据缺口 | 见实施计划「独立验收阶段」：本批纳入归档，但须在 UI-2 专项通过后另行确认执行条件 |
| K7 | `web/js/app.js` 与 `tests/reader/js/app.js` 漂移 | 两者当前字节级相同；实施计划要求改后校验哈希一致 |

---

## 9. 冻结条款核对

| 条款 | 本设计影响 |
|---|---|
| 不修改 Host/C++ | **遵守**：`config.set` 已支持所需字段与多字段 patch，`configToJson` 已回传全字段，且互斥归正已由 Host 配置层实现（R-C6 核实 `rpc.cpp:341-355`、`config.cpp:91-92`）——本批零 Host 改动（跨连接写加固如需，另行授权） |
| 无新 RPC | **遵守**：仅既有 `config.get` / `config.set`；`globalSeq`/`latestSeq`/`pending` 不上 wire |
| 铁律：失败不动作 | **加强**：失败从「静默」改为「回滚 + 反馈」，不产生额外状态写入 |
| 配置不存阅读文本 | 遵守（只涉及配置字段） |
| 无 localStorage / 无剪贴板写入 | 遵守 |
| Stage A 布局（三开关在主窗口） | **不变**（D1） |
| S11 独立问题 | 本批不触碰（其夹具时序竞态另行修复） |

---

## 10. 验收标准（两层）

### 第一层：UI-2 专项验收（UI-2C 完成后）

1. 新增断言全部通过：失败回滚（**含互斥联动字段一并回滚、被接管字段不回滚**，U14）+ 反馈行、
   事务打开期间 5 开关禁用、语言控件 draft 全链路
   （改→取消丢弃 / 改→Save→Host 归正采纳）、双入口共存不互相覆盖、并发提交的序号判定
   （**T-A 真实时序**：连续提交按序结算最终一致；**T-B 人工乱序**：过期响应不覆盖新乐观值、
   失败不回滚更新的乐观值——后者为纵深防御测试，见 §4.4）。
2. 既有回归全部通过：S11、S13（9 项，含 S13b 单字段契约、S13l 200ms、S13m 合并保护）、
   S15、S17/S18；单测 P1-1 ~ P1-4。
3. 双语文案齐全：R-F1 保存失败文案与 R-F5 状态未知文案各 zh/en 一条。
4. `verify-embed` 通过；`web/js/app.js` 与 `tests/reader/js/app.js` 哈希一致。
5. **第一层验收不依赖第二层**：完整 part4 运行与证据归档属 UI-2D（独立授权），
   不构成 UI-2C 的前置条件；边界见实施计划 §5/§6。

### 第二层：完整证据归档（**独立验收阶段**，须另行确认执行条件后运行）

1. 按授权运行 part4，核实 68+ 项实际覆盖情况，**不预设全部通过**。
2. 保存原始日志、退出码、测试清单及 SHA256，生成最终归档清单。
3. 不清理 `.deveco/` 与三个 diff；不顺带处理 S11 独立问题。

---

## 11. 修订记录

| 日期 | 修订 |
|---|---|
| 2026-12-20 | UI-2A 初稿：D1~D8 决策固化、提交状态机（R-C1~C8）、事务互斥（R-I1~I5）、语言双入口（L1~L4）、反馈规则（R-F1~F4）、Host 顺序性核对结论、两层验收 |
| 2026-12-20 | **UI-2A 修订稿 v2（按复审意见）**：① §4.1 记账模型改全局序号 + 字段级 `latestSeq`/`pending` 集合，废除单值 `inflight` 与跨字段不可比的 per-field `seq`；② R-C6 补互斥持久化责任核实（Host 配置层 `rpc.cpp:341-355` / `config.cpp:91-92`）；③ R-F1 文案去结果化 + 新增 R-F5 状态未知文案；④ 新增 R-C7b 校准失败状态定义；⑤ 新增 R-C9 `config.get`/Save 与 `textOptionTouched` 协同规则（confirmed 与 state 解耦、gseq 门控）；⑥ 新增 §4.4 T-A/T-B 两类时序测试场景；⑦ §10 增加第一层不依赖第二层条款 |
| 2026-12-20 | **UI-2A 修订稿 v3（按复审意见）**：① §4.1 新增操作/op 与 `affectedFields` 概念（一次操作一个 gseq 覆盖主字段 + 联动字段）；② R-C4/R-C5 改为**逐字段归属回滚**（`{ g \| latestSeq[g] === r }` 回滚到各自 `confirmed[g]`，被接管字段跳过，confirmed 未知走 R-C7b），废除 R-C5「不回滚任何字段」；③ R-C2/R-C6/R-C7/架构图对齐操作模型；④ I2 澄清「逐字段独立判定，不同字段 latestSeq 不互比」，新增 I4 回滚范围不变式；⑤ 风险新增 K3d；⑥ §10 验收补联动回滚断言；⑦ 连带修正：R-C3/R-C4 的 `pending` 移除须覆盖 `affectedFields` 全部字段（否则联动字段 pending 永不清空） |
