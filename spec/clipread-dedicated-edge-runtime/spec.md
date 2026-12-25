# Feature Specification: ClipRead 独立 Edge 运行时（Dedicated Edge Runtime）

**Created**: 2026-12-24
**Status**: Phase 1 Frozen（v1.1，2026-12-24 二轮裁定后冻结；冻结规格 ≠ 实施授权）
**Input**: User description: "ClipRead 使用完全独立的 Edge 用户配置目录（Dedicated Edge Profile），绝不加载用户日常 Edge 的个人数据；断网下用本地语音朗读；单实例；不改用户日常 Edge 策略与配置。"

## 变更记录

- **v0 Draft (2026-12-24)**：初稿。
- **v1.0 Frozen (2026-12-24)**：依评审结论修订后冻结。修订项：US1 检查页面拆为独立页面清单；FR-005 增加负向验收；US2 拆为三个独立验收点并规定语音就绪机制（含超时与失败处理）；US3 增加 Host 侧可观察验收；新增 FR-015（启动失败处理）、FR-016（Profile 并发保护）、FR-017（数据清理边界）；冻结两项决策（二次启动呈现、卸载清理）。
- **v1.1 Frozen (2026-12-24)**：依四项裁定修订。Q-1 历史 `EdgeProfile2/3` 不自动删除、显式确认清理；Q-2 先提供应用内「专用数据清理能力」，真正卸载集成列为后续工作；Q-3 启动参数分三类并补齐 `--profile-directory=Default`、`--disable-extensions`，`--disable-background-mode` 暂不纳入；Q-4 轻提示改用主窗口非模态通道，且置前请求与实际前台焦点分开验收。另新增单实例**原子所有权**约束（FR-009）与「禁止静默回退默认 Profile / 禁止自动创建备选 UDD」（FR-002、FR-016）。
- **Phase 2 正式需求规格**：见 `phase2/00-requirements.md`（追踪矩阵、启动契约、语音就绪状态机、单实例原子所有权、清理能力、测试用例）与 `phase2/10-test-cases.md`。

## Overview

ClipRead 通过 Microsoft Edge 的 Web Speech 做朗读、并用本地 HTTP/WebSocket 与 Host 通信。本特性规定 ClipRead 使用**完全独立的 Edge User Data 目录**启动一个专用浏览器运行时，从根源上隔离用户日常 Edge 的账户、同步、扩展、收藏、历史、密码与 Cookie；同时保证**断网下仍可用系统本地语音完成中/英朗读**，并以**单实例**运行，避免重复的 Host 状态。

本 Spec 只定义**产品行为与验收标准**。Host 侧实现细节（C++ 模块划分、线程模型、内部 RPC 设计）不在此描述，但 Host 侧**可观察行为**（进程数、端口、令牌、窗口聚焦）必须纳入验收。

## 评审冻结的两项决策

- **D-1 二次启动默认呈现：聚焦已有窗口 + 非阻塞轻提示。**
  仅聚焦会让用户不知道第二次启动已生效；仅提示不能把用户带回原窗口。轻提示文案：`ClipRead 已在运行，已切换到现有窗口。` 提示不得阻塞原窗口的阅读操作，也不得抢占正在朗读时的焦点来源（仅置前窗口，不注入按键）。
- **D-2 专用数据清理：默认保留，每次显式询问。**
  选项固定两个：`保留专用 Edge 数据（默认）`、`删除 ClipRead 专用 Edge 数据`。清理范围仅限 ClipRead 专用 UDD；默认保留不影响日常 Edge 隔离。该能力由应用内入口提供，**不等同于卸载**；安装器卸载集成列为后续工作。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 隔离启动，绝不触碰日常 Edge 数据 (Priority: P1)

ClipRead 启动时使用专用 Profile 打开自己的页面；用户日常 Edge（可能有很多窗口与扩展）不受影响，ClipRead 也读不到其账户、同步、书签、历史、密码、Cookie。

**Why this priority**: 隔离是本次的核心诉求，从根源避免误读用户个人浏览器环境。

**Independent Test**: 启动 ClipRead 后，在 ClipRead 的 Edge 中**分别**打开下列 5 个页面并逐项核对；再对照日常 Edge 的书签/历史/密码确实未被继承。

| 检查页面 | 验收内容 |
| --- | --- |
| `edge://version` | Profile Path 实际指向 ClipRead 专用目录下的 `Default`，且与本实例启动所用 UDD 完全一致 |
| `edge://settings/profiles` | 未登录账户，无同步 |
| `edge://extensions` | 无启用扩展、无「加载的解包扩展」 |
| `edge://management` | 未受组织管理 |
| `edge://policy` | 不存在影响本方案的外部策略条目 |

> 说明：这是 5 个**分别打开**的检查页面，不存在 `edge://version/profiles/extensions/management` 这类组合地址。

**Acceptance Scenarios**:

1. **Given** 用户日常 Edge 正在运行，**When** 启动 ClipRead，**Then** ClipRead 用专用 Profile 独立启动，日常 Edge 窗口与数据不受影响。
2. **Given** ClipRead 已启动，**When** 分别打开上表 5 个页面，**Then** 每项均满足「验收内容」列。
3. **Given** ClipRead 已启动，**When** 查看 `edge://version`，**Then** Profile Path 位于 `%LOCALAPPDATA%\ClipRead\` 之下，与本实例实际启动的 UDD 完全一致，且**不是**用户日常 Edge 的 `User Data`。
4. **Given** 用户日常 Edge 有书签/历史/密码/Cookie，**When** 查看 ClipRead 的 Edge，**Then** 均未继承。
5. **Given** 用户日常 Edge 有自定义设置与 HKLM 策略，**When** 完成一次完整启动—使用—退出周期，**Then** 日常 Edge 配置改动数为 0、`HKLM\SOFTWARE\Policies\Microsoft\Edge` 改动数为 0（负向验收，见 FR-005）。

---

### User Story 2 - 断网仍能用本地语音朗读 (Priority: P1)

断网后，ClipRead 仍能把内容用系统本地语音朗读出来（中文、英文各可用），不因离线而无声。

**Why this priority**: 朗读是核心功能；若隔离方案把本地语音隔离掉或选错音色，会在断网时直接失效。

**Independent Test**: 在专用 Profile 下，先验证语音枚举与时序，再断网，中英文各完成一次真实朗读并取证。

本 Story 拆为**三个独立验收点**，任一点失败即 US2 失败：

1. **枚举正确性**：独立 Profile 下能枚举到中文与英文 `localService === true` 的语音（至少各 1 个）。
2. **时序正确性**：冷启动时等待语音清单**稳定**后再选择，不得「首次非空即取」。
3. **真实离线能力**：断网后，中文、英文分别实际完成一次朗读，≥1 句完整出声；事件序列含 `start` 与 `end`，无 `error`。

语音就绪机制（FR-007）不是「只等 `voiceschanged`」：事件可能早于监听器注册，也可能根本不触发。就绪判定由**初始枚举 + `voiceschanged` + 有界轮询 + 稳定性判定 + 总超时**共同构成；**超时不等于成功**。

**Acceptance Scenarios**:

1. **Given** 断网且 ClipRead 专用 Profile 运行中，**When** 枚举语音，**Then** 中文、英文各存在至少 1 个 `localService === true` 的语音。
2. **Given** 冷启动（首次打开该 Profile），**When** 选择音色，**Then** 只有在清单稳定且目标语言本地语音存在后才做出选择；在此之前处于「就绪中」状态而非「无本地语音」。
3. **Given** 语音就绪超时，**When** 用户尝试朗读，**Then** 呈现可感知的失败提示，不静默改用在线语音、不假报成功。
4. **Given** 断网，**When** 用中文本地语音朗读一句，**Then** 实际播放完成（`start`→`end`，无 `error`）。
5. **Given** 断网，**When** 用英文本地语音朗读一句，**Then** 实际播放完成（`start`→`end`，无 `error`）。
6. **Given** 在线与本地语音同时存在，**When** 自动选择，**Then** 优先选择 `localService === true` 的目标语言语音（离线可用性优先）。

---

### User Story 3 - 单实例：第二次启动不产生第二套状态 (Priority: P1)

同一 Windows 用户同时只运行一个 ClipRead；再次启动时聚焦已有窗口并轻提示，不会出现两个 Host、两个浏览器进程或阅读状态互相打架。

**Why this priority**: 架构已定单实例，必须把行为与验收写死，避免分脑与端口冲突。

**Independent Test**: 在已有 ClipRead 运行时再次启动 ClipRead，逐项核对下列**可观察**结果。

**Host 侧可观察验收项**（实现细节不纳入 Spec，行为必须纳入）：

1. 第二次启动不会创建第二个 Host 进程（全程仅 1 个 ClipRead Host）。
2. 不会重复绑定服务端口（不出现新监听端口；原端口不被重建）。
3. 不会产生第二套有效令牌/会话（原令牌继续有效，未重建、未失效）。
4. 不会创建第二个 Edge 实例（专用浏览器主进程数始终为 1）。
5. 不会产生两份互相独立的阅读状态（第二次启动后原阅读状态未重置、未串用）。
6. 原窗口收到置前请求（必要时恢复最小化）并出现非模态轻提示；实际是否获得前台焦点单独记录（见 FR-010）。

**Acceptance Scenarios**:

1. **Given** 已有一个 ClipRead 实例运行，**When** 再次启动 ClipRead，**Then** 不新起第二个 Host、第二个 Edge、第二个端口、第二套令牌。
2. **Given** 再次启动发生，**When** 检查运行态，**Then** 系统中始终只有 1 个 ClipRead Host 实例、1 个专用浏览器主进程。
3. **Given** 再次启动发生，**When** 观察原窗口，**Then** 原窗口被置前聚焦，并显示轻提示 `ClipRead 已在运行，已切换到现有窗口。`，且不阻塞阅读操作。
4. **Given** 原窗口处于最小化，**When** 再次启动，**Then** 原窗口被恢复并聚焦。
5. **Given** 原窗口失去响应，**When** 再次启动，**Then** 不创建第二个实例，并给出可感知的「已有实例未响应」提示。

---

### Edge Cases

- 断网时在线语音不可用：必须使用本地语音完成朗读，不得静默失败。
- 冷启动时序：本地语音约需短暂时延才就绪，选择音色前必须等待稳定，不得「首次非空即取」。
- 日常 Edge 大量进程运行中：ClipRead 专用运行时仍应独立启动、互不影响。
- 专用 Profile 被占用或损坏：给出可感知提示，不崩溃、不污染日常数据，**不得静默换用另一个 UDD 目录启动第二套运行时**。
- 系统未安装所需本地语音：呈现可感知失败状态并保留数据，不得假成功；不得无限等待。
- Edge 不存在 / Edge 启动失败 / 引导页未取达：明确失败反馈，**严禁静默退回用户日常 Edge Profile**。
- 连续快速启动两次 / 首次启动尚未完成 Edge 初始化时再次启动：仍按单实例处理，不创建第二套运行时。
- 卸载：每次询问，默认保留；删除失败必须反馈剩余路径；发现历史 `EdgeProfile2/3` 时只提示，不自动删除。

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**：系统 MUST 使用专用 User Data 目录（位于 `%LOCALAPPDATA%\ClipRead\` 下，默认 `EdgeProfile`）启动 Edge，MUST NOT 读取、复制或复用用户日常 Edge 的 User Data。
- **FR-002**：系统 MUST 以固定启动契约启动专用运行时，参数分三类（详见 Phase 2 §2.2）：
  1. **隔离必需**：`--user-data-dir=<专用目录>`、`--profile-directory=Default`、`--disable-extensions`。
  2. **应用入口/首启体验**：`--app=<本地 Host 地址>`、`--no-first-run`、`--no-default-browser-check`。
  3. **窗口呈现白名单**：`--window-size=W,H`、`--window-position=X,Y`。
  契约之外 MUST NOT 出现其他参数；`--disable-background-mode` 暂不纳入。禁止调试/特权参数（`--remote-debugging*`、`--disable-web-security`、`--autoplay-policy` 等）。
  系统 MUST NOT 静默回退到用户日常 Edge Profile，MUST NOT 因专用 UDD 冲突而自动改用 `EdgeProfile2`/`EdgeProfile3` 等替代目录。
- **FR-003**：专用 Profile MUST NOT 登录 Microsoft 账户、MUST NOT 启用云同步。
- **FR-004**：系统 MUST 禁止在专用运行时加载浏览器扩展（含用户日常扩展）。
- **FR-005**：系统 MUST NOT 修改用户日常 Edge 的任何设置，MUST NOT 修改 `HKLM\SOFTWARE\Policies\Microsoft\Edge` 全局策略。**负向验收（改动数必须为 0）**：
  1. 不读取日常 Edge User Data（不做探测性读取、不复制其内容）。
  2. 不复制日常 Edge 的 Cookie、密码、收藏夹、历史、扩展、账户数据。
  3. 不修改日常 Edge 配置（偏好文件、启动设置、默认浏览器设置）。
  4. 不修改 `HKLM\SOFTWARE\Policies\Microsoft\Edge`（条目增删改均为 0）。
  验收方式：启动前/退出后各取基线快照（日常 User Data 关键文件哈希与 mtime、策略键全量导出），逐项比对为 0 差异。
- **FR-006**：断网时，系统 MUST 能获取到本地（localService）中/英语音，且各自至少 1 个；**不得**因 Profile 隔离导致本地语音清单为空。
- **FR-007**：语音就绪 MUST 由「初始枚举 + `voiceschanged`（先注册监听、后重取）+ 有界轮询 + 稳定性判定 + 总超时」共同构成：
  1. MUST NOT 在 `getVoices()` 首次非空时立即取快照定稿。
  2. 稳定性判定：目标语言的本地语音存在，且连续两次快照一致（间隔 ≥500ms）。
  3. 总超时 MUST 有界（默认 ≤8s，稳定判定应在 ~3s 内成立）；超时 MUST 呈现可感知的失败状态。
  4. **超时 MUST NOT 被当作成功**，也 MUST NOT 静默切换为在线语音。
- **FR-008**：当在线语音不可用（断网）时，系统 MUST 使用本地语音完成朗读；若确实无可用语音，MUST 呈现可感知的失败状态且不丢失用户数据。
- **FR-009**：同一 Windows 用户下，同一时刻 MUST 只允许一个 ClipRead 运行实例（单实例）。**所有权取得 MUST 原子**：判定「是否已有实例」与「取得所有权」是同一个原子操作，MUST NOT 拆成「先查询、再创建」两步；只有取得所有权的进程才能创建 Host、绑定端口、启动 Edge。未取得所有权的进程 MUST 把启动请求交给所有者（含所有者启动中阶段），交接失败即退出，MUST NOT 自行启动第二套运行时。
- **FR-010**：第二次启动时，系统 MUST 通过主窗口的**非模态**提示通道呈现 `ClipRead 已在运行，已切换到现有窗口。`（不使用阻塞式 MessageBox），并尝试恢复（必要时）与置前已有窗口；MUST NOT 创建第二个浏览器实例或第二套 Host 状态。验收 MUST 分开记录「已发送置前请求」与「实际获得前台焦点」；**调用置前 API 不得直接认定为聚焦成功**。若前台焦点因 Windows 激活规则未取得，MUST 以其他用户可见方式（如任务栏闪烁 + 非模态提示）让用户可回到原窗口。
- **FR-011**：单实例约束下，Host 端口、令牌、窗口与阅读状态 MUST NOT 因二次启动而重复绑定、重建或串用。
- **FR-012**：隔离 MUST 保留 Web Speech、本地语音、音频、本地 HTTP/WebSocket 能力，并保留 Edge 自动更新；MUST NOT 为「精简」随意禁用 Chromium 功能而误伤语音/音频/WebSocket。
- **FR-013**：系统 MUST 提供**专用数据清理能力**（应用内入口，见 FR-017），默认保留数据；MUST NOT 把该能力表述为「卸载」。真正的安装器卸载集成列为后续工作，接入时 MUST 复用同一套保留/删除策略。
- **FR-014**：离线朗读 MUST NOT 依赖登录账户即可完成。
- **FR-015（启动失败处理）**：独立 Profile 无法创建、Edge 不存在、Edge 启动失败、引导页未取达时，系统 MUST 给出明确失败反馈（用户可见提示 + 日志 + 非零退出码）。MUST NOT 静默退回用户日常 Edge Profile，MUST NOT 以「另一个 UDD 目录静默启动」来掩盖失败，MUST NOT 假报成功。
- **FR-016（Profile 并发保护）**：单实例判定与专用 Profile 使用 MUST 保持一致：
  1. 已在运行时再次启动（含首次启动尚未完成 Edge 初始化）MUST 走「已运行」路径，MUST NOT 因 Profile 尚未被占用而放行第二套运行时。
  2. MUST NOT 以「换一个备选 UDD 目录」规避 Profile 占用；Profile 被占用但无实例持有单实例互斥时，MUST 视为异常残留并给出明确提示与重试入口。
  3. 验收 MUST 覆盖：连续快速启动两次、双进程几乎同时启动（所有权竞态）、首次启动过程中再次启动、已有窗口最小化时再次启动、原窗口失去响应时再次启动、交接通道失败。
- **FR-017（专用数据清理能力）**：清理 MUST 只作用于 ClipRead 自己管理的专用目录：
  1. **入口与措辞**：应用内提供「清理 ClipRead 专用 Edge 数据」入口；
  2. **默认保留**：不自动清理，用户未明确选择「删除」即视为保留；
  3. **使用中保护**：执行前 MUST 检查专用 UDD 是否仍被 Edge 使用；使用中 MUST 拒绝删除并提示先关闭阅读窗口，MUST NOT 强制删除；
  4. **展示与确认**：删除前 MUST 列出准确路径、数据量、删除影响，并由用户二次确认；
  5. **路径安全**：目标路径规范化后 MUST 严格位于 `%LOCALAPPDATA%\ClipRead\` 下，拒绝 `..`、拒绝重解析点（junction/symlink）穿越；
  6. **历史目录**：`EdgeProfile2`/`EdgeProfile3` 等历史目录 MUST NOT 被自动迁移或自动删除；发现时只提示存在，另设独立清理操作，需单独确认；其删除失败不得影响当前 `EdgeProfile`；
  7. **结果反馈**：成功 / 部分失败 + 剩余路径，不得静默忽略；
  8. 绝不触及用户日常 Edge 的 User Data。

### Key Entities *(include if feature involves data)*

- **Dedicated Profile**：ClipRead 专用 Edge User Data（含 Default Profile），仅服务 ClipRead，按 Windows 用户隔离。
- **ClipRead Instance**：一个运行中的 ClipRead（单实例约束下至多一个），持有 Host 端口、令牌、窗口与阅读状态。
- **Voice Catalog**：Edge Web Speech 可用音色集合，区分为本地（localService，离线可用）与在线语音。
- **Voice Readiness State**：语音就绪状态（枚举中 / 部分 / 稳定可用 / 超时失败），决定能否开始朗读。
- **Host Endpoint**：本地 HTTP/WebSocket 服务，供专用运行时页面与其通信。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**：隔离验收清单 5 个页面全部通过；Profile Path 与本次启动 UDD 一致且位于 `%LOCALAPPDATA%\ClipRead\` 下。
- **SC-002**：日常 Edge 数据继承项为 0；日常 Edge 配置与 HKLM Edge 策略改动数为 0。
- **SC-003**：断网后中文、英文各至少一次本地语音朗读成功（`start`→`end`，无 `error`）。
- **SC-004**：冷启动语音在 ~3s 内达成稳定可用；超时（≤8s）场景呈现明确失败且不切换到在线语音。
- **SC-005**：第二次启动在 2s 内发出置前请求并显示非模态提示（是否实际获得前台焦点按 SC-010 单独判定）；系统始终仅有 1 个 ClipRead Host、1 个专用浏览器主进程。
- **SC-006**：二次启动后端口无重复绑定、令牌不重建、阅读状态不重置、不出现分脑。
- **SC-007**：Edge 缺失/启动失败/引导页未取达三类故障均给出明确提示与非零退出码，且未回落到日常 Profile。
- **SC-008**：清理能力仅触及专用 UDD；默认为保留；删除前展示路径/数据量并二次确认；使用中拒绝删除；部分失败有可读反馈。
- **SC-009**：所有权原子性：两个进程几乎同时启动时，任一次结果均为「恰好 1 个 owner、1 个 Host、1 个 Edge、1 个端口」；未取得所有权的进程交接失败即以非零码退出，不产生第二套运行时。
- **SC-010**：二次启动的「置前请求」与「实际前台焦点」分别有记录；无论前台焦点是否取得，均不创建第二实例，且用户有可见途径回到原窗口。
- **SC-011**：历史 `EdgeProfile2/3` 不被自动删除或迁移；独立清理需单独确认，且其失败不影响当前 `EdgeProfile`。

## Assumptions

- 目标平台为 Windows；已安装 Microsoft Edge（近期稳定版本）。
- 每个 Windows 用户使用各自的专用 Profile（`%LOCALAPPDATA%` 天然按用户隔离）。
- 本地语音来自系统（OneCore/SAPI，如 zh-CN Huihui/Kangkang/Yaoyao；en-US David/Mark/Zira）；其可用性取决于系统已安装的语音。
- 独立 Profile 不等同「完全不联网」：Edge 自身更新、组件与安全服务仍可能联网；减少后台网络属独立议题，不纳入本隔离验收。
- 验收取证允许记录进程名单、监听端口、`edge://version` 截图/文本、语音事件日志；不记录会话令牌原文。

## Resolved Questions（原 Open Questions，已冻结）

- 第二次启动的默认呈现 → **聚焦 + 轻提示**（D-1）。
- 专用数据清理（原「卸载时清理」）→ **每次询问，默认保留；由应用内入口提供，不等同于卸载**（D-2 / Q-2）。

## Out of Scope

- Host 内部实现（模块划分、线程模型、RPC 细节、日志格式内部字段）。
- 日常 Edge 与专用运行时的后台网络流量治理（仅约束「不修改日常配置/策略」）。
- 语音质量、语速/音色的产品级调优（仅约束可用性与离线可完成朗读）。
- macOS/Linux 平台适配。
- 安装器/升级器形态本身与卸载集成（见 Phase 2 §6.6，属后续工作；本 Spec 只约束清理能力行为）。
