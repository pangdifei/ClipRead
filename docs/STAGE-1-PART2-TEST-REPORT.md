# Stage 1 部分 2 测试报告 — Edge 生命周期与真实手势验证

**状态：待检查点审查（未做 Git 提交，按 Stage 1 整体完成后统一提交的约定）**
**验收范围：冻结计划第 6.4 节部分 2；门标准 = 第 5 节验收 #7、#11**

---

## 1. 测试环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 专业版，build 26300（x64） |
| Microsoft Edge | 159.0.4402.55（x86 安装于 `C:\Program Files (x86)\Microsoft\Edge\`） |
| 构建工具 | VS2022 Professional（vcvars64）+ CMake，`Release` x64 |
| 测试日期 | 2026-12-13，11:14 – 13:38（约 2.5 小时） |
| 证据目录 | `%TEMP%\clipread-part2\`（自动化）、`%TEMP%\clipread-gestures\`（手势六轮 + 探针） |

---

## 2. 测试方法与证据分类

本部分测试**严格区分**两类：

### 2.1 自动化测试（无人工参与，可重复）

| 套件 | 内容 | 结果 |
|---|---|---|
| `clipread_host --selftest` | 部分 1 安全层回归 + 令牌断言 | **17/17 PASS**（部分 1 检查点时为 14/14，部分 2 期间补 3 项令牌断言，见 §6.1） |
| `clipread_host --part2test` | 路径探测、启动参数断言、身份记录、核验清理、Job 实验、用户 Edge 保护 | **19/19 PASS**（宿主内断言，报告 `part2-report.json`） |
| `app/tests/part2-test.ps1` | 独立于宿主的复核：祖先链 + profile 命令行双判残留、用户 Edge 进程前后比对 | **PASS**（residual=0，violations=0） |

自动化套件中途失败并修复的过程（首跑 16/19 → 修复 → 19/19）见 §6。

### 2.2 真实 Edge App Mode 集成测试（需人工在 Edge 窗口点击）

- 手势测试页 `app/tests/gesture/index.html`（测试工具，**不进产品静态资源白名单**）。
- 事件经 `test.event` RPC 上报（仅 `--gestures` testMode 开放），落盘 `gesture-events*.jsonl`。
- 网络状态独立取证：外部 TCP 探针每秒实测 `speech.platform.bing.com:443`，落盘 `net-probe.log`（**4400+ 采样，与事件时间轴交叉验证**，不依赖页面自报状态）。
- 共 **6 轮有效会话**（另有 3 个早期会话因页面缺陷作废，见 §6）。

---

## 3. 实际启动参数（证据）

`EDGE_LAUNCH` 记录（每轮会话均同构，仅端口变化）：

```
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
  --app="http://127.0.0.1:<随机端口>/#<fragment-stripped>"
  --user-data-dir="C:\Users\pdf\AppData\Local\ClipRead\EdgeProfile"
  --no-first-run --no-default-browser-check --disable-background-mode
  --window-size=1000,760 --window-position=100,100
```

断言结果（19/19 中的相关项）：

| 断言 | 结果 |
|---|---|
| 路径探测（ProgramFiles(x86) → ProgramFiles → HKLM/HKCU App Paths 64/32 视图 → 硬编码兜底；找不到则明确报错） | PASS，实测命中 x86 路径 |
| `--app` + 独立 `--user-data-dir` 存在 | PASS |
| **无 `--autoplay-policy`（P0-4）** | PASS |
| **无 remote-debugging / CDP 端口** | PASS |
| **会话令牌不进入记录**（fragment 剥离后保留其后全部参数） | PASS，记录中为 `#<fragment-stripped>` |

随机 loopback 端口实测（六轮）：10467 / 6201 / 7646 / 10626 / 9921 / 9212。

---

## 4. 验收 #7 — 用户手势四场景（P0-4 a–d）

门标准原文（`STAGE-1-PLAN-REVISION.md` §5 #7 与 §P0-4 表）：**a** 首次点击开读；**b** 替换正在朗读的旧任务开读；**c** cancel 后 100ms 提交不被拒；**d** 断网→恢复→再次点击成功朗读。

| 场景 | 判定 | 主证据（事件时间轴） |
|---|---|---|
| **a 冷启动首击** | **PASS** | 第一轮（11:40:43）：页面加载后**首次点击** → `onstart`（1.17s）→ `onend`，无 autoplay 参数；第六轮（13:30:24）复验 `onstart`→`onend` |
| **b 替换朗读中任务** | **PASS** | 第一轮（11:40:47）：A `onstart` 朗读中点 B（`busy=true`）→ A `onerror(interrupted)` + B `onstart`；第二轮（12:08:44）C 替换朗读中的 B 同样成立 |
| **c cancel+100ms 提交** | **PASS** | 四轮复验：`speak-delayed delay=100ms` → `onstart`，无 `not-allowed`、无误伤（第一、二、三、六轮） |
| **d 断网→恢复→再点成功** | **PASS** | 第五轮：探针实证 12:41:17 断网 → 12:42:04 恢复 → 12:42:43 点 D2 → `onstart`→`onend`；第六轮：13:31:06 断网 → 13:33:08 恢复 → 13:33:24 点 D2 → `onstart`→`onend`（恢复后 15~39 秒点击） |

**场景 d 的断网期间表现不在本门内**（冻结表 d 行仅断言"恢复成功朗读"）。断网期间的实测行为见 §7 平台行为发现，与验收 #8（黑洞）的移交说明一并给出。

语音：`Microsoft 晓晓 Online (Natural) - Chinese`（在线自然语音，测试页优先选中文在线声）。

---

## 5. 验收 #11 — 进程身份与清理

### 5.1 自动化（`--part2test` + PS 独立复核，19/19 PASS）

| 检查 | 结果 |
|---|---|
| 根进程句柄 + pid + CreateTime 记录 | PASS |
| 子进程全量记录（pid + createTime，7~13 个/轮） | PASS |
| 清理逐目标核验（pid+createTime+exe+父链锚定）后才杀 | PASS，`skipped=0`（无一目标身份存疑） |
| 残留 = 0 | PASS |
| **Job Object 实测**（`--part2test` 定案）：附加成功（成员≥2）→ 关句柄 → `KILL_ON_JOB_CLOSE` 轮询 ≤10s 全员退出 | PASS（判活用 `GetExitCodeProcess==STILL_ACTIVE`，见 §6.5） |
| 用户自有 Edge 零触碰 | PASS：测试前后快照比对，**违规 = 预存进程且出现在我方 killed/skipped 记录中 = 0**；用户 Edge 正常进程回收（外部 churn，pid 消失但不在我方记录）不计违规 |
| PS 独立复核（祖先链 + profile 命令行双判） | PASS，residual=0 |

### 5.2 六轮真实会话清理（集成测试副产物）

每轮 `test.done` → 服务停止 → `edgeCleanupAll`：

- **residual=0、skipped=0（六轮全部）**；
- 目标状态均为 `already exited`：完成按钮后窗口关闭，Edge 关机级联先于清理枚举完成，**进程句柄已 signaled 才报"已退出"，不存在未经核验的杀死**；
- 手势模式从不触碰父链无法锚定到本次根进程的任何进程（结构上无法误伤用户 Edge）；六轮结束时 profile 进程数 = 0。

### 5.3 全链路身份验证口径（#11 原文对应）

句柄优先（OpenProcess 钉住 → 父链锚定 `g_pins` 重验 → exe 匹配）；**PID+CreateTime 双核验覆盖清理链路每个目标；身份不明宁可不杀（入 blacklist + skipped）**；Job Object 仅作补充手段（实测通过，非唯一机制）。

---

## 6. 期间发现并修复的缺陷

> 部分 2 的冒烟与集成过程暴露了以下问题，全部已修复并回归。**其中 6.1 是部分 1 遗漏的严重缺陷。**

### 6.1 会话令牌从未生成（部分 1 缺陷，严重）

`g_app.token` 全程为空串，`空==空` 使 HTTP/WS 认证形同虚设；部分 1 自检因未断言令牌非空而漏过（14/14 假绿）。
**修复**：`serverStart` 生成 256 位随机 hex（64 字符校验）；自检新增 3 项断言——令牌 64-hex 非空、空令牌 HTTP → 403、空令牌 WS 握手 → 403。**回归 17/17 PASS**。

### 6.2 其余修复

| # | 缺陷 | 修复 |
|---|---|---|
| 1 | 手势页/产品引导页脚本在 `<head>` 执行时 `body` 未解析，`getElementById` 全 null → 页面卡"加载中" | 资源注入与初始化推迟到 `DOMContentLoaded` |
| 2 | CSP `style-src` 拦截内联 `<style>` | `style-src` 加 nonce（非 `unsafe-inline`）；`<style>` 标签带 nonce；style 属性改类 |
| 3 | fragment 剥离用 `find('#')` 截到串尾，把 `--app` 之后的参数一并截掉 | 只截 `#…"` 闭合引号内的 fragment 段，保留其后参数 |
| 4 | Job 实验 `stillAlive` 误报：句柄钉住的已终止进程仍可 `OpenProcess` 且 CreateTime 匹配 | 判活补 `GetExitCodeProcess == STILL_ACTIVE` |
| 5 | `preserve` 断言把用户 Edge 正常回收判为失败 | 判据改为"缺失且出现在我方 killed/skipped 记录"才算违规（宿主与 PS 两处一致） |
| 6 | 宿主断言失败仍返回 0 | 任一断言失败 → 退出码 5 |
| 7 | PS `Start-Process` 取不到退出码误判 | 改 `&` 直调 + `$LASTEXITCODE` |
| 8 | 退出中的进程 `TerminateProcess gle=5` 被记为"身份存疑跳过" | 句柄 signaled → 记"已退出"，不算 skipped |
| 9 | `interrupted`（替换预期）显示为红色"错误"状态，误导测试者 | 预期中断显示为"已替换（预期）"，非错误态 |

---

## 7. 平台行为发现：断网时 Edge 本地回退（移交验收 #8）

### 7.1 实测事实（探针背书，三轮复现）

| 轮次 | 条件 | D1 结果 |
|---|---|---|
| 第四轮 | 探针实证断网 **75 秒**，关网 27 秒后点击，`net=false` | `onstart` **0.42s**，完整朗读 |
| 第五轮 | 断网 46 秒，关网 10.6 秒后点击，**全新文本**（`Date.now()`，排除缓存） | `onstart` **0.212s**，完整朗读 9.3s |
| 第六轮 | **热会话**（A/B/C 朗读后 40~70s）+ 断网 122 秒，关网 26 秒后点击，全新文本 | `onstart` **0.445s**，完整朗读（两次点击均成功） |

**结论：完全离线（OS 报告无网络）时，Edge 对"Online"语音走本地回退，朗读不中断、不产生 onerror。** 0.2~0.45 秒的 onstart 在网络物理不通条件下不可能来自服务端合成，音频源只能在本地（Web Speech API 无法观测实际合成后端——`onstart` 详情记录的是指定语音名，此为测量边界）。

### 7.2 唯一的错误形态样本（无探针背书）

第二会话 11:58 轮：全部朗读 **10.2 秒超时 `synthesis-failed`**（A、D2 归因明确；D1 因连点过快被 interrupted 打断）。该形态与"**黑洞**"（OS 在线但互联网不通 → Edge 尝试在线合成、无本地回退 → 超时）一致，但当轮无探针、无 `net=` 字段，**属未完全取证样本**。

### 7.3 移交验收 #8（后续部分）

- #8 门标准原文为"**黑洞**下朗读 → UI 显示网络不可用并退出朗读态"——与本发现吻合：**完全离线不触发错误，黑洞才触发**。
- 黑洞条件复现建议（需管理员）：hosts 将 `speech.platform.bing.com` 指向 `192.0.2.1`（RFC5737 不可路由）+ `ipconfig /flushdns`；或出站防火墙按 `msedge.exe` 放 block 规则。两者均保持 OS 在线（NLM true），可复现 11:58 的 10 秒超时形态，测后还原。
- 产品侧含义：掉网时朗读可能**继续**（本地回退）而非报错；`onerror` 状态转移（#8 的 UI 分流）仅在黑洞/服务拒绝时触发——两者产品路径均需覆盖。

---

## 8. 结论

| 门标准 | 结果 |
|---|---|
| **#7 用户手势（P0-4 a–d）** | **PASS**（a/b/c/d 全部有真实 Edge App Mode、无 autoplay 参数下的事件级证据） |
| **#11 进程安全** | **PASS**（全链路身份验证、无法确认不杀、用户自有 Edge 零触碰；自动化 19/19 + PS 独立复核 + 六轮会话清理 residual=0） |
| 部分 1 回归 | **17/17 PASS**（含令牌缺陷修复后的 3 项新增断言） |
| 附带产出 | 平台行为发现（§7）+ 缺陷修复 9 项（§6，含部分 1 严重缺陷）+ 证据文件全量留存 |

**部分 2 交付完成，等待检查点审查。** 全部 14 项验收为第 5 部分集成验收范围，本部分不越界。

---

## 9. 补充归档（2026-12-14）：真实手势验收的跨部分证据映射

本节为检查点要求的**正式归档**：把"真实 Edge、无 autoplay、真实用户点击"的手势验收项逐条映射到具体测试编号与证据文件，以便关闭此前"真实手势验收待映射"的缺口。门标准判定不变。

**运行形态（三次运行一致）**：`--app` 模式、独立 `--user-data-dir`、`--no-first-run --no-default-browser-check --disable-background-mode`，**无 `--autoplay-policy`、无远程调试端口**。实测命令行（`app/tests/reader/evidence/host-stdout.txt`）：

```
EDGE_LAUNCH pid=23652 args="...msedge.exe" --app="http://127.0.0.1:1481/#<fragment-stripped>"
  --user-data-dir="C:\Users\pdf\AppData\Local\ClipRead\EdgeProfile"
  --no-first-run --no-default-browser-check --disable-background-mode
  --window-size=1000,760 --window-position=100,100
```

| 检查项 | 部分 2（2026-12-13，六轮手势） | 部分 4（2026-12-14，S 系列） | 部分 3（2026-12-14，C 系列） | 证据文件 | 归档结论 |
|---|---|---|---|---|---|
| 冷启动首次用户手势开读 | 第 1 轮 11:40:43 首击 → `onstart`(1.17s) → `onend`；第 6 轮 13:30:24 复验 | `no-autoplay-baseline`（点击前 `speakCalls=0`）+ `cold-start-first-click`（`speakDelta=1, onstart=true, state=playing`） | `boot-ready`（页面零文本、WS 已连） | `part4-report.json` checks 2、4；`gesture-events.jsonl` | **关闭** |
| 新文本替换正在朗读的旧任务 | 第 1 轮 A `onerror(interrupted)` + B `onstart`；第 2 轮 C 替换 B | `clipboard-replace-stops`（`stopped=true, staleDelta=1, state=idle`）+ `replace-click-starts`（`onstart=true`） | C2 短暂占用读取成功即替换（`LOCK-T*`） | `part4-report.json` checks 5–7；`gesture-events.jsonl` | **关闭** |
| cancel 后重新提交（100ms 延迟首句不被拒） | 四轮 `speak-delayed delay=100ms` → `onstart`，无 `not-allowed` | `pause-resume-in-window`（`speak=1, onstart=1`）+ `play-50ms-stop`（`speak=0, onstart=0`）+ `play-storm-x5`（`speak=1, onstart=1`） | — | `part4-report.json` checks 8、10、11 | **关闭** |
| 断网时的错误反馈 | 第 5/6 轮断网期间无 `onstart`；恢复后 `onstart`（断网当次行为见 §7 平台发现） | `bh-voice`（在线语音）+ `blackhole-error`（`onerrorDelta=1, attempts=1, elapsedMs=8689`、UI 含「网络不可用（synthesis-failed）」、退出朗读态） | — | `part4-report.json` checks 13、14；`gesture-events.jsonl` | **关闭**（错误分流由 S7 明确覆盖） |
| 网络恢复后再次朗读 | 第 5 轮 12:42:43 D2、第 6 轮 13:33:24 D2 → `onstart`→`onend` | `blackhole-recovered`（`onstart=true, state=playing`） | C7 `RECOVER*` 文本在多次失败后仍能送达 | `part4-report.json` check 15；`gesture-events.jsonl` | **关闭** |
| 退出后的 Edge 进程清理 | `--part2test` 19/19 + PS 独立复核 `residual=0`；六轮会话 `skipped=0` | `cleanup: no residual profile Edge processes`（`profileEdge=0`，宿主 exit=0） | 同项断言（`profileEdge=0`） | `part2-report.json`、`part4-report.json`、`part3-report.json` | **关闭** |

两点口径说明：

1. **断网行为差异不是矛盾**：部分 2 的六轮为"完全离线"形态（本地语音静默回退，不产生 `onerror`）；部分 4 的 S7 为"OS 在线但互联网不通"的黑洞形态，`onerror(synthesis-failed)` 才出现。两者分别覆盖"掉网仍可读"与"服务不可达需报错"两条产品路径（详见 `STAGE-1-PART4-TEST-REPORT.md` §7、§10.4）。
2. **门标准原文对齐**：冻结表 #7 的 a–d 四行分别由上表第 1、2、3、4+5 行覆盖；#11 由第 6 行覆盖。此前"真实手势验收待映射"的缺口**至此关闭**。
