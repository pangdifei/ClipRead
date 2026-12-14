# Stage 1 部分 3 测试报告 — 剪贴板输入层

**状态：待检查点审查（未做 Git 提交，按 Stage 1 整体完成后统一提交的约定）**
**验收范围：冻结计划第 6.4 节部分 3；门标准 = 第 5 节验收 #9、#10（含实施定义 2）**
**结论：13/13 断言通过；两条不变量均以可区分形态证明（见 §5）**

---

## 1. 测试环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 专业版，build 26300（x64） |
| Microsoft Edge | 159.0.4402.55（x86：`C:\Program Files (x86)\Microsoft\Edge\`） |
| 构建工具 | VS2022 Professional（MSBuild 17.9.8），`Release` x64 |
| Node（阅读层回归） | v22.23.2 |
| 测试日期 | 2026-12-14 |
| 证据目录 | `app/tests/clip/evidence/`（已归档）；运行时 `%TEMP%\clipread-part3\` |

---

## 2. 门标准与覆盖对照

| 门标准 | 原文要点 | 本部分证据 |
|---|---|---|
| **#9 剪贴板边界** | 监听→只读→推送→内存替换；外部清空不清空阅读区；风暴取最终值；`app/` 中 `SetClipboardData`/`EmptyClipboard`/`roundTrip` 零出现 | C1（风暴取 C）、C4（空文本）、C5（外部清空）、C6（非文本）、C2/C3（占用与失败）、C7（恢复）；§8 字面量审计 0 |
| **#10 消息模型 / 实施定义 2** | RPC 响应与事件结构分离；`sync` 补状态且遵守状态所有权（页面文本唯一权威，剪贴板值不覆盖阅读状态） | C8（刷新后 `syncHasText=true, syncLen=46` 而页面文本为空）；§5 不变量 2；事件与 RPC 全程并行无互相破坏（19 个事件 + 全部 RPC 均解析成功，会话由 `test.done` 正常收尾） |

---

## 3. 方法与证据真实性

### 3.1 测试形态

- **真实 Edge App Mode**：`--app` + 独立 `--user-data-dir`，无 `--autoplay-policy`、无远程调试；页面加载产品脚本（`rpc.js` / `reader.js` / `app.js`），启动需一次**真实用户点击**。
- **外部进程扮演"其他应用"**：`tests/clip-locker.ps1` 用真实 Win32 剪贴板写入/持有/清空/文件列表，并作为独立进程运行。
- **宿主读取路径完全真实**：辅助进程不是在页面里打桩，而是让宿主真跑 `WM_CLIPBOARDUPDATE` → `clipboardReadText`（5 次 ×15ms 重试）→ 去重 → 广播。

### 3.2 为什么辅助进程放在 `app/` 之外

冻结验收 #9 要求 `app/` 内 `SetClipboardData` / `EmptyClipboard` / `roundTrip` **零出现**。辅助进程必须调用这些 Win32 API 才能扮演外部写入者，因此放在仓库 `tests/` 下；驱动脚本 `app/tests/clip/run.ps1` 只使用 `Set-Clipboard` cmdlet（不匹配上述字面量）。审计结果见 §8。

### 3.3 防止"空跑算通过"的四道措施

1. **每个 helper 动作都断言退出码**（`helperExit=0`），动作失败不会被记成 PASS（第二轮实测暴露过：动作抛异常但页面状态"没变"仍算 PASS）；
2. **每个动作解锁后补发一次真实 `WM_CLIPBOARDUPDATE`**（C2 除外，见下），确保宿主**真的执行了读取**，"文本没变"才有意义；
3. **C3 采用可区分形态**：持锁期间写入**不同**文本（LOCK-F）再注入通知；中段必须仍是旧文本（读取失败），解锁后必须变成新文本（读取成功）——"读失败"与"读成功后被去重"被彻底分开；
4. **C2 故意不在解锁后补发通知**（`after=0`）：其成功**只能**来自宿主重试跨越真实占用（25ms 锁，重试窗口约 60ms）。

---

## 4. 断言与结果（13/13 PASS）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1
# 需要真人在 Edge 窗口点击「开始自动测试」
```

| # | 断言 | 关键数据 | 结果 |
|---|---|---|---|
| 1 | boot：WS 已连 + Reader 存在 + 阅读区为空 | `connected=true, hasReader=true, text=""` | PASS |
| 2 | **C1 风暴取最终值**：A/B/C 快速复制后只保留 C，无迟到覆盖 | `gotC=true, stable=true, updates=3, lateAB=0, lateAfterC=0, orderSample=[A,B,C]` | PASS |
| 3 | **C1 事件有界**：不排队逐条回放，无无限积压 | `updates=3`（≤6），顺序样本以 `STORM-C` 结尾 | PASS |
| 4 | **C2 短暂占用**：外部进程真实持锁 25ms，宿主重试后读取成功并替换 | `got=true, prefix=LOCK-T*`；helper `during=1, after=0` | PASS |
| 5 | **C3a 持续读取失败**：持锁 4.5s，期间注入通知，5 次重试全部失败 → 不破坏当前文本 | 中段 `unchangedMid=true, prefix=LOCK-T*`；helper `during=1` | PASS |
| 6 | **C3b 同一文本在解锁后到达**：证明中段"没变"是读失败而非去重 | 最终 `prefix=LOCK-F*, eventsAfter=1`；helper `after=1` | PASS |
| 7 | **C4 空文本**：CF_UNICODETEXT 存在但长度 0 → 不替换 | `unchanged=true, eventsAfter=0` | PASS |
| 8 | **C5 外部清空**：无文本格式 → 阅读区不清空 | `unchanged=true, eventsAfter=0` | PASS |
| 9 | **C6 非文本**：仅 CF_HDROP → 不替换 | `unchanged=true, eventsAfter=0` | PASS |
| 10 | **C7 恢复**：多次失败/清空之后普通文本仍能送达 | `got=true, prefix=RECOVER*` | PASS |
| 11 | **C8 刷新不变量**：页面重建后不自动恢复阅读文本 | `text="", syncHasText=true, syncLen=46` | PASS |
| 12 | 会话正常收尾（`test.done`） | `done` 事件 | PASS |
| 13 | 清理：无残留 profile Edge 进程 | `profileEdge=0`，宿主 exit=0 | PASS |

原始事件摘录（`app/tests/clip/evidence/gesture-events.jsonl`）：

```json
{"scenario":"storm-final","gotC":true,"finalPrefix":"STORM-C 4c15","stable":true,"updates":3,"lateAfterC":0,"lateAB":0,"orderSample":["STORM-A 4c15","STORM-B 4c15","STORM-C 4c15"]}
{"scenario":"lock-transient","got":true,"prefix":"LOCK-T 4c151"}
{"scenario":"lock-fail-mid","unchangedMid":true,"prefix":"LOCK-T 4c151"}
{"scenario":"lock-fail","unchanged":false,"prefix":"LOCK-F 4c151","eventsAfter":1}
{"scenario":"empty","unchanged":true,"prefix":"LOCK-F 4c151","eventsAfter":0}
{"scenario":"clear","unchanged":true,"prefix":"LOCK-F 4c151","eventsAfter":0}
{"scenario":"nontext","unchanged":true,"prefix":"LOCK-F 4c151","eventsAfter":0}
{"scenario":"recover","got":true,"prefix":"RECOVER 4c15"}
{"scenario":"reload-probe","connected":true,"text":"","syncHasText":true,"syncLen":46}
```

---

## 5. 两条不变量（本部分的核心结论）

**不变量 1：系统剪贴板是输入来源，不是阅读状态的存储介质。**

- 空文本（C4）、外部清空（C5）、非文本（C6）、读取失败（C3a）四种情况下，页面阅读文本均**逐字节未变**，且**没有产生任何 `clipboard.changed` 事件**（`eventsAfter=0`）；
- 宿主侧对应实现：`handleClipboardUpdate` 在读取失败/空/非文本时直接 `return`，不写任何状态、不广播；
- `app/` 内 `SetClipboardData`/`EmptyClipboard` 零出现（§8），ClipRead 结构上不可能写回剪贴板。

**不变量 2：页面内存文本是阅读内容的唯一权威，Host 的重连同步不能覆盖它。**

- C8：页面刷新后 `sync` 明确报告宿主仍有剪贴板文本（`syncHasText=true, syncLen=46`），但页面阅读区为 `text=""`——**不自动恢复**（否则就是"剪贴板历史"语义，属排除项）；
- 结构证据：`app.js` 中 `__sync__` 事件处理器**只调用 `updateView()`**，没有任何给阅读文本赋值的路径；阅读文本仅由 `clipboard.changed`（输入）与用户播放动作写入；
- 未刷新重连的边界说明：在页面持续连接期间，任何更新的剪贴板内容都会以 `clipboard.changed` 到达并先一步替换文本；因此"宿主快照比页面文本更新"的可观察差异**只可能**出现在页面重建场景（C8 已覆盖）。该场景下句柄仍不覆盖，属结构性保证。

---

## 6. 关键发现：持锁方式的真实性（本轮最重要的装置修正）

**事实（本机实测）**：`OpenClipboard(IntPtr.Zero)`（NULL 所有者）**不能**阻止其他进程打开剪贴板——第二个进程 `Get-Clipboard` 14ms 成功、`OpenClipboard(NULL)` 返回 True。只有**真实窗口句柄**作为所有者时才有互斥（第二个进程 `OpenClipboard` 返回 False，错误码 5 = `ERROR_ACCESS_DENIED`）。

**影响**：最初版本的辅助进程用 `OpenClipboard(NULL)` 持锁，导致：

- C2"短暂占用"从未真正占用，读取一直成功（**假通过**）；
- C3 的注入通知在"持锁"期间被成功读取，页面提前变成新文本（本轮修正前的实测：`unchangedMid=false`）。

**修正**：辅助进程改为创建不可见 `STATIC` 窗口并以该窗口句柄持有剪贴板；持锁/注入/解锁后的通知时序显式控制。修正后 C2 与 C3a/C3b 均具备区分力（见 §3.3）。

---

## 7. 装置缺陷与修复清单

| 缺陷 | 表现 | 修复 |
|---|---|---|
| `GlobalUnlock` 的 `DllImport` 误绑 `user32.dll` | helper 全动作抛 `EntryPointNotFoundException`，页面"没变"被误判 PASS | 改绑 `kernel32.dll`；并加 `helperExit` 断言，禁止空跑 PASS |
| helper 的提示行混入返回值 | `$hx[...]` 得到 `Object[]`，`[int]` 转换抛错，检查脚本中断 | 提示行走 `Write-Host`，函数只返回退出码 |
| NULL 所有者持有剪贴板不互斥 | C2 假通过、C3 注入被读走 | 隐藏窗口句柄持锁（§6） |
| "写入 + 继续持有"无法制造读失败 | Windows 在 `SetClipboardData`/关闭的时序上使通知总在可读时被处理 | 持锁期间**主动注入** `WM_CLIPBOARDUPDATE` 到宿主的消息专用窗口（类名 `ClipReadClipListenerWnd`，与 `clipboard.cpp` 一致） |
| 解锁后没有真实通知 | 只注入一次时，失败后页面永远得不到新文本 | `denywritetext` 解锁后再补发一次通知（真实读取成功） |
| `Set-Clipboard` 偶发被瞬时占用 | 首轮风暴动作中断 | 20 次 ×100ms 退避重试（沿用部分 4 驱动） |

---

## 8. 审计与回归（最终代码状态）

| 项 | 命令 | 结果 |
|---|---|---|
| 安全层自检 | `clipread_host app\web <tmp> --selftest` | **17/17 PASS**，exit 0 |
| 部分 2 回归 | `powershell -File app\tests\part2-test.ps1` | **19/19 PASS + PS CHECKS PASS** |
| 部分 4 单元 | `node app\tests\test-reader.js` | **6/6 PASS** |
| 部分 3 集成 | `powershell -File app\tests\clip\run.ps1` | **13/13 PASS**，宿主 exit 0 |
| 审计 #9 字面量 | `app/**` 内 `SetClipboardData\|EmptyClipboard\|roundTrip` | **0** |
| 审计 #1 测试入口 | `app/**` 内 `/report` | **0** |
| 审计 #12 文本落盘 | `app/**` 内 `localStorage\|sessionStorage\|indexedDB\|document.cookie` | **0** |
| 审计 #12 录音/导出 | `app/**` 内 `MediaRecorder\|.wav\|.mp3\|WaveFile` | **0** |

---

## 9. 已知限制与未覆盖项（不阻塞 #9/#10）

1. **大文本边界**：读上限 1MB、单帧推送 48KB（`truncated:true`）未在本轮断言；属容量策略，不是状态边界。
2. **同文本去重**：宿主对相同文本不重复广播；本轮用每次运行唯一的 runId 规避，未专门断言"重复复制同一文本不产生事件"。
3. **事件序号单调性**：`clipboard.changed` 的 `seq` 单调递增未单独断言；C1 以到达顺序样本（A→B→C）与最终值为证据。
4. **读取失败的注入方式**：C3 的"重试耗尽"是通过向宿主消息窗口投递**真实** `WM_CLIPBOARDUPDATE` 触发的（宿主读取路径全真实），但触发源是测试注入而非系统通知时序；已用 C3b 的后置成功读取消除"去重"歧义。
5. **Windows 通知时序**：不同 Windows 版本可能在 `SetClipboardData` 或 `CloseClipboard` 时投递通知；本装置同时覆盖两种时序（持锁期注入 + 解锁后补发），不依赖单一假设。

---

## 10. 结论与检查点请求

- 部分 3 门标准 **#9、#10（实施定义 2）通过**：见 §4、§5。
- 未修改产品功能（本轮仅新增/修正测试装置：`tests/clip-locker.ps1`、`app/tests/clip/`）；产品侧唯一改动是此前部分 4 已审查的代码。
- 部分 2 真实手势验收的跨部分映射已归档到 `docs/STAGE-1-PART2-TEST-REPORT.md` §9，该缺口关闭。
- 未提交 Git。

请审查。放行后按你的安排进入 Stage 1 最终集成验收（14 项全量、干净构建、全量回归、进程清理、配置边界、工作区状态）。
