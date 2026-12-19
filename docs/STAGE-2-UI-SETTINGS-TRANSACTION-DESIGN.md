# Stage 2.x 主窗口开关持久化事务化 + 设置弹窗语言控件（UI-2）设计

> 状态：**UI-2A 待复审**（本文档与实施计划为 UI-2A 唯一交付物）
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
   ├─ seq[f]++；config.set { f: value }（单字段，保持"每次点击恰 1 条"契约）
   │ ③ 响应处理（按 seq 判定有效性）
   ├─ 成功 → 采纳 Host 归正值（全字段校准 confirmed，见 R-C3）
   └─ 失败 → 回滚到 confirmed[f] / config.get 校准 + 反馈行（R-C4/C5）

设置弹窗（既有 draft 事务）
   ├─ 打开：主窗口 5 开关禁用（R-I1）
   ├─ Save：字段级 patch（含新增 uiLang）→ Host 归正 → 采纳 → applyUiLang
   └─ Cancel：只丢 draft，不回滚任何已完成的主窗口开关提交（R-I4）
```

---

## 4. 提交状态机（并发与回滚安全，核心章节）

### 4.1 每字段记账

对每个受管字段 `f ∈ {autoImport, stripMarkdown, stripUrls, autoLock, autoAppend}` 维护：

| 记账项 | 含义 |
|---|---|
| `seq[f]` | 单调递增提交序号（每次用户可见变更 `++`，含互斥联动关闭的字段） |
| `confirmed[f]` | 最近一次 **Host 确认**的值（初始 = 启动 `config.get` 恢复值） |
| `inflight[f]` | 最近一次在途提交的序号（无在途 = 0） |

`state[f]` 即乐观值：有在途提交时 `state[f]` 可能领先于 `confirmed[f]`。

> `seq` 只在页面内记账，**不上 wire**（不新增 RPC 字段，Host 无感）。

### 4.2 规则

- **R-C1 乐观生效**：`change` 同步完成 `state[f]`、互斥联动、`updateView()`，随后才发起提交。
  运行态零延迟（S13l 的 200ms 窗口、S15 的 350ms、S17 的即时互斥断言均不受 RPC 往返影响）。
- **R-C2 提交**：单字段 `config.set`；`inflight[f] = seq[f]`。快速连点产生多个在途提交。
- **R-C3 成功响应**：响应携带**完整归正 config**（Host `configToJson` 全字段）。
  1. 对每个受管字段 `g`：若 `inflight[g] === 0` 或该响应对应 `g` 的最新序号 →
     `confirmed[g] = config[g]`；
  2. 对每个 `g`：**若 `g` 存在更新的在途提交（`inflight[g] > 该响应序号`）→ 保留乐观值，
     不采纳**（过期响应不得覆盖更新的乐观状态）；
  3. 若采纳后的 `confirmed[g] !== state[g]` 且 `g` 无在途提交 → 以 Host 值覆盖 `state[g]` 并
     刷新 UI（互斥归正、钳制归正由此收敛——页面不复制互斥规则，与既有口径一致）。
- **R-C4 失败响应（该字段最新提交）**：回滚 `state[f] = confirmed[f]`（**不是**点击前的本地
  快照）；若 `confirmed[f]` 未知或与 Host 可能不一致 → 发起一次 `config.get` 以 Host 当前值
  校准；`updateView()`；反馈行显示失败（R-F1）。
- **R-C5 失败响应（非最新，已有更新的点击在途）**：**不回滚、不覆盖**新乐观状态，仅记账 +
  反馈行提示失败；新值的最终成败由其自身响应决定。
- **R-C6 互斥联动**：`applySwitchExclusion` 关闭的字段同样 `seq++` 并纳入记账（其值变化会
  由当前提交的完整 config 响应在 R-C3 中校准/采纳）；`textOptionTouched` 语义保留。
- **R-C7 超时/连接断**：按 R-C4 失败处理，并强制 `config.get` 校准（保守：以 Host 为准）。
- **R-C8 与 draft 互斥**：`settingsDraft !== null` 期间 5 开关 `disabled`（见 §5），不产生新 `seq`。

### 4.3 Host 顺序性核对结论（实施前已核对，非推定）

要求「不能仅凭 WS 有序就假定落盘与响应有序」——已核对实现：

| 事实 | 位置 |
|---|---|
| 每个 WS 连接由独立 detached 线程服务 | `server.cpp:676` `std::thread(clientThread, c).detach()` |
| `wsLoop` 严格串行：recv → parse → `rpcDispatch`（**同步**）→ send 响应 → 下一帧 | `server.cpp:415-460` |
| `config.set` 在 `rpcDispatch` 内同步完成 `configLoad` → 合并 → `configSave`（同步文件写） | `rpc.cpp:290-356` |
| 唯一的异步线程缝是 `clip.read` 事件延迟注入（testMode 专用），不涉 `config.*` | `rpc.cpp:24-38` |

**结论**：单页面连接内 **请求序 = 处理序 = 响应序** 成立；成立的原因是「处理同步」，
不是「TCP/WS 有序」。因此页面侧的 per-field `seq` 属于**纵深防御**（不依赖 Promise 微任务
顺序作为正确性依据），而非性能妥协。

**既有边界（本批不修，记录在案）**：`configLoad/configSave` 无全局锁，`config.set` 是
读-改-写 → **跨连接并发写存在丢失更新**。产品形态为单页面（单连接），故不构成本批风险；
如需加固属 Host 改动，须另行授权（§9）。

---

## 5. 与设置事务的互斥与快照语义

| 场景 | 语义 |
|---|---|
| R-I1 打开事务 | 快照取**当前乐观 `state`**（`settingsDraft` 初始化口径不变）；同时把主窗口 5 开关置 `disabled`（扩展 `setSettingsControlsDisabled` 的 id 清单，或并列一个 `setMainSwitchesDisabled`） |
| R-I2 在途提交时打开事务 | **允许**。不等待在途提交；Save 的 patch 只含弹窗管理字段（字段级，`app.js:888-894` 不变），不包含 5 开关字段 |
| R-I3 Save | 以事务 patch 为准 → Host 返回完整归正 config → `applySettingsSaveResult()` 统一采纳；其中对**无在途提交**的受管字段可顺带刷新 `confirmed`（与 R-C3 同一口径） |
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
  同规则）；双语文案入 `STRINGS`（zh/en 各一条，如「保存失败，已还原」/ "Save failed; reverted"）。
- **R-F2**：提交成功 → **不提示**（避免噪音；导入成功提示规则不变）。
- **R-F3**：与导入反馈共存——同一反馈行，**后触发者显示**；开关提交失败提示不主动清除导入
  错误提示之外的状态（即按现有 `fbLast` 单条语义，不做队列）。
- **R-F4**：`settingsErr`（弹窗内错误）与反馈行分工不变：弹窗 Save 失败仍走 `settingsErr`；
  主窗口开关失败走反馈行。

---

## 8. 风险与缓解

| # | 风险 | 缓解 |
|---|---|---|
| K1 | S13l 要求点击后 **200ms** 内 `st().stripMarkdown === true` | R-C1 乐观生效使 state 同步更新，与 RPC 无关；实施须保证 `change` 处理首行同步完成 state+UI，异步部分不得阻塞 |
| K2 | 快速连点下的回滚基准过期 | R-C4/C5 以 `confirmed` 为基准 + seq 判新旧 + `config.get` 校准 |
| K3 | 过期成功响应覆盖新乐观值 | R-C3 第 2 步显式拒绝（`inflight[g] > 响应序号` 时不采纳） |
| K4 | 语言 draft 阶段不预览 | §6 体验约定，写入验收说明，不作为缺陷 |
| K5 | 反馈行被导入提示覆盖 | R-F3 规则明确为「后触发者显示」，不引入队列 |
| K6 | 68 项 part4 证据缺口 | 见实施计划「独立验收阶段」：本批纳入归档，但须在 UI-2 专项通过后另行确认执行条件 |
| K7 | `web/js/app.js` 与 `tests/reader/js/app.js` 漂移 | 两者当前字节级相同；实施计划要求改后校验哈希一致 |

---

## 9. 冻结条款核对

| 条款 | 本设计影响 |
|---|---|
| 不修改 Host/C++ | **遵守**：`config.set` 已支持所需字段与多字段 patch，`configToJson` 已回传全字段；本批零 Host 改动（跨连接写加固如需，另行授权） |
| 无新 RPC | **遵守**：仅既有 `config.get` / `config.set`；`seq` 不上 wire |
| 铁律：失败不动作 | **加强**：失败从「静默」改为「回滚 + 反馈」，不产生额外状态写入 |
| 配置不存阅读文本 | 遵守（只涉及配置字段） |
| 无 localStorage / 无剪贴板写入 | 遵守 |
| Stage A 布局（三开关在主窗口） | **不变**（D1） |
| S11 独立问题 | 本批不触碰（其夹具时序竞态另行修复） |

---

## 10. 验收标准（两层）

### 第一层：UI-2 专项验收（UI-2C 完成后）

1. 新增断言全部通过：失败回滚 + 反馈行、事务打开期间 5 开关禁用、语言控件 draft 全链路
   （改→取消丢弃 / 改→Save→Host 归正采纳）、双入口共存不互相覆盖、并发提交的 seq 判定
   （过期响应不覆盖新乐观值、失败不回滚更新的乐观值）。
2. 既有回归全部通过：S11、S13（9 项，含 S13b 单字段契约、S13l 200ms、S13m 合并保护）、
   S15、S17/S18；单测 P1-1 ~ P1-4。
3. 双语文案齐全（zh/en 各一条失败反馈）。
4. `verify-embed` 通过；`web/js/app.js` 与 `tests/reader/js/app.js` 哈希一致。

### 第二层：完整证据归档（**独立验收阶段**，须另行确认执行条件后运行）

1. 按授权运行 part4，核实 68+ 项实际覆盖情况，**不预设全部通过**。
2. 保存原始日志、退出码、测试清单及 SHA256，生成最终归档清单。
3. 不清理 `.deveco/` 与三个 diff；不顺带处理 S11 独立问题。

---

## 11. 修订记录

| 日期 | 修订 |
|---|---|
| 2026-12-20 | UI-2A 初稿：D1~D8 决策固化、提交状态机（R-C1~C8）、事务互斥（R-I1~I5）、语言双入口（L1~L4）、反馈规则（R-F1~F4）、Host 顺序性核对结论、两层验收 |
