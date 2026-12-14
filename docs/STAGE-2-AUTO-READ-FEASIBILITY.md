# Stage 2 需求 2.1 — 自动朗读可行性实验报告（Auto Read Feasibility）

状态：**完成（待放行）** · 有效运行：`run 0841310b`，14/14 PASS，宿主 exit 0
判定：**H1（sticky activation）** — 按用户冻结的判定分支：H1 → 产品可行，仅需首次引导（一次手势）。

---

## 1. 实验问题

剪贴板事件（`WM_CLIPBOARDUPDATE`，**非用户手势**）能否在真实 Edge 中触发
`speechSynthesis.speak()` 并真正开始朗读——**不使用**
`--autoplay-policy=no-user-gesture-required` 等任何特权启动参数？

## 2. 判定铁律（用户冻结，全程执行）

1. 朗读成败**只以 utterance 事件为准**（`onstart`/`onend`/`onerror`）；
   `speak()` 提交后 6 秒无任何事件记 `NO_EVENT`，不算成功。
2. `navigator.userActivation` 仅作机制探针记录，**不是许可证明**。
3. 每场景记录 `speak()` 提交次数（`speakDelta`），必须为 1（独立提交）。
4. E 场景（失焦/后台）**单独记录，不并入 H1/H2/H3 判定**。
5. 若 B 失败，则 F/C 仅作诊断数据（本轮 B 成功，不适用）。
6. B/F/C 严格测试隔离：每场景终态明确，下一场景开始前旧任务已结束；
   F 必须证明是 B 终态之后的独立 `speak()` 提交。

## 3. 实验装置

| 组件 | 说明 |
| --- | --- |
| 测试页 | `app/tests/autoplay/index.html`（非产品 UI；仅 staging 产品 `rpc.js`；裸 `speak()`；`AP-<name>` 文本前缀分派场景；`window.name` 作 reload 相位标记，无任何存储 API） |
| 驱动 | `app/tests/autoplay/run.ps1`（`Set-Clipboard` 推送唯一文本；按 `test.event` marker 推进时间线；断言 + 报告 JSON） |
| 宿主 | `clipread_host <pageRoot> <outDir> --cliptest`（`test.event`/`test.done` 白名单；`gesture-events.jsonl` 落盘；C++ 本轮零改动、无需重编） |
| 剪贴板 | 驱动进程写入（ClipRead 从不写剪贴板）；宿主 `AddClipboardFormatListener` 事件驱动监听，启动早于 Edge 拉起 |
| 人工输入 | 全程仅两次真实点击（unlock1 / unlock2），其余为自动时间线 |

**安全合规**：仅 loopback 随机端口、随机会话 token、CSP nonce、RPC 白名单；
启动参数无 `--autoplay-policy` / `--remote-debugging` / `--disable-web-security`
（宿主自证断言 + 驱动复核 `EDGE_LAUNCH` 行双保险）；未修改 `app/web/**`、
`app/host/**`、正式配置或 RPC；未加载远程脚本。

### Edge 启动参数原文（`host-stdout.txt`）

```
EDGE_LAUNCH pid=21932 args="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app="http://127.0.0.1:8934/#<fragment-stripped>" --user-data-dir="C:\Users\pdf\AppData\Local\ClipRead\EdgeProfile" --no-first-run --no-default-browser-check --disable-background-mode --window-size=1000,760 --window-position=100,100
```

## 4. 实验矩阵与结果（有效运行 `0841310b`，run 4）

| 场景 | 条件 | speak 提交 | 事件终态 | speak 时探针 | 结果 |
| --- | --- | --- | --- | --- | --- |
| A | 冷启动，零手势 | 1 | `onerror:not-allowed` | hbA=false | **拒绝 ✓ 基线有效** |
| B | 手势后 +1.46s，前台可见 | 1 | `onstart-onend` | hbA=true, iA=true, focus=true, vis=visible | **启动 ✓** |
| F | B 终态后独立第二次提交（+8.2s） | 1 | `onstart-onend` | focus=true, vis=visible | **启动 ✓** |
| C | 手势后 +60.0s | 1 | `onstart-onend` | hbA=true, iA=false | **启动 ✓（H1 关键判别点）** |
| D | 刷新后、无新手势 | 1 | `onstart-onend` | hbA=true | 启动（见 §6 发现 2） |
| E1 | **可见但失焦**（驱动 `AttachThreadInput` 抢焦点） | 1 | `onstart-onend` | **focus=false, vis=visible** | 启动 ✓（E 单列） |
| E2 | **最小化**（OS `SW_MINIMIZE`） | 1 | `onstart-onend` | **focus=false, vis=hidden** | 启动 ✓（E 单列） |

- 断言 14/14 PASS；宿主 exit 0；无残留 profile Edge 进程；
  `EDGE_LAUNCH` 行复核无 autoplay 特权参数。
- **复现性**：B/F/C 在 run 2 / run 3 / run 4 三次运行中全部 `onstart-onend`；
  其中 run 3 的 C 在失焦+被遮挡（focus=false, vis=hidden）下启动，run 4 的 C 在
  前台可见下启动——两种窗口状态均不阻断。
- 每场景 `speakDelta=1`：无重复提交，F 确为独立新 utterance（B 终态之后）。

## 5. 判定分支推演

| 分支 | 条件 | 结论 |
| --- | --- | --- |
| H3 | B 也被拒 | **不成立**（B 启动） |
| H2 | B 启动但 C（60s）被拒 → 仅 ~5s transient 窗口 | **不成立**（C 启动） |
| **H1** | B 与 C 均启动 → 激活粘滞，手势解锁页面生命周期 | **成立 ✓** |

补充边界（均有数据）：

- **不跨浏览器重启**：run 3 / run 4 均为全新 msedge 进程，A 场景仍
  `not-allowed`（hbA=false）——每次程序启动后首次朗读前需要一次手势。
- **跨 reload 存活**：见 §6 发现 2。

## 6. 附加发现（超出原矩阵，均如实记录）

1. **`window.blur()` 在本 `--app` 窗口无效**：run 3 中页面在解锁点击后 100ms
   调用 `window.blur()`，E1 speak 时 `hasFocus` 仍为 true。E1 改由驱动侧
   `AttachThreadInput + SetForegroundWindow`（240×60 holder 小窗，不完全遮挡
   Edge → 保持 vis=visible）实现失焦，run 4 验证通过。隔离测试证实该手段
   抢焦点与恢复均可靠。
2. **激活态跨 reload 存活**：run 2 中 `boot2`（刷新后 WS 连接即刻）已记录
   `hasBeenActive=true` 且窗口失焦，操作者确认刷新后**零点击**；run 3/4 复现
   （`boot2.hbA=true`）。即：同浏览器进程内，页面刷新不需要重新手势。
   原 D 场景预期（"刷新后激活重置、D 不启动"）被证伪——驱动断言相应改为
   "完整性 + 如实记录"，**判定不依赖 D**（改动发生在 run 3 之前，见 §7）。
3. **失焦/遮挡/最小化均不阻断已激活页面的朗读**：run 3 的 F/C（focus=false,
   vis=hidden）、run 4 的 E1/E2（分别 visible-unfocused / hidden）全部启动。

## 7. 装置迭代记录（透明性）

| 运行 | runId | 结果 | 问题与处置 |
| --- | --- | --- | --- |
| run 1 | `5816eb2d` | **INVALID**，不作判定 | 测试页脚本在 `<head>` 同步执行，`<body>` 未解析 → `btnUnlock` 取不到 → `showUnlock` 静默回调，解锁在 A 终态**同毫秒**自动触发，**全场零手势**。被"ordering 同毫秒"断言当场捕获。修复：`DOMContentLoaded` 后取元素；按钮缺失改为 `fatal`（绝不静默跳过手势）。证据 `evidence-run1-invalid-zero-gesture/` |
| run 2 | `87de0b90` | 部分有效 | B/F/C 首次拿到"手势后启动"数据；操作者离开，unlock2 按钮显示约 8 分钟未被点击，600s 超时（驱动内部 420s deadline + 180s 等待正好撞上 shell 600s 上限）。发现 §6.2。证据 `evidence-run2-partial/` |
| run 3 | `f4ee00cd` | 13/14 | H1 判定已成立；E1 条件失败（`window.blur()` 无效，§6.1）。D/boot2 断言在本 run 前改为"完整性 + 如实记录"（原预期被操作者确认的零点击证伪，非放宽）。证据 `evidence-run3/` |
| run 4 | `0841310b` | **14/14 PASS** | E1 改 OS 级抢焦点后条件达成。有效运行，最终证据 `evidence/` |

run 4 已知无害瑕疵：主循环在"E2 记录落盘 → 宿主 `test.done` 退出"的竞态窗口
内先退出，E2 的收尾动作（恢复窗口、关闭 holder）未执行；宿主退出时自行清理
Edge、holder 随驱动进程销毁，cleanup 断言 PASS、无残留，判定与证据不受影响。

## 8. 局限与未验证

- 单机、单 Edge 版本（159.0.4402.55）；B/F/C 有跨运行复现（3 次），A/D/E1/E2
  各 1 次有效采样。
- 5 秒 transient 窗口未逐点探测：B 在 +1.46s、C 在 +60s，已足以按冻结分支判 H1；
  窗口内中间行为不在 2.1 范围。
- 未覆盖：多显示器/远程桌面、系统睡眠恢复、Edge 升级、音频设备占用与朗读
  失败的交互（后者属朗读功能测试范围，不在本实验）。
- E1/E2 结论限定于"已激活页面"（hbA=true）；未激活状态下失焦/后台行为由 A
  基线代表（拒绝）。

## 9. 与 2.2 的关系（仅事实，不含方案设计）

按预先冻结的判定分支，H1 即"产品可行、仅需首次引导"。本实验提供的事实清单：

- 首次手势后，同页面生命周期内剪贴板触发朗读无需再手势（60s 已验证）；
- 失焦、被遮挡、最小化均不阻断；
- 页面刷新不需重新手势；浏览器重启后需要；
- 全程无特权启动参数。

2.2 交互方案设计**未获授权**，本报告不作预设。

## 10. 证据清单

| 路径 | 内容 |
| --- | --- |
| `app/tests/autoplay/evidence/gesture-events.jsonl` | run 4 原始事件（13 条，含全部探针） |
| `app/tests/autoplay/evidence/autoplay-report.json` | run 4 断言明细 + 判定 + 时序 gap |
| `app/tests/autoplay/evidence/host-stdout.txt` | `EDGE_LAUNCH` 启动参数原文 |
| `app/tests/autoplay/evidence-run2-partial/`、`evidence-run3/`、`evidence-run1-invalid-zero-gesture/` | 迭代过程原始证据 |
| `app/tests/autoplay/index.html`、`run.ps1` | 测试页与驱动（可复跑） |
| 工作区 diff | 2.1 **未改动任何产品文件**：仅新增 `app/tests/autoplay/**` 与本报告（需求 1 的 `app.js`/`app.css` 改动属另一事项，分开审查） |

复跑：`powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1`
（需人工两次点击；总时长约 3 分钟）。
