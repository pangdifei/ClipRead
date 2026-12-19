# Stage 2.x UI-2（设置事务化 + 语言控件）实施计划

> 配套设计：`STAGE-2-UI-SETTINGS-TRANSACTION-DESIGN.md`（下称「设计」，规则编号 R-C*/R-I*/L*/R-F* 均指向该文）
> 批次形态：**UI-2A docs → UI-2B test → UI-2C feat**，每段独立提交、提交后等待人工复审；
> **part4 完整证据归档为独立验收阶段**，纳入本批，但须在 UI-2 专项测试通过后**另行确认执行条件**再运行。
> 当前授权：**仅 UI-2A**。UI-2B / UI-2C / part4 执行均未授权。
> **v2 修订**（按复审意见）：U4 拆分真实时序/人工乱序两类、U5/U6 对齐新记账模型、
> 新增 U12/U13、明确 UI-2C 与 UI-2D 的 part4 执行边界。
> **v3 修订**（按复审意见）：新增 U14（互斥联动提交失败回滚），对齐 R-C4/R-C5 归属回滚模型。

---

## 0. 文件边界

### 产品代码（UI-2C 修改）

| 文件 | 改动 |
|---|---|
| `app/web/js/app.js` | 提交状态机（§4）、事务互斥（§5）、语言控件 markup（§6）、失败反馈（§7） |
| `app/host/web_embed.hpp` | 由 `scripts/embed-web.ps1` 重嵌（**非手改**），`scripts/verify-embed.js` 校验 |

### 测试（UI-2B 新增、UI-2C 同步）

| 文件 | 改动 |
|---|---|
| `app/tests/test-app-task.js` | 新增单测（U 系列，见 §3）；既有 P1-1 ~ P1-4 断言保持 |
| `app/tests/reader/index.html` | 新增 part4 断言（S19 系列，见 §4） |
| `app/tests/reader/js/app.js` | **与 `app/web/js/app.js` 字节级同步**（当前哈希一致，改后必须仍一致） |

### 明确不修改

- Host / C++（`rpc.cpp`、`config.cpp`、`server.cpp`）——`config.set` 已支持所需字段与全字段回传；
- `app/web/index.html` 以外的宿主资源；`scripts/*`（只执行，不改）；
- S11 夹具时序（`index.html:627-637` 的固定 1.2s 等待）——独立批次；
- `timelyVoice`、`voiceLang` / `selVoice` / `inpRate` 即时保存链路；
- `.deveco/`、`C-batch-*.diff`、`docs-review.diff`（保留，不清理）；
- 不运行未授权门禁，不自动 push。

---

## 1. Phase 划分与复审门

| 阶段 | 内容 | 交付 | 复审点 | 授权状态 |
|---|---|---|---|---|
| **UI-2A** docs | 设计文档 + 本实施计划 | 2 个 md | 只读复审通过 | **已授权** |
| **UI-2B** test | 新增单测 + part4 断言（先于产品代码，按预期暴露缺陷） | 2 个测试文件改动 | 提交后等待复审；断言须在旧代码上**红**（暴露缺陷）或明确标注为纯新增能力断言 | 未授权 |
| **UI-2C** feat | `app.js` 状态机/互斥/语言控件/反馈 + 夹具同步 + 重嵌 + verify-embed | 产品 + 同步 + 嵌入 | 提交后等待复审；**第一层验收**（见下）全绿 | 未授权 |
| **UI-2D** 验收 | part4 完整运行 + 68+ 项证据归档 | 归档清单 | **须另行确认执行条件** | 未授权 |

**UI-2C 可执行的验证（第一层，不依赖 UI-2D）**：

1. 确定性单测全量（`test-app-task.js` 等，含 U1~U14、P1-1 ~ P1-4）；
2. part4 **定向子集**：与本批直接相关的断言项（S19 系列 + S13 组重点项）——
   **具体清单在 UI-2C 授权时逐项列出**，未列出的夹具项不在 UI-2C 执行范围；
3. `scripts/verify-embed.js` 与两份 `app.js` 哈希校验。

**UI-2D 独占**：part4 **完整**运行（68+ 项全量）与证据归档——独立授权，UI-2C 的
第一层验收**不以**完整 part4 通过为前提（复审修订：两层验收解耦）。

**阶段约束**：不得越阶段实施；每阶段提交后提供完整变更范围、测试结果与 Git 状态。

---

## 2. UI-2A（本阶段）完成标准

1. `docs/STAGE-2-UI-SETTINGS-TRANSACTION-DESIGN.md`：决策 D1~D8、状态机 R-C1~C9（含 R-C7b、
   R-C4/R-C5 归属回滚 + `affectedFields`/I4）、互斥 R-I1~I5、语言 L1~L4、反馈 R-F1~F5、
   Host 顺序性核对结论与 R-C6 互斥持久化核实、§4.4 T-A/T-B 时序场景、风险 K1~K7
   （含 K3b/K3c/K3d）、两层验收。
2. 本实施计划：文件边界、Phase 划分、测试设计（U1~U14）、归档流程、停止条件。
3. 单独 `docs:` 提交；**不含任何代码/测试改动**。
4. 提交后报告：变更范围、测试结果（文档阶段 = 无测试执行）、`git status`。

---

## 3. UI-2B 测试设计（单测 `test-app-task.js`）

| ID | 断言 | 对应规则 | 旧代码预期 |
|---|---|---|---|
| U1 | `change` 后 state/UI **同步**变更（不等 flush），`config.set` 恰 1 条单字段 | R-C1/R-C2 | 通过（保持项） |
| U2 | Host ok → 采纳归正值；响应 config 与乐观值不同时以 Host 为准 | R-C3 | 红（当前不采纳归正值） |
| U3 | Host 失败 → `state` 回滚到 `confirmed`，反馈行显示 R-F1 文案（**不描述回滚结果**的文案） | R-C4 / R-F1 | **红（当前静默吞错、不回滚）** |
| U4a | **真实时序**：快速连续提交同一字段（多在途）→ 响应按序结算 → 最终 `state`/`confirmed`/`config.get` 三方一致 | R-C2/R-C3（T-A） | **红（当前无记账）** |
| U4b | **人工乱序（纵深防御，非真实 Host 场景，§4.4 T-B）**：人为延迟/反转响应完成顺序 → 过期失败不回滚新乐观值、过期成功不覆盖新乐观值 | R-C3-2 / R-C5 | **红（当前无序号记账）** |
| U5 | 过期成功响应（`latestSeq[g] > r`）不更新 `confirmed`、不覆盖 `state` | R-C3-2 | **红** |
| U6 | 失败且 `confirmed` 未知 → 触发 `config.get` 校准；**校准也失败且 confirmed 未知 → 保留当前显示值 + R-F5 状态未知文案，不伪称已还原** | R-C4 / R-C7b | **红（当前静默吞错）** |
| U7 | 打开设置事务 → 5 个 `data-textopt` 控件 `disabled`；关闭后恢复 | R-I1 / R-I5 | **红（当前可点）** |
| U8 | Cancel 不回滚事务打开前已完成的主窗口开关提交 | R-I4 | 红/新增 |
| U9 | 语言控件：改 draft 不改 `state.uiLang`、不重建骨架；Save 后采纳并 `applyUiLang`；Cancel 丢弃 | L2/L3/L4 | **红（当前无控件）** |
| U10 | 标题旁按钮在事务期间不可用；按钮切换的语言不被 Cancel 覆盖 | L1 / L4 | 部分既有（`2135`），补齐断言 |
| U11 | P1-1（`data-textopt` 计数 = 5）、P1-4（patch 字段数 = 2）保持通过 | D1/D3 | 通过（保持项） |
| U12 | **`config.get` 迟到响应**：`textOptionTouched` 阻止覆盖 `state` 但**仍按 gseq 门控更新 `confirmed`**；`latestSeq[g] > getSeq` 的字段不更新 `confirmed` | R-C9-1/2/3 | **红（当前无 confirmed 记账）** |
| U13 | **互斥持久化采纳**：单字段 `{autoAppend:true}` 提交成功后，采纳响应完整 config 中 Host 归正的 `autoLock=false`（页面不复制互斥规则）；Save 返回的完整 config 按 `latestSeq ≤ s` 刷新 `confirmed` | R-C6 / R-C9-5 | 部分红（当前不采纳归正值） |
| U14 | **互斥联动提交失败回滚**（至少三例）：① `autoLock=true` 时开 autoAppend → 提交失败 → `autoAppend` 回滚 `false`、`autoLock` **一并回滚 `true`**（各自 `confirmed`），反馈行显示 R-F1；② 联动字段随后被后续操作更新（`latestSeq[autoLock] > r`）→ 旧请求失败**不回滚该字段**、不覆盖新乐观值；③ 两字段 `confirmed` 均未知且校准失败 → 按 R-C7b 逐字段保留显示值 + R-F5 文案，不盲目恢复初始值 | R-C4 / R-C5 / I4 / R-C7b | **红（当前无联动回滚，联动字段乐观值残留）** |

> U3/U4a/U4b/U5/U6/U7/U9/U12/U14 在 UI-2C 之前的旧代码上应为**红**——这正是「断言先行」的
> 验收口径；若某条在旧代码上已绿，须在提交说明中解释原因（例如纯新增控件断言）。
> U4b 属 §4.4 T-B 纵深防御测试，提交说明中**不得**表述为真实 Host 可发生的时序。

---

## 4. UI-2B 测试设计（part4 `reader/index.html`，S19 系列）

| ID | 断言 | 要点 |
|---|---|---|
| S19-1 | 主窗口开关失败路径 | 注入 `config.set` 失败 → state 回滚 + 反馈行出现失败文案（双语按 `uiLang`） |
| S19-2 | 事务互斥 | 打开设置弹窗 → 5 开关 `disabled`；关闭后恢复可点 |
| S19-3 | 语言事务 | 打开弹窗改语言 → 骨架不重建、`state.uiLang` 不变 → Save → 整页切换 + `config.get` 落盘；再开弹窗 Cancel → 语言不回退 |
| S19-4 | 双入口共存 | 标题旁按钮切换立即生效落盘；事务打开期间按钮不可用 |
| S19-5 | 并发提交记账 | 连续快速点击同一开关 → 每次恰 1 条单字段 `config.set`，最终 `state`/`config.get`/checkbox 三者一致 |

**既有回归（必须全绿）**：S11（5 项）、S13 全组（9 项，重点 S13b 单字段契约、**S13l 200ms**、
S13m 合并保护）、S15、S17/S18。

---

## 5. UI-2C 实施步骤（顺序执行）

1. **`app.js` 提交状态机**：`globalSeq` / `latestSeq[f]` / `pending[f]` / `confirmed[f]` 记账
   + `saveTextOption` 改为受跟踪提交（R-C1~C9）；`textOptionTouched` 与 `config.get` 条件采纳
   保留，`confirmed` 记账按 R-C9 与之解耦。
2. **事务互斥**：`setSettingsControlsDisabled` 扩展或并列主窗口开关禁用函数（R-I1/I5）。
3. **语言控件**：settings overlay markup 增加 `data-setting="uiLang"`（中/英，双语标签入
   `STRINGS`）；draft 链路复用既有代码，不新增分支逻辑（L2/L3）。
4. **失败反馈**：新增 `STRINGS` key **两条**（R-F1 保存失败、R-F5 状态未知，各 zh/en），
   接入反馈行（R-F1~F5）；弹窗 Save 失败仍走 `settingsErr`（R-F4）。
5. **夹具同步**：`tests/reader/index.html` 落入 S19 系列断言（与 UI-2B 同一份，不重复设计）。
6. **字节同步**：把 `app/web/js/app.js` 覆盖到 `app/tests/reader/js/app.js`，校验
   `Get-FileHash` 两者一致。
7. **重嵌**：`scripts/embed-web.ps1` → `scripts/verify-embed.js` 必须通过。
8. **第一层验证**（边界见 §1，**不运行完整 part4**）：确定性单测全量（U1~U14、P1-1~P1-4）
   + part4 定向子集（**清单在 UI-2C 授权时逐项列出**，未列出项不执行）；
   完整 part4 运行与 68+ 归档属 UI-2D，另行授权。
9. **提交**：`feat:` 单笔（或按 A 批次惯例拆 feat/test，若拆分须在提交说明中写明边界）。

**回滚方式**：UI-2C 单笔提交可整体 revert；UI-2B 断言提交独立可 revert，互不残留。

---

## 6. UI-2D：part4 完整证据归档（独立验收阶段）

**触发条件**：UI-2C 已提交且第一层专项验收通过，并**另行确认执行条件**（本计划不预授权）。

执行要求：

1. 运行 part4 全量，核实 68+ 项**实际**覆盖与通过情况，**不预设全部通过**；
2. 保存原始输出（console.log、`gesture-events.jsonl`、`host.log`、`part4-report.json`）、
   退出码、测试清单（逐项 PASS/FAIL）；
3. 对归档文件计算 **SHA256**，生成归档清单（路径 + SHA256 + 运行时间 + HEAD SHA）；
4. 记录 HEAD SHA（应为 UI-2C 提交）与 `git status`；
5. **不清理** `.deveco/` 与三个 diff 文件；**不顺带处理** S11 独立问题；
6. 如需重跑 clip / r2 / autoplay 回归，单独列项授权，不混入本阶段。

**明确的既有缺口（记录，不在本阶段伪造）**：现存 `.deveco/c-evidence` 下三份 part4 运行
（gates / gates-rerun / gates-final）均为 **56 项的 C 批次基线**，当前 68 项夹具从未归档；
gates-rerun 另为旧宿主二进制 + 旧夹具，仅作历史参考。

---

## 7. 停止条件（出现任一即停并上报）

1. 需要修改 Host / C++ 才能完成任一规则（须另行授权）；
2. 既有回归（S11/S13/S15/S17、P1-1~P1-4）在 UI-2C 后出现**非预期**失败且 30 分钟内无法定位；
3. S13l 的 200ms 窗口在真实 part4 环境下不稳定复现（K1 升级为设计问题，回到 UI-2A 修订）；
4. `verify-embed` 不通过或两份 `app.js` 无法保持字节一致；
5. 任何被要求的改动超出 §0 文件边界。

---

## 8. 未授权事项清单（重申）

UI-2B、UI-2C、UI-2D（part4 运行与归档）**均未授权**；不修改 Host；不运行未授权门禁；
不 push；不处理 S11 夹具修复、`timelyVoice`、语音三件套、`.deveco/` 与三个 diff 的清理。

---

## 9. 修订记录

| 日期 | 修订 |
|---|---|
| 2026-12-20 | UI-2A 初稿：四阶段划分（A docs / B test / C feat / D 归档）、U1~U11 单测设计、S19 系列 part4 设计、实施 9 步、停止条件、未授权清单 |
| 2026-12-20 | **UI-2A 修订稿 v2（按复审意见）**：① U4 拆为 U4a（真实时序 T-A）/ U4b（人工乱序 T-B 纵深防御）；② U5/U6 对齐全局序号模型并补 R-C7b 校准失败断言；③ 新增 U12（`config.get`/`confirmed`/`textOptionTouched` 协同）、U13（互斥持久化采纳）；④ §1 明确 UI-2C 第一层验证清单与 UI-2D 独占完整 part4，两层验收解耦；⑤ §5 步骤 4/8 对齐（两条 STRINGS 文案、不运行完整 part4） |
| 2026-12-20 | **UI-2A 修订稿 v3（按复审意见）**：新增 **U14 互斥联动提交失败回滚**（三例：联动字段一并回滚 / 被接管字段不回滚 / confirmed 未知走 R-C7b，旧代码上红）；U1~U14 引用与红测清单同步；§2 完成标准对齐 |
