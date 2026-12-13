# ClipRead Stage 0.1 — Edge App Mode Integration Proof 报告

- 日期：2026-12-13
- 状态：**已完成并单独提交，等待人工审查**
- 结论先行：**Edge App Mode + C++ Native Host 集成路线成立——本地 HTTP + WebSocket RPC 打通、安全探针全过、在线语音与句子级调度稳定复现；无边框窗口为受限项（如实记录）。**

---

## 1. 目标与范围

验证方案 A（Edge App Mode + C++ Native Host）的最小集成闭环：

- C++ 宿主起本地 HTTP + WebSocket RPC，Edge `--app` 打开本地页面；
- 前端直接调用 `speechSynthesis` 使用在线自然语音；
- 句子级调度（逐句 Utterance）实现暂停/继续/停止/替换；
- 通信安全满足：仅 loopback、随机会话令牌、限制 Origin、限制消息大小、RPC 方法白名单、无任意命令执行、不暴露调试端口、不加载远程脚本。

**明确不做（按 Stage 0.1 指令）**：正式 ClipRead UI、完整产品、ClipCache 历史、数据库、录音、修改注册表/Edge 策略、`ConfigureOnlineTextToSpeech` 实验、用 CDP 作正式 Native Bridge。

---

## 2. 架构与产物

```
stage01/
├── host/
│   ├── main.cpp            # C++17 宿主：HTTP + WebSocket RPC + 三阶段编排
│   ├── CMakeLists.txt      # MSVC x64，/utf-8 /W4，链 ws2_32/user32/gdi32/shell32
│   └── build/Release/stage01_host.exe
├── web/
│   ├── index.html          # 主测试页（WS、RPC、语音枚举、朗读、句子级调度实验）
│   └── netfail.html        # 断网测试页（黑洞下 synthesis-failed 验证）
├── scripts/
│   ├── run-tests.ps1       # 测试驱动（UTF-8 BOM，见第 8 节）
│   └── clipboard-expected.txt  # 剪贴板期望值（UTF-8）
└── out/                    # 运行产物（conn-info.json 与截图已 gitignore）
```

- 宿主启动参数：`stage01_host.exe <webRoot> <outDir>`；端口随机；64 字符随机会话令牌拼入页面 URL `&token=`。
- Edge 使用独立 `--user-data-dir`（Temp 下 `clipread-stage01-profile`），按会话 PID 树清理，不触碰用户自己的 Edge 进程。
- 测试三阶段：`phase1-netfail`（DNS 黑洞）→ `phase2-page-tests`（主套件）→ `phase3-recovery`（重连与朗读恢复）。

---

## 3. 安全姿态与实测

| 要求 | 实现 | 实测结果 |
|---|---|---|
| 仅 loopback | HTTP/WS 监听 `127.0.0.1` | **PASS**：连接 `10.0.0.114:<port>` 失败 `gle=10061`（拒绝连接） |
| 随机会话令牌 | 64 字符随机，拼在页面 URL | **PASS**：坏令牌 WS 握手被拒、HTTP 探针 `403 Forbidden` |
| 限制 Origin | 握手校验 `Origin == http://127.0.0.1:<port>` | **PASS**：`Origin: http://evil.example` → `403 Forbidden`；合法 → `101 Switching Protocols` |
| 限制消息大小 | WS 帧上限（超限关闭） | **PASS**：超大帧 → 关闭码 `1009`（非 1006 异常断开） |
| RPC 方法白名单 | 方法名白名单，未知名拒绝 | **PASS**：`code=-32601 method not allowed (not in whitelist)` |
| 无任意命令执行 | RPC 仅暴露窗口/剪贴板/信息类受限方法 | 白名单内无任何 shell/文件执行类方法 |
| 不暴露调试端口 | 不启动 CDP，`--remote-debugging-port` 未使用 | CDP 仅作为 Stage 0 的调试观察手段，未进入本阶段通信链路 |
| 不加载远程脚本 | 页面资源全部来自本地 webRoot | 无任何外部 CDN/脚本引用 |
| 令牌不落盘泄漏 | 日志/报告对 URL 中令牌打掩码 | **PASS**：`LAUNCH ... url=http://127.0.0.1:<port>/index.html?token=***`；全量字节扫描 out 目录（除已 gitignore 的 `conn-info.json`）无令牌残留 |

进程健壮性：

| 测试 | 结果 |
|---|---|
| 强杀 Edge（异常退出检出） | **PASS**：检出耗时 578ms |
| `WM_CLOSE` 优雅关闭 | **PASS**：Edge 干净退出 |
| 会话残留进程 | **PASS**：检查 3 个会话根目录，残留 0 |

---

## 4. 测试结果总览

最终一轮（全部 PASS）：

| 套件 | 结果 |
|---|---|
| 宿主 host-report | **13/13 PASS**，overall = PASS |
| 页面 netfail | **3/3 PASS** |
| 页面 restart | **4/4 PASS** |
| 页面 main | **19/19 PASS** |
| 残留 Edge 进程 | **0** |

### 4.1 断网阶段（phase1）

| 测试 | 结果与证据 |
|---|---|
| 黑洞下 WS 连接 | **PASS**：loopback 连接不受 DNS 黑洞影响 |
| 语音列表缓存 | **PASS**：断网仍枚举 321 条在线语音（与 Stage 0 结论一致，不能用列表判网） |
| 断网朗读报错 | **PASS**：`error:synthesis-failed`，638ms，明确报错**未静默假成功** |

### 4.2 重连阶段（phase3）

| 测试 | 结果与证据 |
|---|---|
| 重启后 WS 重连 | **PASS**，ping 6ms |
| 重启后语音枚举 | **PASS**：321 条在线语音仍在 |
| 重启后朗读恢复 | **PASS**：中文在线朗读 `end` 4217ms |

### 4.3 主套件（phase2，摘要）

- 连接与 RPC：WS 连接（URL 中令牌掩码）、ping 2ms、`app.info`（含宿主 pid / edgePid）、白名单拒绝 `-32601`。
- 窗口 RPC：`getState`、最小化/恢复、置顶开关、`setBounds` 精确命中 `420,260,840x580`。
- 安全探针：超大帧 `1009`、坏令牌拒绝。
- 语音：枚举 **324 = 在线 321 + 本地 3**；中文在线朗读 `end` 5116ms；英文在线朗读 `end` 3328ms。

---

## 5. 句子级调度验证（在线语音核心机制）

因在线语音 `pause()` 无效（Stage 0 结论），采用逐句 Utterance 调度：暂停 = 不提交下一句，继续 = 从下一句开始，停止 = `cancel()` + rev 递增，替换 = 新任务 cancel 旧任务且 rev 守卫拦截旧事件。四项实验全部 PASS：

| 实验 | 结果与证据 |
|---|---|
| 连续朗读 | **PASS**：8/8 句全部 start，句间隔 `avg=133ms max=143ms`（调度紧凑无卡顿） |
| 边界暂停 | **PASS**：暂停于第 0 句前（`idxAtPause=0 stoppedIdx=1`），`speaking=false`，**零新句启动** |
| 继续朗读 | **PASS**：继续后剩余 6 句全部读完（`startsAfterResume=6`） |
| 立即停止 | **PASS**：停止延迟 **1ms**，`speaking=false`，观察期无迟到启动 |
| 新文本替换 | **PASS**：旧任务 6 句启动后被取消，`staleEnds=0 staleStartsAfterB=0`（旧事件零污染），新任务 `bStarts=2` 正常接管 |

> 过程发现：`replace` 首次复测出现 `bStarts=0`（新任务首句 6 秒内零 onstart）。定位为 **Chromium speechSynthesis 已知竞态**——`cancel()` 异步生效，同 tick 立即 `speak()` 可能被连带吞掉。加固：`play()` 中 `cancel()` 后延迟 100ms 提交首句（rev 守卫仍保证旧任务不会插入），复测通过。属已授权句子级调度机制内的可靠性修复。

---

## 6. 窗口行为验证与限制（如实记录）

### 6.1 App 模式窗口形态

- **PASS**：窗口类 `Chrome_WidgetWin_1`，标题 `ClipRead Stage 0.1 — Integration Proof`，样式 `0x16CF0000`（含 `WS_CAPTION`/`WS_THICKFRAME`），**无地址栏/标签页**，即标准 App 模式独立窗口。
- 截图证据：`out/appwindow.bmp`（BitBlt 屏幕捕获，1000x760）。
- 最小化/恢复、置顶开关、`setBounds` 均正常（宿主侧 + 页面 RPC 双侧各验一次）。

### 6.2 无边框（WS_CAPTION 移除）— 受限项

宿主对 Edge 顶层窗口执行 `SetWindowLongPtr(GWL_STYLE, ~WS_CAPTION)` + `SWP_FRAMECHANGED`：

| 观测 | 结果 |
|---|---|
| 样式位 | **已清除**（`styleApplied=true`，读回确认） |
| 窗口存活 | **是**（`stillAlive=true`，标题保留） |
| 还原 | **成功**（`restored=true`） |
| 视觉效果 | **标题栏仍在**——`frameless-attempt.bmp` 与 `appwindow.bmp` 标题栏区域视觉一致（逐区域像素比对 + 放大对比确认） |

**如实结论**：仅清除样式位不足以让 Edge App 窗口视觉上去掉标题栏（Edge 窗口合成路径不按该样式位重绘）。按 Stage 0.1 指令**不使用复杂窗口注入手段掩盖此限制**；无边框/自绘标题栏作为已知限制留给后续阶段决策（是否接受原生标题栏，或另行评估窗口扩展技术）。截图证据 `out/appwindow.bmp`、`out/frameless-attempt.bmp`、`out/titlebar-compare.png`（放大对比）。

---

## 7. 剪贴板干扰与 roundTrip 对策（如实记录）

### 7.1 现象

本机存在**外部剪贴板干扰源**（无法从应用层定位其身份，三个独立实验已排除延迟渲染、`Get-Clipboard` 进程内缓存、Win32 读取路径本身——均正常）。最终一轮测试期间监控到 **17 次**外部改写（以清空为主，`vLen=0`），恰好落在逐秒轮询窗口。

### 7.2 对策：测试专用 `clipboard.roundTrip` RPC

为获得确定性，新增同一 RPC 内 **set → read 微秒级闭环**（`clipboard-utf8-roundtrip`）：

- 结果：**PASS** — `write=true readLen=22 match=true postRead=match`，中文 UTF-8 往返完整。
- 该测试不依赖"外部读取时刻剪贴板恰好是期望值"，干扰窗口被压缩到微秒级。

**如实声明**：`clipboard.roundTrip` 为**测试专用方法**，正式阶段应从 RPC 白名单移除（避免留下任意写剪贴板的通用入口）。逐秒监控 + 立即重设（`clipboard-log.txt`）作为外围防护保留。

### 7.3 过程发现：监控曾有系统性假阳性（已修复）

诊断字段（`vType/vLen/aLen`）揭示：早期轮次的"CHANGED"多为**脚本自身编码问题**——`run-tests.ps1` 无 BOM，PowerShell 5.1 按 GBK 解码时中文注释的 UTF-8 字节吞并换行，把 `$expectedClip = ...` 赋值行并入注释行，变量恒为 `$null`，导致 `$null -ne $null` 假阳性与 `PRESET ok=$null -eq $null` 假成功。

- 修复：脚本加 **UTF-8 BOM**（PS5.1 见 BOM 按 UTF-8 解析）；期望值仍独立存 `clipboard-expected.txt`。
- 修复后 `aLen=22` 正确，监控检出的清空干扰为**真实外部事件**（每次 RESET 成功，FINAL 值正确）。
- 附带收益：早期轮次页面读到的"QQ 链接"类外部值仍属真实干扰（页面期望值来自 HTML 常量，不受脚本变量影响），但需注意早期轮次的**监控统计**不可信。

---

## 8. 过程中发现并修复的问题

| 问题 | 影响 | 修复 |
|---|---|---|
| 令牌随 `LAUNCH` URL 进入 host.log / host-report | 持久化产物含明文会话令牌 | 宿主日志对令牌打掩码（`***`）；页面测试 detail 同样掩码；全量字节扫描确认 out 目录无残留（除已 gitignore 的 `conn-info.json`） |
| `.gitignore` 未排除运行期令牌文件与截图 | `conn-info.json`（明文 token）可能入库 | 增加 `stage01/out/conn-info.json`、`stage01/out/*.bmp`、`stage01/out/*.png` |
| 脚本无 BOM 导致 GBK 误读、`$expectedClip` 恒空 | 监控假阳性/假成功（第 7.3 节） | 脚本加 UTF-8 BOM |
| `cancel()` 后同 tick `speak()` 偶发吞首句 | `replace` 实验偶发 `bStarts=0` | `play()` 延迟 100ms 提交首句，复测通过 |
| `netfail.html` 原先先关窗后上报 | 断网页可能来不及上报 | 改为先 `report` 后 `window.close()` |

---

## 9. 遗留限制与下一步

1. **无边框窗口受限**（第 6.2 节）：样式位可清但视觉标题栏保留；后续阶段需决策是否接受。
2. **在线语音无 `pause()`**：句子级调度已验证稳定（`avg` 句间隔 133ms），但这是语音通道固有限制，Stage 1 正式 UI 需按此设计交互。
3. **剪贴板干扰源未定位**（应用层无法定位，如实记录）：roundTrip 为测试专用，正式阶段移除。
4. **自动播放策略**：本阶段沿用 `--autoplay-policy=no-user-gesture-required`（测试需要）；正式产品需权衡用户手势触发（Stage 0 已提示）。
5. 未做项（如实记录）：未验证多窗口/多 profile 并发；未做长文（>1920 字）句子调度压测；未测试 Edge 升级后的行为回归。

**按 Stage 0.1 指令：验证完成即停止，不进入 Stage 1，单独提交本阶段，等待审查。**
