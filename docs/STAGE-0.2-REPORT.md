# ClipRead Stage 0.2 — 只读代码审计报告

- 日期：2026-12-13
- 状态：**只读审计完成，未修改任何代码、未删除文件、未运行改变系统状态的实验、未做 Git 提交**
- 审计对象：`d2f8eb4`（Stage 0）、`96a6f6f`（Stage 0.1）两个提交的全部入库文件，重点为 `stage01/host/main.cpp`、`stage01/web/index.html`、`stage01/host/minjson.hpp`、`stage01/scripts/run-tests.ps1`
- 结论先行：**架构骨架（loopback + 令牌 + Origin + 白名单 + rev 守卫调度）可以继承；但存在 4 项应在 Stage 1 前修复的确定性缺陷（HTTP 端点无认证、调度器 100ms 窗口双提交、stale 事件 rev 归属错误、JSON 递归无深度限制），以及审查意见所列四项设计约束的逐条落实位置。**

---

## 1. Git 提交、文件边界与工作区检查

| 检查项 | 结果 |
|---|---|
| 提交结构 | `d2f8eb4`（Stage 0，22 文件）→ `96a6f6f`（Stage 0.1，17 文件），**分离干净，无混合提交** |
| 工作区 | **干净**（`git status` 无未提交改动） |
| 目录边界 | `stage0/`、`stage01/`、`docs/` 互不交叉；两阶段各自独立 |
| 敏感文件 | `conn-info.json`（明文 token）、`*.bmp`、`*.png`、`host/build/` 均已 gitignore，**未入库** |
| 入库运行产物 | `stage01/out/*.log`、`page-*.json`、`clipboard-log.txt` 作为证据入库——已全量字节扫描确认**无令牌残留**（LAUNCH 行为 `token=***`） |
| 冗余 | `out/console.txt` 与 `out/host.log` 内容重复（stdout 重定向 vs logLine 双写），Stage 1 可二选一 |

**判定：文件边界通过，无越界、无敏感泄漏、无混合提交。**

---

## 2. `main.cpp` 安全审计（HTTP / WebSocket / RPC / 进程管理）

### 2.1 通过项（可继承）

| 项 | 位置 | 说明 |
|---|---|---|
| 随机令牌源 | `randomToken()` L133 | `std::random_device`（MSVC 实现走 BCryptGenRandom，密码学级），32 字节 = 256 位 —— **回应审查问题 1：通过** |
| loopback 双保险 | L1304（bind `INADDR_LOOPBACK`）+ L923（accept 过滤非 127.0.0.1 即断开） | 两层独立限制 |
| Origin 校验 | L727-733 | 精确等于 `http://127.0.0.1:<port>`；**无 Origin 头（裸客户端）也被拒** |
| 帧大小限制 | L513-517 | 先校验 `len > 64KB` 再分配，无整数溢出；超限回 1009 |
| 客户端帧必须掩码 | L512 | 非掩码帧直接拒绝（RFC 6455） |
| RPC 白名单 | L530-534, L579 | 未知名 `-32601`；无 shell/文件执行类方法 |
| HTTP 头/体上限 | L150, L855, L899 | 头 16KB、体 1MB，超限 400/413 |
| 路径注入防护 | L807-811 | `/report` 的 phase 过滤为 `[a-z0-9-]`，无目录遍历（静态页严格等于两个白名单文件名） |
| 令牌日志掩码 | L368-370 | LAUNCH URL 中 token 替换为 `***`，持久化产物无泄漏 |
| 会话树清理框架 | `processTreePids` L280、sessionPids 清扫 L1468 | 只按本进程启动的根 PID 树清理，设计上不触碰用户 Edge（但见 2.2-④） |
| 无 CDP | 启动参数无 `--remote-debugging-port` | 报告 `cdpExposed=false` 属实 |

### 2.2 需修复项（按严重度排序）

**① HTTP 端点无任何认证（回应审查问题 2）— 中**
- `GET /`、`GET /index.html`、`POST /report`（L795-846）**均不校验令牌**，仅 WS 握手校验（L721）。
- 后果：任意本机进程可（a）读取页面文件；（b）**伪造 `/report` 上报**，覆写 `page-*.json`（phase 白名单只防路径注入，不防内容伪造）——测试证据链可被本机其他进程污染。
- Stage 1：所有 HTTP 端点要求 `?token=` 或 `X-ClipRead-Token` 头，与 WS 同源校验；`/report` 属测试入口，正式产品可整体移除。

**② WebSocket 令牌比较非常数时间（CWE-208）— 低**
- L721 `gotToken != g.token` 短路比较。loopback + 256 位随机下实际不可利用，但正式实现应改为定长比较（先比长度再逐字节累加差异）。
- 附带：L719-720 用 `query.find("token=")` 子串定位，`?atoken=GOOD` 也能命中——不构成绕过（仍须知道正确令牌），但解析应改为按 `&` 分隔的参数精确匹配。

**③ 帧解析对分片/FIN/控制帧不完整 — 低（安全，粗暴拒绝）**
- `wsRecv` 不检查 FIN 位（L495-525）：FIN=0 的分片首帧会被当作完整帧解析（JSON 不完整 → parse error），后续 continuation 帧 opcode=0 → L770 回 1002 关闭。**结果是拒绝而非崩溃**，但不符合 RFC 语义。
- 控制帧（8/9/10）payload 未限制 ≤125 字节：可发大 ping，服务端回大 pong（RFC 违规，仅本机）。
- Stage 1：显式拒绝 FIN=0、控制帧 >125 → 1002。

**④ 清理存在 PID 复用误伤窗口（回应审查问题 5）— 低概率但后果重**
- L1468-1491 清扫按 `sessionPids` 的 PID 树 `taskkill /T /F`；`GetExitCodeProcess == STILL_ACTIVE` 检查（L1474）**防不住 PID 复用**：若会话根 PID 已退出且被系统复用给新进程（包括用户自己的 Edge），该检查会放行并杀掉**无关进程树**。
- 当前流程会话存活期短、且每阶段结束即杀，实际风险低；但正式产品常驻后风险上升。
- Stage 1：记录每个会话根的**进程创建时间**（`GetProcessTimes`），清扫时比对 `CreateTime` 与会话启动时刻，不匹配则跳过并告警；优先使用已持有的 `hProcess` 句柄而非 PID 重查。

**⑤ HTTP body 接收缺陷 — 低（健壮性）**
- L904-909：连接中断时 `body.resize(need)` 会用 NUL **填充**到声明长度，产生含裸 NUL 的"完整"body（JSON 解析必失败 → 400，无越权，但语义错误）。应改为 `body.size() < need` 时直接 400 断开。

**⑥ 无连接数上限 — 低**
- L927 每连接 `std::thread(...).detach()`，无上限。任意本机进程可耗尽线程/内存。Stage 1 加并发连接上限（如 8）与超时回收。

**⑦ 资源类小项**
- `clipboard.getText`（L600）无文本大小上限：超大剪贴板会全量转 UTF-8 进内存与响应——建议上限（如 1MB）截断。
- `window.setBounds`（L657）无屏幕边界 clamp——产品级需限制在工作区内。
- `conn-info.json`（L1320-1327）明文写令牌到磁盘：测试便利，**正式产品必须移除**（已 gitignore，但文件仍在盘上）。
- `app.info` 返回 pid/edgePid：同机本可查询，无碍，可保留。

### 2.3 `minjson.hpp` 审计 — **递归深度无限制（新增发现，中低）**

- `parseValue → parseObject/parseArray → parseValue` 递归无深度计数（L151-202）。64KB 帧可构造约 3 万层嵌套（如 `[[[[...`），每层调用栈约数十至上百字节，**可超过默认 1MB 线程栈导致崩溃**（本机 DoS，loopback 可达）。
- 字符串转义、控制字符拒绝、`\uXXXX`、trailing content 检查均正确；代理对简化已在文件头声明。
- Stage 1：加最大深度（如 64）即溢出为 parse error——一行防护。

---

## 3. `index.html` 语音调度器与 100ms 延迟审计（回应审查问题 2）

### 3.1 已覆盖的路径（通过）

| 场景 | 结果 |
|---|---|
| `play → 100ms 内 stop()` | **安全**：`stop()` 执行 `rev++`（L203），挂起的定时器 `_submit(rev)` 因 `rev !== this.rev`（L170）直接返回，**不会重启朗读** |
| `play A → 100ms 内 play B`（替换） | **安全**：B 的 `rev++` 使 A 的挂起回调失效；仅 B 的定时器提交 |
| 连续快速点击朗读 ×N | **安全**：rev 单调递增，只有最后一个 rev 的回调生效；单队列单提交点，**无并行调度器** |
| `pause` 落在 100ms 窗口 | **安全**：`hold=true`，`_submit` 在 L171 拦截并记录 `stoppedIdx` |
| 旧 utterance 的迟到 `onend` | `rev !== this.rev` → 记 `end-stale` 不推进 idx（L185）——不污染新任务队列 |

**结论：审查意见担心的"停止后定时器重启朗读""多并行调度器"两条，当前代码已被 rev 守卫覆盖。**

### 3.2 未覆盖的确定性缺口（Stage 1 必修）

**① 100ms 窗口内 `pause → resume` 双提交同一句 — 中**
- 时序：`play()`（挂起 100ms 定时器）→ 50ms `pause()`（hold=true）→ 80ms `resume()`（L198-201 同步 `_submit(this.rev)`，提交句 0）→ 100ms 定时器再 `_submit(rev)`，此时 `idx` 仍为 0（onend 未到）→ **同一句被 `speak()` 两次**（排队重读或竞争）。
- 测试流程因 pause 发生在 play 后 4.5s 而未触发；产品中"开始→立刻暂停→立刻继续"即可命中。
- 修法（任选）：`play()` 保存 `setTimeout` 句柄，`resume()/stop()` 中 `clearTimeout`；或 `_submit` 增加 per-rev `submitted` 标志，同 rev 只允许提交一次首句。

**② stale 事件 rev 归属错误 → `staleEnds=0` 断言恒真 — 中（测试证明力失效）**
- `_record()`（L149-151）写入的是 `this.rev`（**当前** rev），而 `end-stale`/`error-stale` 分支（L185, L191）在旧 rev 事件触发时 `this.rev` 已是新值——**旧任务的迟到事件被标记为新任务的 rev**。
- 后果：测试 L457 `filter(e => e.rev === revA && e.ev === "end")` **永远为 0**——即使旧任务 end 真的派发了也统计不到。`sentence-replace-cancels-old` 的 `staleEnds=0` 是**结构性恒真**，不是运行时证据（`staleStartsAfterB` 因 L176 守卫直接不记录，该断言有效）。
- 修法：`_record(rev, idx, ev)` 显式传入闭包 rev；断言改为统计 `ev === "end-stale"` 的总数。

**③ `onerror` 不推进、不重试 — 中（与审查约束 2 联动）**
- L190-194 当前 rev 的 error 只记录不停止也不前进：断网时 `synthesis-failed` 会让调度链**停死**（无 `onend` → 永不提交下一句），`waitReaderDone` 靠 error 超时兜底退出。
- 产品级必须：按错误类型分流——`synthesis-failed` → 停止并向 UI 报"网络不可用"（不得显示正在朗读）；单句失败 → 跳过该句继续；`interrupted` → 忽略（被 cancel）。

**④ 结构性说明**
- `speakOnce`、`SENTENCES`、14 组测试断言、`report()` 均为测试代码，不进产品。
- CSP：页面无 `<meta http-equiv="Content-Security-Policy">`，也无外链资源（纯内联）——Stage 1 正式页面应加 CSP（`default-src 'self'; script-src 'self'`，配合外部 js 文件）。

---

## 4. 剪贴板相关代码位置清单（回应审查问题 4 与产品边界）

| 位置 | 内容 | Stage 1 处置 |
|---|---|---|
| `main.cpp` L202-228 `clipboardTextUtf8` | 只读 CF_UNICODETEXT → UTF-8 | **保留**（只读是产品输入路径的基础） |
| `main.cpp` L233-260 `clipboardSetTextUtf8` | 写剪贴板（含 64KB 上限、重试） | **删除**（产品不写剪贴板） |
| `main.cpp` L531 白名单 `clipboard.roundTrip` | 测试专用写入口 | **从白名单移除**（已与报告一致） |
| `main.cpp` L610-628 RPC 处理 | set→read 闭环 | **删除** |
| `main.cpp` L1023-1026 SECURITY 日志 | 白名单枚举（含 roundTrip 标注） | 随白名单更新 |
| `index.html` L50 `EXPECTED_CLIPBOARD` | 测试期望值常量 | 测试代码，不进产品 |
| `index.html` L299-315 | before/roundTrip/post 三次调用 | **删除** |
| `run-tests.ps1` L29-33 预置、L44-61 逐秒监控+**重设**、L62 FINAL | 测试驱动外围防护 | **留在测试工具**；产品中不存在任何剪贴板写回/重设逻辑 |

**产品剪贴板架构（按审查六条原则的落地方式）**：
1. C++ 侧用 `AddClipboardFormatListener` 监听 `WM_CLIPBOARDUPDATE`（当前代码是"被动读"，无监听）；
2. 事件触发时**只读一次**，经 WS **服务器推送**到页面（当前消息循环仅请求-响应，L758-789 需增加 unsolicited 消息支持）；
3. 页面收到有效文本 → 替换内存文本区；读失败/空 → **不动作**；
4. ClipRead **从不**调用任何写剪贴板 API（Stage 1 代码审计项：`SetClipboardData`/`EmptyClipboard` 在 `app/` 中零出现）；
5. 外部清空剪贴板**不影响**已捕获的内存文本（阅读状态权威在内存）。

---

## 5. Edge 启动参数审计（回应审查问题 5 与约束 1）

位置：`launchEdge()` L337-345，phase1 额外参数 L1358。

| 参数 | 位置 | 处置 |
|---|---|---|
| `--app="<url>"` | L341 | **保留**（路线核心） |
| `--user-data-dir`（独立 profile） | L340 | **保留**，但目录策略参数化（唯一目录 + 退出清理，避免固定名冲突） |
| `--no-first-run --no-default-browser-check --disable-background-mode` | L342 | **保留** |
| **`--autoplay-policy=no-user-gesture-required`** | **L343 硬编码** | **Stage 1 移除**——首次朗读必须由用户点击触发（审查约束 1）。当前三个 phase 全部带此参数，测试结论依赖它，正式产品不得继承 |
| `--window-size=1000,760 --window-position=160,100` | L344 | **参数化**：位置/尺寸从配置读取（上次窗口状态），不再硬编码 |
| `--host-resolver-rules="MAP * ~NOTFOUND..."` | L1358 | **仅测试**（断网模拟），不进产品代码 |
| Edge 路径 | L266 硬编码 `Program Files (x86)` | **参数化探测**：x64 安装位 `Program Files\Microsoft\Edge` 与注册表 `App Paths` 双探测，找不到给出明确错误 |

---

## 6. 保留 / 删除 / 重构模块清单（回应审查问题 6）

### 保留（直接继承到 `app/`）
- WS 安全骨架：loopback 双保险、令牌 + Origin 握手校验、64KB 帧上限与 1009、方法白名单与 `-32601`、HTTP 头/体上限、phase 字符白名单
- `SentenceReader` 的 **rev 代次守卫模式**（核心设计正确，见 3.1）
- 会话进程树收集与"只清自己启动的会话"框架（补 CreateTime 校验后继承）
- `minjson.hpp`（补递归深度限制）
- Edge 启动封装（去 autoplay、参数化路径与窗口参数）
- 页面 `voiceschanged` 等待、在线语音枚举与错误事件判定逻辑（Stage 0 已验证）

### 删除（不进产品）
- `clipboard.roundTrip` 全链路（RPC + 白名单 + 页面调用 + SECURITY 日志项）
- `clipboardSetTextUtf8` 写剪贴板实现
- 测试编排：三阶段 phase、`runWindowTests`、`runSecurityProbes`、`captureWindowBmp`、`speakOnce`、14 组断言、`/report` 端点
- `--autoplay-policy=no-user-gesture-required`、`--host-resolver-rules` 黑洞参数
- `conn-info.json` 明文令牌写盘
- 测试脚本的剪贴板预置/逐秒监控/重设（留在 `stage01/` 测试工具内）
- `out/console.txt` 与 `host.log` 双写冗余（留一个）

### 重构（修缺陷后继承）
- **HTTP 全端点令牌认证**（2.2-①）
- **令牌定长比较 + 参数精确解析**（2.2-②）
- **FIN/控制帧/连接上限/body 完整性**（2.2-③⑤⑥）
- **进程清扫 CreateTime 校验**（2.2-④）
- **JSON 递归深度限制**（2.3）
- **调度器：100ms 句柄管理或 per-rev 提交标志、`_record` 显式 rev、`onerror` 分流**（3.2①②③）
- **剪贴板：监听 + 只读 + 服务器推送**（第 4 节）
- **配置持久化**：仅语音偏好 + 窗口位置（JSON 小文件），**不含任何文本内容**；无数据库
- **CSP** 与外部化 js/css（正式页面）
- **长文本**：句切分（标点 + 最大长度）、≥5000 字调度压测（审查约束 3）

---

## 7. Stage 1 文件级实施计划与验收标准（回应审查问题 7）

**前提**：`stage01/` 与 `stage0/` 冻结为基线，不再修改；Stage 1 在新建 `app/` 目录中继承重写。

### 7.1 文件级计划

```
ClipRead/
├── app/
│   ├── CMakeLists.txt              # 继承 stage01 配置（C++17/MSVC x64//utf-8/W4）
│   ├── host/
│   │   ├── main.cpp                # 入口：配置加载 → 服务启动 → Edge 启动 → 事件循环（无测试编排）
│   │   ├── server.hpp/.cpp         # HTTP+WS：全端点令牌、定长比较、FIN/控制帧、连接上限、body 完整性
│   │   ├── rpc.hpp/.cpp            # 白名单分发（无 roundTrip）+ 服务器推送通道
│   │   ├── clipboard.hpp/.cpp      # AddClipboardFormatListener + 只读 getText（唯一剪贴板入口）
│   │   ├── edge.hpp/.cpp           # 路径探测、参数化启动（无 autoplay）、profile 生命周期
│   │   ├── window.hpp/.cpp         # 窗口查找/setBounds clamp/CreateTime 校验清扫
│   │   ├── config.hpp/.cpp         # JSON 配置：语音偏好、窗口位置（非内容）
│   │   └── minjson.hpp             # 继承 + 深度限制
│   ├── web/
│   │   ├── index.html              # 正式阅读 UI（CSP meta，无内联脚本）
│   │   ├── css/app.css
│   │   ├── js/rpc.js               # WS 客户端：请求-响应 + 推送事件分发
│   │   ├── js/reader.js            # SentenceReader：句柄管理、显式 rev 记录、onerror 分流
│   │   └── js/clipboard.js         # 收推送 → 替换内存文本（不写回）
│   └── tests/                      # 单元/集成测试（从 stage01 scripts 迁移并去剪贴板重设）
├── stage0/                         # 冻结
├── stage01/                        # 冻结（基线）
└── docs/
    ├── STAGE-0-REPORT.md
    ├── STAGE-0.1-REPORT.md
    └── STAGE-0.2-REPORT.md         # 本文件
```

### 7.2 验收标准（Stage 1 每项可测）

| # | 类别 | 验收标准 |
|---|---|---|
| 1 | HTTP 认证 | 无令牌 `GET /`、`POST /report` → **403**；带令牌 → 200（探针脚本断言） |
| 2 | WS 安全 | 继承四探针（坏令牌 403 / 坏 Origin 403 / 合法 101 / LAN 拒绝）全绿；新增：FIN=0 帧、>125 字节 ping、10 万层嵌套 JSON、8 并发以上连接 → **均被拒绝且宿主不崩溃** |
| 3 | 调度状态机 | 自动化断言：`play→50ms→stop` 不重启；`play→pause→resume` 落在 100ms 窗口内**同句只读一遍**；连续 5 次快速 play 只有最后任务存活；`end-stale` 计数替代旧 `staleEnds` 断言且**非恒真**（构造可触发场景） |
| 4 | 网络错误分流 | 黑洞下朗读 → UI 显示"网络不可用"，**不得**显示朗读中；恢复网络后单击可继续（审查约束 2） |
| 5 | 剪贴板边界 | 外部复制 → 内存文本更新；外部清空 → **内存文本不变**；源码审计：`app/` 中 `SetClipboardData`/`EmptyClipboard`/`clipboard.roundTrip` **零出现**（审查约束 1 全六条） |
| 6 | 自动播放 | 启动参数无 `no-user-gesture-required`；冷启动后**首次朗读必须由点击触发**且成功（审查约束 1） |
| 7 | 长文本 | ≥5000 字连续朗读完成、超长句切分正确、标点边界暂停不丢句（审查约束 3） |
| 8 | 进程安全 | 清扫带 CreateTime 校验单测；测试期间用户自有 Edge 进程**零触碰**（对照进程句柄不变） |
| 9 | 配置边界 | 配置文件仅含语音 ID/速率 + 窗口 rect；审计确认**无文本内容**落盘、无数据库文件（架构冻结条款） |
| 10 | 无边框决策 | 按审查裁定：**接受 Edge 原生标题栏**，`app/` 中无任何窗口样式注入/钩子代码 |

---

## 8. 审计范围声明

- 本报告基于对入库源码的**只读阅读**与 Git 状态检查；未编译、未运行、未修改任何文件（本报告为新增交付物）、未做 Git 提交。
- 未覆盖（如实声明）：`minjson.hpp` 的 fuzz 测试、多线程竞态的动态验证、Edge 版本升级回归——留待 Stage 1 实施期验证。
- 依据审查意见裁定：Stage 0.1 保持基线不动；**Stage 1 尚未授权**，本报告为进入 Stage 1 的架构依据。
