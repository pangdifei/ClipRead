# Stage 2 — 剪贴板自动导入模式设计（autoImport 开关）

状态：**R1 修订稿已批准实施**（D7 已确认：fail-closed、单点作用域）
前置基线：`623af5f`（v0.2-stage2-ui-refresh 冻结，四道门禁全绿）

---

## 1. 背景与问题

当前产品模式（`runProduct` → `clipboardStart()`）**无条件**持续监听剪贴板：任何复制都会立即
替换页面文本（去重 + 超限只报量）。这带来两个问题：

1. **用户无法关闭**：只想手动导入（按钮 / `Ctrl+Shift+V`）时，复制一段无关文本（如密码、
   文件名、聊天记录）也会覆盖正在阅读的内容；
2. **与设计裁定的历史遗留**：`STAGE-2-INPUT-MECHANISM-DESIGN.md` §147 / 裁定 E 曾申请
   「产品模式不再启动监听」，但实际落地保留了监听——该分歧需要收敛。

本阶段把「是否自动导入」变成一个**用户可控、持久化的模式开关**，默认值保持现状（开），
既有行为与全部既有门禁零变化。

**明确不做**：导入前确认/替换提示、重复复制提示、导入历史、剪贴板内容上传、任何写入
系统剪贴板的操作（铁律 1 不变）。

---

## 2. 需求

### 2.1 配置字段（单一来源）

| 项 | 值 |
|---|---|
| 字段 | `config.json` → `autoImport`（bool） |
| 默认 | `true`（缺省/类型不符 → `true`，老配置文件行为不变） |
| 读取 | 宿主严格恢复；页面经 `config.get` 获取 |
| 写入 | 合并式 `config.set`（缺字段保持原值），与 `maxInputChars` 同路 |
| 内容边界 | 配置**绝不保存阅读文本**（不变） |

**配置异常分级策略**（评审修订，区分「字段级」与「文件级」）：

| 情况 | 行为 | 理由 |
|---|---|---|
| 老配置缺少 `autoImport` 字段 | `true` | 兼容老配置，行为零迁移 |
| 字段类型错误（如 `"autoImport":"yes"`） | `true`（按严格恢复丢弃该字段） | 与 `timelyVoice` 等既有字段的严格恢复一致 |
| **配置文件整体无法读取/解析失败** | **剪贴板自动导入路径 fail-closed**：gate 处记日志并直接 return（不读剪贴板） | 用户曾主动关闭的隐私预期不能因文件损坏而静默翻转为 fail-open |

**fail-closed 的作用域限定（关键）**：只落在 `handleClipboardUpdate` 的 gate 一处
（`configLoad` 返回 `false` → 拒绝读取剪贴板），**不修改 `configLoad` 本身的返回语义、
不改动其他任何调用方**（`config.get`/`config.set`/上限判定仍按现状回退默认值）——
即不动整个配置系统的默认策略，仅剪贴板读取这一条隐私敏感路径单点收紧。
已知边界：配置损坏期间页面开关显示默认值（开）而宿主实际不自动导入，
用户重新保存设置即修复文件、恢复一致；记录为可接受边缘态。

### 2.1.1 测试观测点：宿主剪贴板读取计数（评审补强）

「页面零事件」只能证明**没有用户可见的自动导入**，不能证明**宿主没读剪贴板**。
新增**仅测试模式**（`g_app.testMode`）的读取计数日志（不新增 RPC、不在产品日志暴露内容）：

| 计数 | 位置 | 日志行（仅 testMode） |
|---|---|---|
| `path=auto` | `handleClipboardUpdate` 通过 gate 后、`clipboardReadText` 调用处 | `CLIP_READ path=auto n=<累计>` |
| `path=manual` | `rpc.cpp` `clip.read` 读取剪贴板处 | `CLIP_READ path=manual n=<累计>` |

- 计数为宿主进程内 `std::atomic<int>`，只增不重置（单次测试运行内单调）；
- 日志只含路径与计数，**不含剪贴板内容**；
- 产品模式（非 testMode）零额外日志、零计数开销；
- 断言方（part4 driver）解析 `host.log` 中的 `CLIP_READ` 行做前后差值比对
  （与 r2 解析 `LEASE_GRANT` 同惯例）。

### 2.2 宿主侧行为（gate = 可停用监听）

`handleClipboardUpdate()` 调整为**先配置后剪贴板**：

```
WM_CLIPBOARDUPDATE
  → ok = configLoad()       // 复用现有每次事件现读配置的模式（先于任何剪贴板访问）
  → if (!ok) { log; return; }        // 文件级损坏 → fail-closed：不读剪贴板（§2.1）
  → if (!cfg.autoImport) return;     // 关：零剪贴板读取、零状态变更、零事件
  → CLIP_READ path=auto（testMode）  // 观测点 §2.1.1
  → 剪贴板读取 → 去重 → 上限判定 → 广播 clipboard.changed   // 开：与现状完全一致
```

- **关时的可观测行为与「无监听」一致**：不读系统剪贴板（隐私：开关关闭后宿主不碰剪贴板）、
  不更新 `clipText/clipHasText`、不产生任何 WS 事件、不写日志；
- **实现选择：语义停用而非线程销毁**。监听线程/消息循环保留（`GetMessage` 阻塞，零成本），
  拒绝动态启停线程的理由：启停竞态、`config.set` 需要额外通知通道、收益为零；
- **`clip.read`（手动导入）不受开关影响**：始终现读剪贴板，开关关闭时仍是唯一导入入口；
- **竞态说明**：切换瞬间已在处理中的事件可能仍交付一次——可接受（与现状的并发语义一致）；
- **去重边界**：关→开后重新复制与关闭前相同的内容，宿主去重可能抑制事件；此时页面文本
  本就相同（或可手动导入），无用户可见问题，记录为已知边界。

### 2.3 设置弹窗 UI

在现有设置模态中「单次输入上限」区块下方新增一行：

```
[开关] 自动导入剪贴板
       关闭后，复制内容不会自动导入；可通过导入按钮、Ctrl+Shift+V 或直接粘贴到文本框导入。
```

- 开关为 checkbox 样式（沿用弹窗控件风格，`app.css` 新增 `.settings-switch` 类）；
- 打开弹窗时经 `config.get` 预填当前值；
- **与弹窗其余改动同命运**：取消 / Esc / 点击遮罩 → 丢弃；「保存」→ 与其他字段一并经
  合并式 `config.set` 落盘（不新增 RPC）；
- 保存为 `false` 后**立即生效**（宿主下一事件即 gate）；已显示的文本、朗读状态一律不动；
- 保存为 `true` 后**不立即导入**当前剪贴板——下一次复制才触发（避免开关瞬间被旧剪贴板
  内容突袭覆盖）。

### 2.4 双语文案（i18n）

| key | zh | en |
|---|---|---|
| `autoImportLabel` | 自动导入剪贴板 | Auto-import clipboard |
| `autoImportNote` | 关闭后，复制内容不会自动导入；可通过导入按钮、Ctrl+Shift+V 或直接粘贴到文本框导入。 | When off, copied text won't be imported automatically. Use the Import button, Ctrl+Shift+V, or paste directly into the editor. |

> 文案必须包含**直接粘贴**入口（评审修订 #1）：§2.5 已规定 textarea 粘贴不受开关影响，
> 若只写按钮与快捷键，用户会误以为关闭开关后文本框粘贴也被禁用。

### 2.5 与既有功能的关系

| 功能 | 开关=开（默认） | 关 |
|---|---|---|
| 自动导入（监听） | 现状不变 | **停用**（不读不发） |
| 按钮 / `Ctrl+Shift+V` 手动导入 | 可用 | **可用（唯一入口）** |
| 粘贴（textarea） | 可用 | 可用（与剪贴板监听无关） |
| `timelyVoice` 自动朗读 | 不变 | 不变（导入都没有，无从触发） |
| 超限拒绝 / 状态栏四态 | 不变 | 手动导入路径同语义 |
| Lease / 朗读 / 语音设置 | 不变 | 不变 |

---

## 3. 文件改动清单

| 文件 | 改动 |
|---|---|
| `app/host/config.hpp` | `bool autoImport = true;` |
| `app/host/config.cpp` | 严格恢复：仅字面 `true`/`false` 生效，其余（缺失/类型不符）→ `true` |
| `app/host/rpc.cpp` | `config.get` 返回 `autoImport`；`config.set` 合并式接收（仅 bool 生效）；`clip.read` 读取处加 `CLIP_READ path=manual` 计数（§2.1.1） |
| `app/host/clipboard.cpp` | `handleClipboardUpdate` 重排：configLoad → 文件级损坏 fail-closed → autoImport gate → `CLIP_READ path=auto`（testMode）→ 再读剪贴板；上限判定复用同一次 configLoad；testMode 原子计数器 |
| `app/web/js/app.js` | 设置弹窗新增开关行；`config.get` 采纳 `autoImport`；保存随弹窗一并提交；i18n 4 键 |
| `app/web/css/app.css` | `.settings-switch` 及行样式 |
| `app/tests/reader/index.html` | 启动基线归一化 `autoImport:true`；新增 S11 场景（见 §4） |
| `app/tests/part4-test.ps1` | S11 驱动：3 个 helper 推送动作（A/B/C）、`Get-ClipReadN` 计数快照 + 8 条断言（5 页面侧 + 3 宿主侧，ASCII-only） |
| `app/tests/r2/index.html`、`app/tests/clip/index.html`、`app/tests/autoplay/index.html` | 启动基线归一化 `autoImport:true`（与 maxInputChars 归位同惯例：中断残留 false 会让三门禁的自动交付/自动触发路径静默失败——autoplay 整条触发链即剪贴板事件） |
| `README.md` | 功能 bullet 补一句开关说明（中英） |
| `app/host/web_embed.hpp` | 构建期自动再生成，不手改 |

---

## 4. 测试计划

### 4.1 S11 场景（part4 夹具，串接 driver helper 推送）

每步同时采集**页面侧证据**（夹具断言）与**宿主侧证据**（driver 解析 `host.log`
的 `CLIP_READ` 计数差值，§2.1.1）：

1. 打开设置 → 开关预填 `true`，弹窗内切为 `false` → 保存 → `config.get` 确认
   `autoImport:false` 持久化、弹窗关闭；
2. driver 推送文本 A → **否定断言**：页面文本不变、无 `clipboard.changed`、状态栏不变
   （等待窗口 ≥500ms）；**且 `CLIP_READ path=auto` 计数不变（宿主未读剪贴板）**；
3. 夹具点击「导入剪贴板」→ 手动导入**交付**文本 A；**且 `CLIP_READ path=manual`
   计数 +1（读取只发生在手动路径）**；
4. driver 推送文本 B（开关仍关）→ 仍不交付，文本仍为 A；**`path=auto` 计数仍不变**；
5. 夹具重新打开设置 → 切回 `true` → 保存 → `config.get` 确认；
6. driver 推送文本 C → **自动交付**（恢复现状）；**且 `path=auto` 计数 +1**；
7. 收尾：确认 `autoImport` 已还原 `true`（与上限归位同惯例，防残留污染后续门禁）。

> 负面证据与正面证据成对：关时 auto 计数冻结 + 手动计数可增；开后 auto 计数恢复增长。
> 「页面零事件」证明无用户可见导入，「auto 计数冻结」证明宿主根本没碰剪贴板。

### 4.2 既有门禁

| 门禁 | 预期 |
|---|---|
| unit | 8/8 不变（无阅读逻辑改动） |
| part4 | 38/38（原 30 + S11 的 5 条页面侧 + 3 条宿主侧计数断言） |
| clip | 18/18 不变（启动归一化 `autoImport:true` 后 = 现状） |
| r2 | 25/25 不变（OVERLIMIT 归位逻辑不动 + 启动归一化） |
| autoplay | 14/14 不变（启动归一化后触发链不变） |

---

## 5. 冻结条款核对

| 条款 | 本设计影响 |
|---|---|
| 铁律 1（剪贴板只读） | 不变；开关关闭后**连读取都不发生**（更强） |
| 铁律 3（失败不动作） | 不变 |
| 无新 RPC | **遵守**：仅 `config.get`/`config.set` 既有方法扩字段 |
| 配置不存阅读文本 | 遵守 |
| 无 localStorage / 无剪贴板写入（冻结 #9） | 遵守 |
| 裁定 E（产品模式监听删除） | **正式修订（评审修订 #2，D5）**：本设计不再要求产品模式删除剪贴板监听器，改为默认启用、用户可关闭的语义 Gate；关闭状态不调用任何剪贴板读取 API、不更新剪贴板状态、不发送自动导入事件。这是对裁定 E 的**明确取代**，不宣称两种实现等价 |

---

## 6. 验收标准

1. `autoImport` 缺失/非布尔 → 恢复为 `true`（老配置行为不变）；
2. `config.get` 含 `autoImport`，`config.set` 合并式写入仅接受 bool；
3. 设置弹窗开关预填准确，取消/Esc/遮罩丢弃，保存持久化；双语文案齐全
   **且含直接粘贴入口**（评审修订 #1）；
4. `autoImport:false` 时复制文本 → 页面零事件、文本不变，**且 `CLIP_READ path=auto`
   计数不变（宿主未读剪贴板，评审补强 #3）**；
5. `autoImport:false` 时按钮 / `Ctrl+Shift+V` 手动导入正常交付，
   **且 `CLIP_READ path=manual` 计数 +1**；
6. `autoImport:false` 时粘贴 textarea 不受影响；已有文本与朗读状态不被清动；
7. 切回 `true` 后不发生陈旧剪贴板的立即导入，下一次复制恢复自动导入
   **且 `path=auto` 计数恢复增长**；
8. 开关状态跨刷新持久（经 config）；
9. 配置文件整体解析失败 → 剪贴板自动导入路径 fail-closed（不读剪贴板、记日志），
   **且仅该路径收紧**：`configLoad` 语义与其余调用方行为不变（评审修订 #4）；
10. 默认配置下全部既有门禁绿（行为零变化）；
11. 冻结 #9 扫描干净（无剪贴板写入、无 localStorage、无新 RPC）；
12. 产品模式（非 testMode）无 `CLIP_READ` 日志、无计数开销。

---

## 7. 决策记录

| # | 决策 | 结论 |
|---|---|---|
| D1 | 开关形态 | 设置弹窗内一行开关，随弹窗保存/丢弃 |
| D2 | 默认值 | `true`（现状即默认，零迁移） |
| D3 | 关闭时监听处置 | **语义 gate**（先配置后剪贴板，零读取零事件），不销毁监听线程 |
| D4 | 开启时机语义 | 保存为开后不立即导入，下一次复制才触发 |
| D5 | 与裁定 E 的关系（评审修订 #2） | **正式修订历史裁定 E**：不再要求产品模式删除剪贴板监听器，改为默认启用、用户可关闭的语义 Gate；关闭状态不调用任何剪贴板读取 API、不更新剪贴板状态、不发送自动导入事件。是明确取代，不宣称与「删除监听」等价（差异如实记录：监听注册/系统通知仍存在，读取与事件不存在） |
| D6 | 关→开后重复内容 | 宿主去重可能抑制事件，记录为已知边界（无用户可见影响） |
| D7 | 配置文件级解析失败（评审修订 #4，**已确认**） | 剪贴板自动导入路径 **fail-closed**（gate 拒读 + 日志）；**仅此单点**，`configLoad` 返回语义与 `config.get/set`、上限判定等调用方一律不动——不改变整个配置系统的默认策略。作用域与理由见 §2.1 |
| D8 | 关闭文案（评审修订 #1） | 必须包含直接粘贴入口（导入按钮、Ctrl+Shift+V、粘贴到文本框三者并列），见 §2.4 |

---

## 8. 实施顺序（评审建议采纳）

1. Host 配置字段与严格恢复（`config.hpp`/`config.cpp`）；
2. `config.get`/`config.set` 扩展（`rpc.cpp`）；
3. `handleClipboardUpdate()` gate + fail-closed + `CLIP_READ` 计数（`clipboard.cpp`、
   `clip.read` 计数点 `rpc.cpp`）；
4. 设置弹窗开关与中英文文案（`app.js`/`app.css`）；
5. S11 测试与隐私读取计数验证（`tests/reader/index.html`、`part4-test.ps1`）；
6. 全部门禁回归。

**边界重申**：不修改 Stage 1 冻结代码；不改变 `clip.read` 手动导入行为；不改变
`timelyVoice`；不改变 Lease/`taskRev`/`leaseEpoch`；不新增 RPC；不保存阅读文本；
不写入系统剪贴板。

---

## 9. 评审修订记录

| 轮次 | 修订 | 落点 |
|---|---|---|
| R1（2026-12-16） | 关闭文案补直接粘贴入口（必须项 #1） | §2.3、§2.4、D8、验收 3 |
| R1 | 裁定 E 改为正式修订而非「等效」（必须项 #2） | §5、D5 |
| R1 | 补宿主剪贴板读取计数观测点与 S11 证据链（必须项 #3） | §2.1.1、§4.1、验收 4/5/7/12 |
| R1 | 配置异常分级 + 文件级解析失败 fail-closed（单点作用域，待确认）（必须项 #4） | §2.1、§2.2、D7、验收 9 |
| 实施发现（2026-12-16） | **产品自动导入回归修复**：S11 要求夹具补齐产品加载链（rpc→reader→**import**→app）后暴露——`app.js` 的 `clipboard.changed` 处理自 Stage 2.3 step 4（`5db1bc9`）起把**无 `requestId` 的自动广播**也送进 `imp.onDelivery`，被 `not-issued` 拒绝 → 产品页（必加载 import.js）自动导入失效；两道测自动交付的门禁夹具恰好都不加载 import.js，从未覆盖。修复：`requestId` 数字 → 导入状态机（关联/顺序/记账不变）；无 → 自动路径页面侧内容比较（裁定 D）。r2 导入协议、clip/autoplay 行为不变 | `app/web/js/app.js` clipboard.changed 分流 |
