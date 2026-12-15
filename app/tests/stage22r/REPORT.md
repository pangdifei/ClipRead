# Stage 2.2-R — Edge 语音资源共享架构验证 · 实验报告

- **日期**：2026-12-14
- **状态**：已完成（A–G 全部执行 + 2 项补充探针）
- **约束遵守**：未修改 `app/host/**`、`app/web/**` 及 Stage 1 冻结区；实验代码全部位于 `app/tests/stage22r/`；实验页不含任何自动朗读逻辑；全程使用显式 `--user-data-dir`，**未触碰用户日常 Edge**。
- **核心问题**：ClipRead 是否**必须**复用用户正在使用的 Edge 实例，才能使用 Microsoft Online Natural（在线自然）语音？

---

## 0. 结论摘要（TL;DR）

1. **不需要共享。** 全新创建、未登录任何账号的 Edge profile 中，在线语音完整可用（321 个 Online 语音、中文 14 个，实际朗读 `onstart→onend` 成功）。**"在线语音必须共享用户 Edge / 必须登录"的前提被证伪**（probe4）。
2. **同一 Edge 进程内语音是抢占式互斥的**：任何 Tab 的 `speak()` 提交会以 **~1ms** 打断进程内在飞的朗读（实验 C、E），与 Tab 角色无关。→ 若共享用户 Edge，ClipRead 一开口就会**掐掉用户正在听的内容**，反之亦然。
3. **独立 Edge 进程之间完全隔离**：两个进程可同时朗读、互不干扰（实验 F）。
4. **同一实例的两个 ClipRead Tab 互踩且结果不稳定**（实验 E，两轮结果不同）→ **TTS Owner Lease（Host 发放的单持有者令牌）必须实现**，与是否共享无关（同时覆盖 bug#1 孤儿 Edge 中残留旧 Tab 的场景）。
5. **新发现（影响 Stage 2.2 设计）**：Edge 对 `speechSynthesis.speak()` 有**按 Tab 粘性的用户手势门槛**——新 Tab 里一切程序化 `speak()` 直接 `not-allowed`，**每个 Tab 需要先有一次真实点击**才永久放行。自动朗读必须内置"一次性启用语音"的引导。
6. **`pause()` 对在线语音无效**（本地语音正常）：`paused` 恒为 `false`、不产生 `onpause`（probe3）。在线语音的"暂停"只能用 cancel + 断点重读实现。
7. **架构建议：维持独立实例（选项 B）为默认架构**，共享用户 Edge（选项 A）不进入本期；Owner Lease、一次性手势激活为跨架构必做项。详见 §6。

---

## 1. 实验环境与方法

| 项 | 值 |
|---|---|
| 浏览器 | Microsoft Edge `159.0.4402.55`（Chromium 159），`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` |
| 实例 1（P1） | `--user-data-dir=%LOCALAPPDATA%\ClipRead\EdgeProfile`（880 MB，产品既有 profile），CDP `9331` |
| 实例 2（P2） | `%LOCALAPPDATA%\ClipRead\stage22r-p2`（P1 的完整副本，用于 F 对照），CDP `9332` |
| 全新 profile | `%LOCALAPPDATA%\ClipRead\stage22r-fresh`（每次探测前删除重建），CDP `9342`（仅 probe4） |
| 实验页 | `tts-lab.html`，由 `drive.mjs` 内置静态服务器提供 `http://127.0.0.1:8931`（普通 http 环境，与产品一致） |
| 驱动 | `drive.mjs`（Node v22，内置 fetch/WebSocket 直连 CDP；`Page.bringToFront` 切换前台；`Runtime.evaluate` 驱动 `window.lab` API；PowerShell CIM 采集进程证据） |
| 测试语音 | `Microsoft 晓晓 Online (Natural) - Chinese (Mandarin, Simplified)`（本地对照：`Microsoft Kangkang - Chinese (Simplified, PRC)`） |
| 测试文本 | SHORT=11 字 / MED=76 字 / LONG=266 字（约 60s） |
| 手势预热 | 每个 Tab 正式测试前经 CDP `Input.dispatchMouseEvent` 模拟**一次真实点击**（见 §2 发现 F0），随后程序化 speak 验证放行并清空事件 |
| 产品进程 | 实验期间 `clipread_host.exe` 进程数 = 0（纯浏览器层验证，未运行产品） |

**每实验记录项**（对应任务要求）：Edge PID/命令行/profile（`evidence/<X>.json` 的 `processes` 字段 + `roots`）、`getVoices()` 数量与 URI、speak 是否提交、`onstart/onend/onerror` 与错误码、页面 visibility/focus、对照页语音状态。

**结果三分类**（按要求严格区分）：
- **类 1** voices listed but can't start：已列出语音但朗读未进入 `onstart`（含 `onerror` 在 `onstart` 之前）；
- **类 2** speak submitted, no onstart：已提交但既无 `onstart` 也无 `onerror`；
- **类 3** onstart then interrupt/error：已 `onstart`，之后被打断/报错。

---

## 2. 关键发现

### F0 · 手势门槛（实验准备阶段发现，影响所有架构）
| 步骤 | 结果 |
|---|---|
| 新 Tab 程序化 `speak()`（本地或在线语音，与语言匹配） | **`onerror:not-allowed`**（类 1 变体），`navigator.userActivation.hasBeenActive=false` |
| 同 Tab 一次真实点击（CDP 合成的 trusted click）后，程序化 `speak()` | **`onstart` 正常**，此后该 Tab 内所有程序化 speak 持续放行（`hasBeenActive` 粘性，跨多轮、跨分钟） |
| 同源**另一个**新 Tab（前一 Tab 已激活） | 仍然 `not-allowed`，**激活不跨 Tab** |

→ **每个 Tab 需要至多一次真实用户手势**；与语音在线/本地无关、与同源其他 Tab 无关。产品含义见 §7。

### F1 · 在线语音不依赖共享实例/账号（probe4）
全新 `stage22r-fresh` profile（未登录）：**总语音 324 = 本地 3 + 在线 321（中文在线 14）**；手势后用中文在线语音朗读 → `speak-submit | onstart | onend`。
→ **共享用户 Edge 的"语音可用性"动机不成立**；同时证明 bug#1 计划中的"profile 忙 → 换全新 fallback 目录"方案在语音能力上是安全的。

### F2 · 同进程语音抢占式互斥（实验 C，两轮一致）
普通 Tab 正在朗读（`onstart` 后、LONG 未读完）→ ClipRead Tab `speak()`：
- 普通 Tab 朗读在 ClipRead `speak-submit` 后 **~1ms** 收到 `onerror:interrupted`，400ms 后采样 `speaking=false`；
- ClipRead Tab `onstart → onend` 正常完成（0-completed）。
反向/同向由实验 E 佐证：**打断只看提交顺序，与 Tab 角色无关**（E 中 E2 的提交甚至在自身 `synthesis-failed` 的情况下仍把在飞的 E1 打断）。

### F3 · 同实例双 ClipRead Tab 不稳定（实验 E，两轮对比）
| 轮次 | E1（先开口，MED） | E2（E1 朗读中开口） | E2（E1 结束后单独开口） |
|---|---|---|---|
| run1 | `onstart → onerror:interrupted`（类 3） | `0-completed`（E1 被它打断） | `0-completed` |
| run2 | `onstart → onerror:interrupted`（类 3） | `onerror:synthesis-failed`（类 1） | `onerror:synthesis-failed`（类 1） |

→ 同实例双 Tab **互相打断 + 概率性双输**，结果不确定。**必须由 Host 发放 TTS Owner Lease，同一时刻仅持有者可 speak。**

### F4 · 独立进程完全隔离（实验 F，对照）
实例 2（P2）普通 Tab 朗读 LONG（60s，324 语音可用）期间，实例 1（P1）ClipRead Tab：warm-up 与正式朗读均 `0-completed`；采样时实例 2 `speaking=true`。**两进程并发朗读互不干扰。**
进程证据：`roots = [{pid:9252, profile:P1}, {pid:25152, profile:P2}]`。

### F5 · `pause()` 对在线语音无效（probe3）
| 语音 | pause+1s | pause+3s | 事件 |
|---|---|---|---|
| 本地 Kangkang | `paused=true` | `paused=true` | `onpause` 正常，resume 恢复 |
| 在线 晓晓 | `paused=false` | `paused=false` | **无 `onpause`**，`speechSynthesis.paused` 恒 false |

补充：run1 中 B 场景对在线 LONG 调 `pause()` 后 ~6s 收到延迟 `onerror:interrupted`（run2 中同一步 LONG 存活）→ **在线语音 pause 的行为是"无效果或延迟杀死"，不可依赖**。本地语音 pause/resume 完全正常。

### F6 · 其他确认项
- **后台 Tab 可朗读**：B 中 ClipRead Tab `vis=hidden, focus=false` 状态下 speak → `0-completed`；C 中 `vis=hidden, focus=true` 同样成功。**不需要常驻前台。**
- **`speechSynthesis.speaking` 跨 Tab 可见**：ClipRead Tab 尚未开口时其 `state().speaking=true`（普通 Tab 在说）→ 引擎状态按进程共享；但**无法区分"谁在说"**，故页面状态不能充当 Owner 判定，Owner Lease 必须走 Host/WS。
- **cancel 后资源释放正常**：G 中普通 Tab `cancel()` 后 ClipRead 重试 `0-completed`。
- **偶发在线服务错误**：run2 E 中连续两次 `synthesis-failed`（run1 同步骤成功）→ 在线语音存在瞬时失败，产品侧需要重试逻辑。

---

## 3. A–G 实验记录

> 完整证据见 `evidence/<字母>.json`（含每步事件、PID/命令行/profile、focus/visibility、对照页状态），汇总见 `evidence/summary.json`，时间线见 `evidence/run.log`。
> A–E（及 G）所有场景的 Edge 根进程均为 **同一实例：pid 9252**，命令行：
> `"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --user-data-dir=C:\Users\pdf\AppData\Local\ClipRead\EdgeProfile --remote-debugging-port=9331 ...`
> （"同一实例"由此确认；F 另有 pid 25152 / `stage22r-p2`。）

### A · Edge 全新启动 + ClipRead Tab（基准）
- 进程：pid 9252（P1）；语音 324（含中文在线，URI 全量记录于 `A.json → results.voices.all`）。
- 页面：`vis=visible, focus=true, uaBeen=true`。
- 结果：`speak-submit → onstart → onend`，**0-completed（成功）**。
- 分类：成功（预热前的程序化 speak 为类 1：`not-allowed`，见 F0）。

### B · 普通网站朗读 → pause → 打开 ClipRead Tab
- 进程：pid 9252（P1），两个 Tab 同实例。
- 普通页 LONG：`onstart` 后调 `pause()` → **`speaking=true, paused=false`（pause 无效，F5）**；LONG 随后被 ClipRead 的开口按 F2 机制打断（run2 中普通页状态于 ClipRead 开口后 400ms 内转 `speaking=false`）。
- ClipRead Tab：`vis=hidden, focus=false`（后台）→ **0-completed**。
- 分类：ClipRead 成功；对照页属类 3（被抢占，非自身故障）。

### C · 普通网站正在朗读（不暂停）→ 切到 ClipRead 开口【核心实验】
- 进程：pid 9252（P1）。
- 时序（run2，`C.json → results.clipSpeak`）：普通页 id=4 `onstart`（确认真在朗读）→ ClipRead `speak-submit`（t）→ 普通页 `onerror:interrupted`（**t+1ms**）→ ClipRead `onstart`（t+~1s）→ `onend`。
- 400ms 后普通页 `speaking=false`；ClipRead **0-completed**。
- 分类：**对照页类 3（被 ClipRead 抢占打断）**；ClipRead 成功。→ 共享实例时这正是"掐掉用户正在听的内容"。

### D · 普通页 pause → 切回普通 Tab → 再切 ClipRead
- 进程：pid 9252（P1）。切换后 ClipRead 开口 → **0-completed**（普通页此刻已静默，无冲突）。
- 分类：成功。

### E · 同一 Edge 实例两个 ClipRead Tab【Owner Lease 依据】
- 进程：pid 9252（P1），E1/E2 均经 CDP9331 打开，**同一实例**（`E.json → processes` 根命令行证明）。
- 两轮结果见 F3 表格：**E1 两轮均被 E2 的提交打断（类 3）；E2 run1 成功、run2 两次 `synthesis-failed`（类 1）**。
- 页面状态：E2 `vis=hidden, focus=true, uaBeen=true`（手势已满足，失败非激活问题）。
- 分类：**不稳定，同时覆盖类 1 与类 3** → 结论：同实例必须 Owner Lease 互斥。

### F · 两个独立 Edge 进程（对照）
- 进程：**pid 9252（P1）+ pid 25152（P2）**，两条独立根命令行（各自 `--user-data-dir`，`F.json → results.edgeRoots`）。
- P2 普通页：语音 324（副本 profile），LONG 朗读中（7s 采样仍 `speaking=true`）。
- P1 ClipRead Tab：warm-up 与正式 speak 均 **`0-completed`**，与 P2 朗读**并发无干扰**。
- 分类：双方均成功（并发）→ **独立进程 = 隔离**。

### G · 关闭普通网站朗读 → ClipRead 重试
- 进程：pid 9252（P1）。普通页 `cancel()` → `speaking=false` → ClipRead `speak-submit → onstart → onend`，**0-completed**。
- 分类：成功（资源正常释放，重试无残留阻塞）。

### 三分类汇总表
| 实验 | ClipRead Tab | 对照页/竞争方 | 类 1（列了不能开） | 类 2（提交无 onstart） | 类 3（onstart 后被打断） |
|---|---|---|---|---|---|
| A | 0-completed | — | 预热前程序化 `not-allowed` | **无** | 无 |
| B | 0-completed（后台） | LONG 被打断 | 无 | **无** | 普通页 LONG |
| C | 0-completed | 普通页 1ms 内被掐 | 无 | **无** | 普通页 id=4 |
| D | 0-completed | 已静默 | 无 | **无** | 无 |
| E | E2：run1 成功 / run2 类 1 | E1 被打断 | E2 `synthesis-failed`×2（run2） | **无（两轮均未出现）** | E1（两轮） |
| F | 0-completed（与他进程并发） | 并发成功 | 无 | **无** | 无 |
| G | 0-completed | cancel 后静默 | 无 | **无** | 无 |

**类 2（提交后既无 onstart 也无 onerror）在全部实验中从未出现**——所有提交最终都落到 onstart 或 onerror，不存在"悬死"状态。

---

## 4. 证据文件清单
```
app/tests/stage22r/
├── tts-lab.html      实验页（window.lab API：speak/pause/resume/cancel/voices/state/events）
├── drive.mjs         A–G 编排驱动（CDP + 进程证据 + 三分类判定）
├── probe2.mjs        手势激活粘性探针（F0）
├── probe3.mjs        pause/resume 本地 vs 在线探针（F5）
├── probe4.mjs        全新 profile 语音能力探针（F1）
├── debug.mjs         临时诊断（/json/new 不导航 → 改 Page.navigate）
├── evidence/
│   ├── A.json … G.json   每实验完整证据（事件、PID/命令行/profile、focus/vis、对照状态）
│   ├── summary.json      A–G key 汇总
│   └── run.log           时间线
└── REPORT.md         本报告
```
复现：`node drive.mjs`（全量，约 11 分钟，本机出声）或 `node drive.mjs A,C,E`（子集）。

---

## 5. 架构再决策（对应第 5 节选项 A/B/C）

**选项 A — 复用用户正在使用的 Edge（普通 Tab、无 `--app`、无独立 user-data-dir）**
**选项 B — 独立 Edge 实例（现状架构，独立 profile + host 托管生命周期）**
**选项 C — 混合（默认独立，用户可选共享）**

| 维度 | A 共享 | B 独立（现状） |
|---|---|---|
| 在线语音可用性 | ✅ 可用 | ✅ **同样可用**（F1：全新未登录 profile 321 个在线语音、朗读成功；P1 亦验证） |
| 与用户日常听读的关系 | ❌ **互相抢占**：ClipRead 开口 1ms 掐掉用户 Tab 朗读（C），反向同理（F2/E） | ✅ 完全隔离，可并发（F） |
| 同实例多 ClipRead Tab | ❌ 必然暴露于 E 的不稳定 → 必须 Owner Lease | ⚠️ 正常只有 1 个 Tab，但**孤儿 Tab（bug#1 残留）同样可触发 E** → Owner Lease 仍建议 |
| 生命周期/清理 | ❌ 不能杀用户浏览器；用户关窗=产品挂；需处理"Edge 未运行/多 profile/handoff"三态 | ✅ Job Object 托管，退出即清；bug#1 修复后启动路径可控 |
| 手势门槛 | ⚠️ 每 Tab 一次点击（两架构相同，F0） | ⚠️ 同左 |
| 页面状态可见性 | `speaking` 可感知"进程内有人在说"但**分不清是谁**（F6），仍需 Host Lease | 同左（不依赖） |

**决策建议：采用选项 B（维持独立实例）为默认架构；选项 A 不进入本期，选项 C 暂不实现。**

理由（按证据权重）：
1. **共享的核心动机被证伪**：独立实例的在线语音能力与共享完全等价（F1 + A/F 实测），不存在"必须共享"的技术依赖。
2. **共享引入不可调和的音频冲突**：同进程语音抢占式互斥（F2），共享等于让 ClipRead 与用户网页互掐——这是用户可感知的体验劣化，且 Web API 层面**无法规避**（没有"混音/排队"控制，`speaking` 状态也分不清说话者，F6）。
3. **隔离与生命周期优势都在 B 侧**（F4 + Job Object 托管）；A 还额外引入用户 profile 的不确定性（企业策略、扩展、多 profile、Tab discard 丢状态）。
4. **A 的唯一实际优势**（handoff 变特性、少一个窗口）不足以抵消第 2 点。

**无论选哪个架构都必须做（跨架构项）**：
- **TTS Owner Lease**：Host 经 WS 向唯一 Tab 发放/续约朗读令牌，同实例仅持有者可 `speak()`；覆盖 E 场景与 bug#1 孤儿 Tab 场景。**不做假的全局"语音空闲检测"**（Web API 无法跨 Tab 归因，F6）。
- **一次性手势激活**（见 §7）。

---

## 6. 对暂停中的 Stage 2.2（自动朗读）/ Stage 2.3 的输入

1. **手势门槛是一等约束**：新 ClipRead Tab 中，用户首次点击前一切程序化 `speak()` 必然 `not-allowed`（F0）。自动朗读（复制即读）设计必须包含：
   - 首次使用时一次性引导（"点击启用语音"）；点击后该 Tab 永久放行（粘性）。
   - 页面自检：`navigator.userActivation.hasBeenActive === false` 时拒绝自动读并提示，而非静默失败。
   - Tab 被重载/被 Edge discard 后激活丢失 → 需重新引导（可结合 keep-alive 或可见性策略，另行设计）。
2. **在线语音没有 pause**：`pause()` 无效（F5）。自动朗读的"暂停/停止"只能：停止=`cancel()`；暂停=**记录 `onboundary` 断点 + cancel，恢复时从断点重读**。本地语音可直接 pause/resume。
3. **后台可读**（F6）：ClipRead Tab 无需常驻前台；但仍建议保持页面活跃以防 discard。
4. **在线语音偶发 `synthesis-failed`**（E run2）：自动朗读需要 1–2 次退避重试。
5. **Owner Lease 与自动朗读的关系**：自动朗读前必须先取得 Lease；Lease 被抢占（或检测到他人朗读）时按 `interrupted` 处理并让位。

---

## 7. 遗留与未覆盖项

- 反向场景"普通 Tab 开口打断在飞的 ClipRead"未单独设实验，但机制已由 C（正向 1ms 打断）+ E（E2 提交打断 E1，与 Tab 角色无关）+ 同进程共享引擎（F6）联合证明；如需可补一个 5 分钟实验。
- F 的并发对照用的是 P1 的**副本** profile；全新 profile（probe4）只验证了列表+单次朗读，未做并发对照（影响极小）。
- E 做了两轮对比，A–G 完整序列跑了一轮（run1 因驱动缺陷重跑，run2 为最终证据）。
- 用户日常 Edge（默认 profile）未实测——按 F1 的机制（在线语音不依赖账号）推定可用，但**未取证**；若未来做选项 A，需先补该证据。
- 在线语音服务可用性受网络/地区影响，本报告结论以本机当日多轮实测为准。

---

## 8. 与两个 ClipRead Bug 的衔接

- **Bug #1（首启闪退）**：handoff 机制已实锤；本阶段 F1 额外证明 **fallback 到全新 profile 目录在语音能力上安全**（324 语音、在线朗读成功），为"profile 忙 → 换目录 + 重试 + 诊断日志"的修复方案扫清了最后一个疑虑。修复本身仍待实施（`main.cpp runProduct`）。
- **Bug #2（未连接抖动）**：修复已完成并构建通过（`utf8.hpp` + 4 处截断点 + `wsSend` 加锁），与本阶段无耦合。
- **本阶段未改动任何产品代码**；Stage 2.2-R 到此结束，Stage 2.3 维持暂停，待基于 §6 的输入重启 2.2 设计评审。
