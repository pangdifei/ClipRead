# ClipRead

> 剪贴板朗读工具 — 复制即读，隐私优先 / Clipboard reader — copy to read, privacy first

---

## 中文

### 这是什么

ClipRead 是一个 Windows 桌面小工具：你复制一段文字，它立刻用系统语音朗读出来。阅读文本只存在于页面内存中——**不落盘、不上传、绝不写回剪贴板**。

### 功能

- **剪贴板输入**：复制文本自动载入并可朗读；空文本、图片、非文本内容一律不动作；连续相同文本去重不重复朗读；主窗口「文本自动处理」区可关闭**自动导入剪裁版**（默认开）——关闭后复制不再改动文本，改由导入按钮、`Ctrl+Shift+V`、直接粘贴或拖放进入
- **文本自动处理**（Stage 2+，主窗口三开关 + 基础净化说明行）：**过滤 Markdown 符号**与**过滤 URL** 两个独立开关（默认关、独立持久化、合并式写入，仅影响之后的输入，不改写编辑框或朗读中的当前文本）；基础字符净化（BOM、零宽字符、控制字符）始终开启，以不可交互说明行呈现而非假开关；四个入口（自动广播、手动导入、粘贴、拖放）统一走同一净化管线；URL 过滤边界裁定见 `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`
- **输入规模状态栏 + 设置**（2026-12）：编辑框下方**单行**显示字符计数 `1,286 / 20,000 字符` 与预计朗读时间 `约 N 分钟`（中文约 275 字/分、英文约 165 词/分，混合文本两者相加；免责声明降为悬浮提示），朗读中右侧切换为 `第 12 / 48 句` 与细进度条；标题栏「设置」弹窗可调整**单次输入上限（1,000–50,000，默认 20,000，持久化）**——滑杆 + 数值双控件、快捷值档位，并实时联动显示「达到字符上限时的预计朗读时间」（按当前语言与语速换算）。粘贴 / 自动导入 / 快捷键导入任一路径超限时整体拒绝，状态栏显示 `23,000 / 20,000 字符`、`超出 3,000 字符` 与保留原文说明——**绝不截断、原有文本保持不变**
- **逐句朗读**：中英文标点断句，支持暂停 / 继续 / 停止，语速 0.5x–2.0x
- **语音选择**：语言单选（中文 / English）→ 按 `zh-*` / `en-*` 前缀两级筛选动态语音列表，保留全部地区变体
- **及时语音（自动朗读，默认关）**：用户主动开启后，新剪贴板文本自动朗读；冷启动未激活时点一下页面即可启用（详细规则见 `docs/STAGE-2-AUTO-READ-DESIGN.md`）
- **中英双语界面**：标题旁 `EN / 中文` 按钮一键切换，选择持久化
- **单文件桌面版**：一个 `.exe` 即可运行，静态资源编译期内嵌，无需附带 `app/web` 目录
- **语音与输入偏好记忆**：音色、语速、界面语言、及时语音开关、单次输入上限（1,000–50,000）经本地 config 文件持久化；**配置文件绝不保存阅读文本**

### 安全模型

- 仅监听 `127.0.0.1` 随机端口，随机 64 位十六进制会话令牌（经 URL fragment 传入后立即清除）
- 严格校验 WebSocket `Origin`；HTTP 响应带 CSP（nonce）、`Referrer-Policy`、`nosniff`、`no-store`
- RPC 白名单仅 `ping` / `app.info` / `sync` / `config.get` / `config.set`——无剪贴板读写 RPC、无 shell/文件执行类方法、无测试后门
- 不加载任何远程脚本、不暴露调试端口、无 `--autoplay-policy` 等特权启动参数
- 页面不使用 `localStorage`；无数据库、无剪贴板历史、无录音导出、无云端
- 剪贴板只读铁律：产品代码（`app/`）内零 Win32 剪贴板写入调用（冻结验收 #9，测试助手位于 `tests/`）

### 运行要求

- Windows 10/11 x64，Microsoft Edge（朗读使用 Edge 内置语音）
- 单文件版：双击 `ClipRead.exe`（或 `bin\clipread_host.exe`）即可；`app/build/Release/` 下的构建产物未纳入版本库

### 构建（开发者）

```powershell
cmake -S app -B app/build -G "Visual Studio 17 2022" -A x64
cmake --build app/build --config Release
```

- 构建时 CMake 自动运行 `scripts/embed-web.ps1`，把 `app/web/**` 重新生成为内嵌资源 `app/host/web_embed.hpp`（可用 `node scripts/verify-embed.js` 校验字节级一致）
- 静态 CRT（`/MT`）：交付 exe 不依赖目标机器的 VC 运行库

### 运行与测试

```powershell
# 单文件模式（内嵌资源）
app\build\Release\clipread_host.exe

# 开发模式（磁盘 webRoot，改动即时生效）
app\build\Release\clipread_host.exe app\web $env:TEMP\clipread-run

# 单元测试
node app\tests\test-reader.js              # 调度器单元测试（8/8）

# 四道门禁（全部可无人值守；测试页自动开始，驱动程序注入真实按键；
# 每次运行自动清理 ClipRead 测试 profile 的 Edge 进程）
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\part4-test.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\r2\run.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1
```

### 项目结构

```
app/web/          页面（index.html、app.js、reader.js、rpc.js、import.js、app.css）
app/host/         C++ 宿主（HTTP/WS 服务、剪贴板监听、Edge 启动、Lease、config RPC）
app/tests/        测试装置（unit、clip、part4、r2、autoplay…）
docs/             阶段计划、需求与设计文档、可行性报告
scripts/          构建辅助（内嵌资源生成/校验）
tests/            跨进程测试助手（如 clip-locker.ps1，位于 app/ 之外）
stage0/ stage01/  冻结的历史基线
```

### 项目状态

- **Stage 0 / 0.1 / 1** 已冻结：`v0.1-stage1-freeze`（安全基线 + 阅读与语音层 + 两套测试）
- **Stage 2 需求 1**（语音两级筛选）已交付；**2.1** 可行性实验（sticky activation，H1）已完成；**2.2** 设计文档就绪；**2.3** 自动朗读（Lease + 导入协议）已交付
- **2026-12 输入规模**（字符计数 / 时长预估 / 20,000 字符超限拒绝）已交付：四道门禁全绿（clip 18/18、part4 22/22、r2 25/25、autoplay 14/14）
- **2026-12 自动导入开关**（主窗口「文本自动处理」区可关自动导入；关闭后宿主零剪贴板读取，导入按钮 / `Ctrl+Shift+V` / 直接粘贴 / 拖放仍可用）已交付
- **2026-12 文本自动处理（Stage A）**：主窗口「自动导入剪裁版 / 过滤 Markdown 符号 / 过滤 URL」三开关（后两者默认关、独立持久化）+ 基础净化说明行；`config.get` 迟到响应不覆盖用户已切换字段（逐字段操作标记）；`stripUrls` 边界修复见 `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`；**已正式验收通过（基线 `cbaee72`）**，五道门禁全绿（unit：normalize 65/65 + reader 8/8 + import-fail 6/6、part4 48/48、clip 18/18、r2 25/25、autoplay 14/14）
- **读完当前段再接收（autoLock）**：设计 R1.2 已通过并冻结为实现依据（基线 `bf743c9`；R1.1 历史版本 `125219f`）；**Reader 第一批实现已正式验收通过（产品代码基线 `c796cb5`，测试补充 `539b356`，reader 测试 30/30 PASS，测试补充未改产品代码）**；**第二批 A 正式验收通过。产品基线为 `0550128`，包含 `4037369` 的 A→B 交接修正。acquire 失败、被拒及连接失败均按任务类型终止 token；auto 恢复意图由 `pendingRead` 独立承载，等待期间无 active token、无 AutoLock。应用层测试 25/25，Reader 30/30，导入失败 6/6，文本净化 65/65。集成门禁未运行。第二批 B、C 尚未授权**（仍不含广播丢弃门、timelyVoice 开关转换、`pendingStart` token 化、`lease.changed` 改造与手动导入/自动广播交接）；`reader-error` 路径的应用层独立测试待补，不计入已验证；`autoLock: false` 为配置默认值（已随 `187ece2` 入库，非 WIP 占位）；设计稿见 `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`
- 详细阶段计划见 `docs/STAGE-2-PLAN.md`

---

## English

### What is this

ClipRead is a small Windows desktop tool: copy some text and it is read aloud immediately with system voices. The text lives only in page memory — **never written to disk, never uploaded, never written back to the clipboard**.

### Features

- **Clipboard input**: copied text loads automatically and can be read aloud; empty/image/non-text content is ignored; consecutive duplicates are de-duplicated; **auto-import can be switched off in the main window's Text auto-processing panel** — copies then leave the text untouched, and the Import button, Ctrl+Shift+V, a direct paste or a drop bring text in instead
- **Text auto-processing** (Stage 2+, three main-window switches + a basic-cleanup note): **Filter Markdown symbols** and **Filter URLs** are independent, off-by-default, separately persisted switches that apply only to subsequent inputs and never rewrite the current textarea or reading text; basic character cleanup (BOM, zero-width characters, control characters) is always on and shown as a non-interactive note, not a fake switch; all four entries (auto broadcast, manual import, paste, drop) share one normalization pipeline; URL boundary rules in `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`
- **Input-scale status bar + settings** (2026-12): a **single line** under the textarea shows the character count `1,286 / 20,000 chars` and estimated reading time `about N min` (275 CJK chars/min, 165 English words/min, summed for mixed text; the disclaimer is a hover tooltip), switching to `12 / 48` plus a thin progress bar while reading; the header **Settings** dialog adjusts the **single-input limit (1,000–50,000, default 20,000, persisted)** — slider + number controls, preset chips, and a live "estimated reading time at the limit" scaled by the current language and speed. Paste, auto-import and shortcut import all reject oversized input as a whole, showing `23,000 / 20,000 chars`, `3,000 over` and a keep-your-text notice — **never truncated, existing text preserved**
- **Sentence-by-sentence reading**: punctuation-aware splitting for Chinese and English, pause / resume / stop, speed 0.5x–2.0x
- **Voice picker**: language radio (Chinese / English) → two-level filter over `zh-*` / `en-*` prefixes, all regional variants kept
- **Timely Voice (auto-read, OFF by default)**: opt-in only — once enabled, new clipboard text is read automatically; on a cold start, one click on the page activates it (rules in `docs/STAGE-2-AUTO-READ-DESIGN.md`)
- **Bilingual UI**: an `EN / 中文` button next to the title switches the interface language; the choice is persisted
- **Single-file desktop build**: one `.exe` runs standalone — static assets are embedded at compile time, no `app/web` folder needed
- **Voice & input preference memory**: voice, speed, UI language, the Timely Voice switch and the single-input limit (1,000–50,000) persist via a local config file; **the config never stores reading text**

### Security model

- Listens on `127.0.0.1` only, random port, random 64-hex session token (passed via URL fragment and immediately cleared)
- Strict WebSocket `Origin` check; HTTP responses carry CSP (nonce), `Referrer-Policy`, `nosniff`, `no-store`
- RPC whitelist: `ping` / `app.info` / `sync` / `config.get` / `config.set` only — no clipboard read/write RPC, no shell/file-execution methods, no test backdoors
- No remote scripts, no debug port, no privileged launch flags such as `--autoplay-policy`
- No `localStorage`, no database, no clipboard history, no recording export, no cloud
- Clipboard is read-only by iron law: zero Win32 clipboard-write identifiers inside `app/` (frozen acceptance #9; test helpers live in `tests/`)

### Requirements

- Windows 10/11 x64 with Microsoft Edge (speech uses Edge's built-in voices)
- Single-file build: double-click `ClipRead.exe` (or `bin\clipread_host.exe`); build output under `app/build/Release/` is not committed

### Building (for developers)

```powershell
cmake -S app -B app/build -G "Visual Studio 17 2022" -A x64
cmake --build app/build --config Release
```

- CMake runs `scripts/embed-web.ps1` automatically to regenerate `app/host/web_embed.hpp` from `app/web/**` (verify byte-exactness with `node scripts/verify-embed.js`)
- Static CRT (`/MT`): the delivered exe does not depend on the VC runtime being installed

### Running & tests

```powershell
# single-file mode (embedded assets)
app\build\Release\clipread_host.exe

# dev mode (on-disk webRoot, changes take effect immediately)
app\build\Release\clipread_host.exe app\web $env:TEMP\clipread-run

# unit tests
node app\tests\test-reader.js              # scheduler unit tests (8/8)

# four gates (all unattended: test pages auto-start and the driver injects a
# real key press; every run cleans up Edge processes on the test profile)
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\part4-test.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\r2\run.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1
```

### Layout

```
app/web/          page (index.html, app.js, reader.js, rpc.js, import.js, app.css)
app/host/         C++ host (HTTP/WS server, clipboard watcher, Edge launcher, Lease, config RPC)
app/tests/        test rigs (unit, clip, part4, r2, autoplay…)
docs/             stage plans, requirement & design docs, feasibility reports
scripts/          build helpers (embed generation/verification)
tests/            cross-process test helpers (e.g. clip-locker.ps1, outside app/)
stage0/ stage01/  frozen historical baselines
```

### Status

- **Stage 0 / 0.1 / 1** frozen: `v0.1-stage1-freeze` (security baseline + reading/voice layer + two test suites)
- **Stage 2 requirement 1** (voice two-level filter) shipped; **2.1** feasibility experiment (sticky activation, H1) done; **2.2** design ready; **2.3** auto-read (Lease + import protocol) shipped
- **2026-12 input scale** (char count / reading-time estimate / 20,000-char over-limit rejection) shipped: all four gates green (clip 18/18, part4 22/22, r2 25/25, autoplay 14/14)
- **2026-12 auto-import switch** (can be turned off in the main window's Text auto-processing panel; while off the host performs **zero clipboard reads** — the Import button, Ctrl+Shift+V, a direct paste and a drop still work) shipped
- **2026-12 text auto-processing (Stage A)**: three main-window switches (auto-import, Filter Markdown symbols, Filter URLs — the two filters default off and persist independently) plus a non-interactive basic-cleanup note; a late `config.get` response cannot overwrite fields the user already toggled (per-field touched marks); `stripUrls` boundary fixes in `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`; **formally accepted (baseline `cbaee72`)**, all five gates green (unit: normalize 65/65 + reader 8/8 + import-fail 6/6, part4 48/48, clip 18/18, r2 25/25, autoplay 14/14)
- **Finish current passage first (autoLock)**: design R1.2 approved and frozen as the implementation basis (baseline `bf743c9`; R1.1 history `125219f`); **Reader batch-1 implementation formally accepted (product baseline `c796cb5`, test supplement `539b356`, reader tests 30/30 PASS, supplement touched no product code)**; **batch 2A formally accepted. Product baseline `0550128`, including the A→B handoff fix from `4037369`. Acquire failure, denial and connection failure all terminate the token by task type; the auto recovery intent is carried solely by `pendingRead` — no active token and no AutoLock while waiting. App-layer tests 25/25, Reader 30/30, import-fail 6/6, normalizer 65/65. Integration gates not run. Batch 2B/2C not yet authorized** (still excludes the auto-broadcast discard gate, timelyVoice switch transitions, `pendingStart` tokenization, `lease.changed` rework, and manual-import ↔ auto-broadcast handoff); the `reader-error` path has no independent app-layer test yet and is not counted as verified; `autoLock: false` is the config default (committed with `187ece2`, no longer a WIP placeholder); design in `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`
- See `docs/STAGE-2-PLAN.md` for the full stage plan
