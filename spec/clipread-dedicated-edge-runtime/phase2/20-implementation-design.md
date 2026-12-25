# Phase 2 实施设计：ClipRead 独立 Edge 运行时

**Created**: 2026-12-24
**依据基线**:
- [spec.md](file:///C:/py--projects/ClipRead/spec/clipread-dedicated-edge-runtime/spec.md)（Phase 1 Frozen v1.1）
- [00-requirements.md](file:///C:/py--projects/ClipRead/spec/clipread-dedicated-edge-runtime/phase2/00-requirements.md)（Phase 2 Frozen v1.1）
- [10-test-cases.md](file:///C:/py--projects/ClipRead/spec/clipread-dedicated-edge-runtime/phase2/10-test-cases.md)（Phase 2 Frozen v1.1）
- 冻结复核保留的两项实施设计注意事项（A/B 分类与路径校验协调；恢复失败终点日志语义区分）

**状态**: 实施设计文档（待审查/实施授权；**本阶段未修改代码、未构建、未运行测试**）

---

## 1. 现状差距与模块改造总览

| 模块 | 现状证据 | 改造目标 |
| --- | --- | --- |
| `app/host/main.cpp` | 无单实例互斥、无 IPC 交接、无异常恢复逻辑；`launchVerified` 仅做 3 次盲重试 | 引入用户作用域原子互斥 `Local\ClipRead_SingleInstance_*`、命名管道交接（2000ms 超时）、单调时钟有界恢复（≤10,000ms）与独立成功/失败事件日志 |
| `app/host/edge.cpp` | 存在 `EdgeProfile2/3` 回退（`:323-335`）；含 `--disable-background-mode`、缺 `--profile-directory=Default` 与 `--disable-extensions`（`:339-346`）；Job Object 在 `CreateProcessW` 之后创建且失败降级（`:395-408`） | 移除 `EdgeProfile2/3` 回退；对齐参数三分类并在进程创建前做 F8 整体校验；改用 `CREATE_SUSPENDED` + Job Object 先绑定后恢复（失败即 fail-closed）；补齐独立 UDD 清理模块（CLEAN-1） |
| `app/host/window.cpp` | 3 行占位文件 | 实现查找/置前现有 Edge 应用窗口、`focusRequested` / `foregroundAcquired` 分离取证与 best-effort `FlashWindowEx` |
| `app/host/rpc.cpp` / `server.cpp` | 8 个白名单 RPC；无激活广播与清理 RPC | 新增内部激活广播（`app.activated` 非模态轻提示）与受保护的清理 RPC（`cleanup.inspect` / `cleanup.execute`）；**在外部竞争保护未验证有效前默认禁用清理执行** |
| `app/web/js/app.js` | 仅 `getVoices()` 预热 + `onvoiceschanged`（`:2090`），无稳定窗与总超时 | 落地 6 态语音就绪状态机（`≥500ms` 稳定窗、`≤8s` 总超时、切换语言重判、可观测事件）及非模态轻提示、设置弹窗清理区块 |

---

## 2. 启动参数契约与 F8 校验（`app/host/edge.cpp`）

### 2.1 移除 UDD 回退
- 删除 `kProfileNames` 数组（`EdgeProfile2`、`EdgeProfile3`）；专用 UDD 固定为 `%LOCALAPPDATA%\ClipRead\EdgeProfile`。
- 历史 `EdgeProfile2`/`EdgeProfile3` 仅在启动或打开清理面板时只读探测是否存在并提示，绝不作为启动回退目标。

### 2.2 参数组装与 F8 最终命令行校验
- **A 类（必需）**：`--user-data-dir="<专用 UDD>"`、`--profile-directory=Default`、`--disable-extensions`。
- **B 类（入口）**：`--app="http://127.0.0.1:<port>/#token=<token>"`、`--no-first-run`、`--no-default-browser-check`。
- **C 类（窗口白名单）**：`--window-size=W,H`、`--window-position=X,Y`。
- **移除**：`--disable-background-mode`。
- **F8 校验点**：在 `cmd` 完整拼接完成后、`CreateProcessW` 调用之前，对最终命令行做一次词法拆分校验：
  1. A 类三项必须全部存在且 `--user-data-dir` 规范化后严格等于 `%LOCALAPPDATA%\ClipRead\EdgeProfile`（非日常 `User Data`）；
  2. 禁止出现 E 类黑名单（`--remote-debugging*`、`--disable-web-security`、`--autoplay-policy`、禁用 Web Speech/Audio/WS 的 `--disable-features`）；
  3. 其余参数必须全部属于 A/B/C 白名单。
  - 任一违例 → 记录 `PARAM_CONTRACT`（含违例项与 `#token` 遮蔽后的命令行）并立即返回非零退出码（不创建 Edge 进程）。

---

## 3. Windows Job Object 生命周期绑定（`app/host/edge.cpp`）

### 3.1 创建、加入时机与句柄所有权
1. **创建时机**：每次准备启动专用 Edge 前，先调用 `CreateJobObjectW(nullptr, nullptr)` 并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`。
2. **无竞态加入**：以 `CREATE_SUSPENDED` 标志调用 `CreateProcessW` 创建 Edge 主进程；在主线程恢复运行**之前**，立即调用 `AssignProcessToJobObject(g_job, pi.hProcess)`。
3. **失败处理（fail-closed）**：若 `CreateJobObjectW`、`SetInformationJobObject` 或 `AssignProcessToJobObject` 任一步失败，立即 `TerminateProcess(pi.hProcess, 1)`，关闭线程/进程/Job 句柄，记录 `LAUNCH_FATAL reason=job-bind-failed gle=...` 并返回失败，**不允许无 Job 绑定降级运行**。
4. **恢复运行与所有权**：绑定成功后调用 `ResumeThread(pi.hThread)` 并关闭 `pi.hThread`。`g_job` 句柄由 Host owner 进程独占持有直至退出（正常清理或 Host 被 `taskkill /F` 强杀时，OS 自动回收整个 Edge 进程树）。

### 3.2 与 `TC-SGL-17` 异常兜底路径的界限
- **正常路径**：受 Job 管理的 Edge 在 Host 退出/强杀时由 OS 自动回收，不产生孤儿进程，也不需要触发孤儿恢复流程。
- **异常兜底路径（SI-6 / `TC-SGL-17`）**：仅用于处理**未受 Job 管理、历史版本遗留、或极端情况下脱离管理**的残留 Edge（`TC-SGL-17` 通过独立启动无 Job 关联的 Edge 构造）。

---

## 4. 单实例原子所有权、IPC 交接与异常恢复（`app/host/main.cpp`、`window.cpp`）

### 4.1 原子所有权与竞态接管
- 在 `serverStart()` 与 `edgeLaunch()` **之前**，调用：
  `CreateMutexW(nullptr, FALSE, L"Local\\ClipRead_SingleInstance_Mutex")`（`Local\` 作用域天然按 Windows 用户会话隔离）。
- 判定逻辑：
  - `GetLastError() == 0`：正常取得所有权，写入 `ownership_acquired mode=fresh reason=unknown_or_no_prior_owner`。
  - `WaitForSingleObject(hMutex, 0)` 返回 `WAIT_OBJECT_0` 或 `GetLastError() == ERROR_ALREADY_EXISTS`：先尝试以 `0ms` / 短时等待区分「正在运行」与「前任刚退出」；若未立刻取得，则作为**非 owner**进入交接流程。
  - 取得返回 `WAIT_ABANDONED`：写入 `ownership_acquired mode=abandoned`，进入 SI-6 异常恢复流程（不得直接视为环境干净）。

### 4.2 非 owner IPC 交接（2000ms 产品验收阈值）
- **通道**：owner 在取得所有权并启动主循环后，创建当前用户 DACL 保护的命名管道 `\\.\pipe\ClipRead_Activate_<SessionId>`（不依赖 HTTP 端口发现，启动初始化阶段即可响应「启动中二次启动」）。
- **计时起点**：非 owner 将激活请求写入管道完成时刻（使用 `QueryPerformanceCounter` / `GetTickCount64` 单调时钟），等待响应上限 **2000ms**，**单次不重试**。
- **owner 响应**：收到激活请求后：
  1. 通过 `window.cpp` 定位本实例 Edge 主窗口，若最小化则 `ShowWindow(hwnd, SW_RESTORE)`；
  2. 记录 `focusRequested = true`，调用 `SetForegroundWindow(hwnd)`，随后以 `GetForegroundWindow()` 实际核验进程/窗口归属并记录 `foregroundAcquired`（**两者分开入日志**）；
  3. 通过 WebSocket 推送 `app.activated` 事件，页面显示非模态轻提示 `ClipRead 已在运行，已切换到现有窗口。`；
  4. 回复 `ACK` 给非 owner。
- **失败/挂起处理（§5.2 选项 A）**：若 2000ms 超时或管道连接失败，非 owner 尝试对已知 owner 窗口执行 `FlashWindowEx`（best-effort），写入 `handoff_timeout` 与 owner PID，**非零退出（退出码 3）**，**绝不启动第二套 Host/Edge、绝不强杀存活 owner**。

### 4.3 异常恢复与日志终点语义（落实复核注意事项 #2）
- **单调时钟总预算**：以 `ownership_acquired` 时刻为 `t0`，总恢复预算 **`T = 10,000ms`**（`QueryPerformanceCounter`）。
- **流程**：
  1. **残留进程探测**：枚举当前运行进程，解析命令行 `--user-data-dir` 精确值；仅当存在指向 `%LOCALAPPDATA%\ClipRead\EdgeProfile` 的存活 Edge 主进程时，核验四元组 `(PID, CreateTime, ExePath, Cmdline)`。
     - 若无存活目标进程 → 跳过优雅/强制步骤。
     - 若存在但四元组/归属链无法核验 → **立即 fail-closed**。
  2. **优雅退出 + 强制兜底**：向已确认主进程发送 `WM_CLOSE` 并等待最多 **2000ms**；超时未退出则仅对已确认主进程调用 `TerminateProcess`，随后复枚举确认子进程与 UDD 空闲（收敛尝试 `≤ 3` 次含首次）。
  3. **端口重绑与 UDD 复检**：调用 `serverStart()` 实际绑定 loopback 端口，确认 UDD 无占用冲突。
- **明确区分成功与失败日志事件（注意事项 #2）**：
  - 全流程成功且总耗时 `elapsedMs ≤ 10,000ms` → 写入 **`recovery_check_passed elapsedMs=...`**，允许进入 `edgeLaunch()`。
  - 总耗时超过 `10,000ms`、端口绑定失败、或存在无法收敛/归属不明的残留进程 → 立即写入 **`recovery_check_failed reason=... elapsedMs=...`**（**绝不记为 `recovery_check_passed`**），总预算覆盖到该失败结论写入为止，随后 fail-closed 非零退出。

---

## 5. 专用数据清理与外部竞争保护论证（`CLEAN-1`）

### 5.1 外部 UDD 竞争保护可行性分析（实施前置条件）
Job Object 仅管理 ClipRead 自身启动的 Edge，**不能阻止用户或外部程序直接运行 `msedge.exe --user-data-dir=...EdgeProfile`**。按 §6.3.1 与 §10.2，清理能力采用**「双重锁控 + 原子前检查 + 失败即中止」**方案，并在开放 UI 入口前须通过 `TC-UNI-12` 验证：

1. **内部竞争封锁（100% 确定）**：清理开始前，Host 持有全局清理锁并设置启动闸门（或仅在独立清理阶段持有单实例互斥），内部新启动请求直接被拒绝并记录日志。
2. **外部竞争保护设计**：
   - **前置占用检查**：枚举确认无 `msedge.exe` 命令行指向 `EdgeProfile`；同时以 `CreateFileW(..., dwShareMode = 0)` 打开 `EdgeProfile\lockfile`（若失败说明已有 Edge 占用 → 按 `CL-2` 拒绝删除）。
   - **清理期持续锁定与逐步检测**：清理期间持续持有 `EdgeProfile\lockfile` 的 `dwShareMode = 0` 独占句柄，阻塞外部 Edge 的 Chromium `ProcessSingleton` 初始化；日志按顺序输出 `保护建立` → `删除开始`。
   - **B 类删除前核验（安全中止备选路径）**：同步串行删除每个文件前，以 `dwShareMode = 0` 打开文件句柄并再次检查无外部 UDD 进程；若任一 B 类文件打开失败或检测到外部 UDD Edge 进程进入，**立即停止后续删除并释放保护**，报告 `中止（可能影响完整性）`。
3. **实施准入约束**：在编码完成后，必须在 Windows 环境实际执行 `TC-UNI-12`（在 `保护建立` 与 `删除开始` 之间注入外部 `msedge.exe`）。**若实测发现外部 Edge 仍能绕过 `lockfile` 写入 `EdgeProfile` 且未能触发可靠中止，则按 §6.3.1 规定禁用清理入口，不交付不安全功能。**

### 5.2 A/B 分类与 §6.4.1 路径校验协调（落实复核注意事项 #1）
为消除「CL-9a 默认 B 类」与「§6.4.1(1) 白名单」的潜在冲突，设计采用**双层职责分离**：

1. **根与首层边界校验（§6.4.1）**：
   - 清理目标根必须规范化后严格匹配 `%LOCALAPPDATA%\ClipRead\EdgeProfile\`（或独立确认的历史目录 `%LOCALAPPDATA%\ClipRead\EdgeProfile2\` / `EdgeProfile3\`），比较时带尾部反斜杠 `\`（防 `ClipReadXXX` 前缀逃逸）；
   - 从 `%LOCALAPPDATA%\ClipRead\` 起**逐级检查** `GetFileAttributesW` 不含 `FILE_ATTRIBUTE_REPARSE_POINT`（拒绝任意一级 junction/symlink/mount）；
   - 以受保护句柄打开目录/文件后调用 `GetFinalPathNameByHandleW`，确认真实路径仍严格位于目标根之下。
2. **A/B 分类规则（CL-9a）**：
   - **A 类白名单绑定「精确相对路径前缀 + 对象类型」**（非仅 basename）：
     - `Default\Cache\`（及其内部缓存文件）
     - `Default\Code Cache\`（及其内部缓存文件）
     - `Default\GPUCache\`（及其内部缓存文件）
     - `Default\ShaderCache\` / `GrShaderCache\` / `GraphiteDawnCache\`（及其内部缓存文件）
   - **B 类默认规则**：除上述精确相对路径下的 A 类缓存外，专用 UDD 内**所有已知及未来 Chromium 新增的目录与文件一律按 B 类处理**，只要通过第 1 步句柄与最终路径安全校验即允许参与同步串行删除，**不会因「新增目录名不在静态白名单」而被误拒**。
3. **删除执行**：按「先子文件、后空目录、先 A 类后 B 类或逐项有序」同步串行执行；A 类单项失败跳过并记录，B 类任一失败或安全校验异常立即停止并执行 `CL-10` 核查。

---

## 6. 离线语音就绪状态机（`app/web/js/app.js`）

替换现有 `speechSynthesis.getVoices()` 预热逻辑，新增独立状态模块 `VoiceReadiness`：

| 状态 / 规则 | 实现设计 |
| --- | --- |
| **状态枚举** | `VOICE_INIT` → `VOICE_ENUM` → `VOICE_PARTIAL` → `VOICE_READY` / `VOICE_TIMEOUT` / `VOICE_EMPTY_OFFLINE` |
| **防漏事件顺序** | 先绑定 `speechSynthesis.addEventListener("voiceschanged", onVoicesChanged)`，再调用 `speechSynthesis.getVoices()` 取初始快照 |
| **有界轮询 + 稳定窗** | 每 `250ms` 轮询一次快照；当目标语言（`zh` / `en`）存在 `localService === true` 语音且**连续两次快照（间隔 ≥500ms）该目标集合一致**时，迁移至 `VOICE_READY` 并触发 `voice_ready` |
| **总超时（8000ms）** | 超过 `8000ms` 仍未稳定：若断网且零本地语音 → `VOICE_EMPTY_OFFLINE`；否则 → `VOICE_TIMEOUT`，触发 `voice_timeout`，UI 显示明确失败提示，**绝不静默切在线语音** |
| **语言切换重判** | 用户切换目标语言时，状态重置为 `VOICE_ENUM` 并重新执行 `500ms` 稳定窗与 `8000ms` 总超时判定 |
| **选择优先级** | `localService === true` 且语言匹配 > 语言匹配在线语音（仅在线且非离线保障路径） |

---

## 7. 策略零修改双层证据保障（FR-005）

- **静态代码审查**：Host (`app/host/*.cpp`) 与构建脚本中**严禁调用** `RegCreateKey*` / `RegSetValue*` / `RegDelete*` 写入任何 `Policies\Microsoft\Edge` 键，亦不读取日常 Edge `User Data` 路径。
- **动态验收**：测试前后导出 `HKLM\SOFTWARE\Policies\Microsoft\Edge` 与 `HKCU\SOFTWARE\Policies\Microsoft\Edge` 比对差异为 0。

---

## 8. 建议实施批次（待后续授权）

| 批次 | 内容 | 对应测试验证范围 |
| --- | --- | --- |
| **Batch 1** | 移除 `EdgeProfile2/3` 回退 + 参数三分类 & F8 校验 + `CREATE_SUSPENDED` Job Object 绑定 | `TC-ISO-*`、`TC-NG-*`、`TC-FAIL-*` |
| **Batch 2** | 单实例互斥 + 命名管道激活交接 + `window.cpp` 置前/闪烁 + SI-6 有界恢复（≤10,000ms） | `TC-SGL-01…17` |
| **Batch 3** | `app.js` 语音就绪状态机（`500ms` 稳定窗 / `8000ms` 超时 / 切换重判） | `TC-VOI-01…15` |
| **Batch 4** | `CLEAN-1` 清理能力 + 路径七项安全校验 + `TC-UNI-12` 外部竞争实测门禁（验证通过方可开放入口） | `TC-UNI-01…16` |
