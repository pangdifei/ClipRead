# Stage 2.2-R2 设计 — 输入机制重新设计（设计阶段）

状态：**设计稿（第一轮），待评审；2.3 编码未授权；本文件不修改任何产品代码。**
工程基线：bug#1 修复（profile 忙检测 / 备选 profile / 启动核验 / host.log 诊断）与 bug#2 修复（UTF-8 截断）已独立验证，**R2 不重复改动这些部分**。
证据引用：`app/tests/stage22r/REPORT.md`（Stage 2.2-R，记为 [R]）、`docs/STAGE-2-AUTO-READ-FEASIBILITY.md`（2.1，记为 [H1]）、`docs/STAGE-2-AUTO-READ-DESIGN.md`（需求 2.2，记为 [AR]）。

---

## 0. 决策摘要（TL;DR）

| # | 问题 | 设计结论 |
|---|---|---|
| 1 | 输入机制 | 取消持续剪贴板监听；新增显式导入（按钮 + 热键）→ 页面发 `clip.read` RPC → Host 原生读 `CF_UNICODETEXT` → 经 WS 以 `clipboard.changed` **事件**下发文本（RPC 响应只带状态，不带文本） |
| 2 | 文本编辑区 | `<pre>` 改为可编辑 `<textarea>`；页面内存 `state.text` 仍是唯一权威；**导入替换文本，编辑不中断在飞朗读**（朗读继续旧快照，下次 Read 生效） |
| 3 | 多实例/多 Tab | Host(1) → Edge 实例(1) → Tab(N)；新增 **TTS Owner Lease**（按 WS 连接持有）：手动 Read 可抢占、自动朗读只礼让；断连即撤销；多 Host 进程间天然隔离（[R] F4） |
| 4 | 手势激活 | 保留 DORMANT/AWAKE + 事件最终权威；热键 keydown 本身是可信手势（与激活协同）；刷新/新 Tab/重启状态逐项定义（§7） |
| 5 | 朗读控制 | 在线语音 pause = **native pause 验证失败 → cancel + 句级断点重读**；替换/Stop/切音色行为表化（§8） |
| 6 | 错误与连接状态 | 三通道分离：**连接通道**（已连接/连接中/已断开）· **导入通道**（成功/空/非文本/占用/截断/未连接）· **朗读通道**（readerState + errorBar）；禁止互相冒充（§9） |
| 7 | 热键作用域 | **采用"仅 ClipRead 窗口聚焦时生效"**（页面 keydown），分析与升级路径见 §17 |

---

## 1. 范围与硬边界（本设计必须全部满足）

| # | 边界（用户冻结） | 本设计落实 |
|---|---|---|
| B1 | 快捷键**不模拟 Ctrl+V** | 无 `SendInput`/`keybd_event`/合成按键；Host 直接 `OpenClipboard → GetClipboardData(CF_UNICODETEXT)`（§4.3） |
| B2 | **不调用 `navigator.clipboard`** | 页面零调用；文本只经 WS 事件进入（静态审计 T28） |
| B3 | **不写入系统剪贴板** | 剪贴板只读铁律不变；`SetClipboardData` 零出现（T28） |
| B4 | **不持久化阅读文本** | `localStorage` 零出现；config 无文本字段；刷新后文本为空（sync 不恢复） |
| B5 | **自动朗读默认关闭** | 沿用 [AR] `timelyVoice=false` 严格恢复，R2 不改默认值 |
| B6 | **UI 与输入机制暂不实施** | 本文档只出设计；所有产品改动列入 §15，待 2.3 授权 |
| B7 | **不修改 Stage 1 冻结区** | `stage0/`、`stage01/`、tag `v0.1-stage1-freeze` 零触碰；对既有冻结**条款**的修订申请集中于 §12，须评审批准后才在 2.3 生效 |

三个核心操作（用户定义）：**导入剪贴板 / 手动编辑 / Read+Stop**——全部围绕"随时把一段文本交给高质量语音引擎阅读"这一产品核心价值；剪贴板只是最方便的入口，不是架构中心。

---

## 2. 现状锚点（代码事实，均为当前工作树）

| 关注点 | 现状 | 位置 |
|---|---|---|
| 持续剪贴板监听 | `AddClipboardFormatListener` + 后台消息线程，`WM_CLIPBOARDUPDATE` 即广播 | `app/host/clipboard.cpp`（`clipWorker`/`handleClipboardUpdate`） |
| 文本显示 | `<pre id="requestText">` 只读展示，`textContent` 赋值 | `app/web/index.html`、`app/web/js/app.js:updateView` |
| 文本替换 | `clipboard.changed` 事件 → `state.text` 覆盖 + `reader.setText()`（内部 stop） | `app/js/app.js` L639-652 |
| RPC 白名单 | `ping / app.info / sync / config.get / config.set`（+ testMode 两个） | `app/host/rpc.cpp:kWhitelist` |
| 连接状态显示 | `connText` 仅二值：已连接/未连接；WS 三态被压成布尔 | `app/js/app.js` L216、`app/js/rpc.js:State` |
| 错误显示 | `errorBar` 单条，朗读错误与连接问题共用区域 | `app/js/app.js` L226-233 |
| pause/resume | 直接 `speech.speak/pause/resume`；在线语音 `pause()` 无效（[R] F5） | `app/web/js/reader.js:pause/resume` |
| 激活态 | `DORMANT/AWAKE` + `pendingRead(revision)` + 手势优先级 | `app/js/app.js`（[AR] §3-4） |
| WS 连接表 | `std::vector<SOCKET> wsClients`，无连接身份概念 | `app/host/server.cpp:ServerState` |
| 配置 | `voiceURI/rate/timelyVoice/uiLang/window`，无文本字段 | `app/host/config.hpp` |

---

## 3. 总体架构

```
┌────────────── 用户日常 Edge（不动） ──────────────┐
│  复制文本 / 其他应用                             │
└──────────────────────┬───────────────────────────┘
                       │ 用户显式触发（按钮 / 热键）
                       ▼
┌── ClipRead 页面（Edge 实例内 Tab） ──────────────┐
│  textarea（唯一权威 state.text）                 │
│  导入按钮 + 热键(keydown) ──► clip.read RPC ────┐│
│  Read/Stop ──► lease.acquire/release ──────────┐││
└────────────────────────────────────────────────┼┼┘
                       WS（127.0.0.1 + token）    ││
                       ▼                          ││
┌── clipread_host.exe ────────────────────────────┴┴─┐
│  rpc 白名单：ping/app.info/sync/config.*/clip.read  │
│              /lease.acquire/lease.release           │
│  剪贴板：仅按需读取（无监听线程）                    │
│  Lease 表：connId → holder（断连即撤销）             │
│  事件：clipboard.changed / lease.changed            │
└──────────────────────┬────────────────────────────┘
                       │ CreateProcess（既有托管，不动）
                       ▼
              Edge 实例（独立 profile）
```

原则：
1. **文本流单向**：剪贴板 → Host（按需读）→ WS 事件 → 页面内存。页面永不反向写。
2. **控制流双向但白名单封闭**：页面→Host 只有 RPC 请求；Host→页面只有 RPC 响应 + 事件。
3. **朗读权唯一**：同一 Edge 实例内同一时刻只有一个 Tab 持有 TTS Owner Lease。
4. **Host 不参与句子级调度**（Stage 1 冻结不变）；Lease 只管"谁能开口"，不管"说什么、说到哪"。

---

## 4. 输入机制设计

### 4.1 触发方式（问题 1）

| 触发 | 行为 |
|---|---|
| 页面「导入剪贴板」按钮 click | 发 `clip.read` RPC |
| 热键 keydown（默认 `Ctrl+Shift+V`，§17 作用域=窗口聚焦） | 发 `clip.read` RPC（与按钮完全同路） |
| 持续监听 | **删除**：`clipboardStart()` 不再创建监听窗口（保留函数签名以最小化 main.cpp 改动，内部改为 no-op 或移除调用，§15） |

### 4.2 RPC/事件契约（问题 1 + 6 的导入通道）

**新增 RPC `clip.read`**（入白名单）：

```
请求：{ id, method: "clip.read", params: {} }
成功响应：{ id, result: { ok: true, seq, length, truncated } }
失败响应：{ id, result: { ok: false, reason: "empty"|"non-text"|"busy"|"disconnected-clipboard" } }
```

- 响应**只带状态，不带文本**；文本随后以 `clipboard.changed` **事件**（既有契约：`{event, seq, data:{text,length,preview,truncated}}`）广播。理由：
  - 保持"文本只经事件进入页面"的单一路径（Stage 1 消息模型不变）；
  - 多 Tab 场景下所有页面文本一致（Lease 只管朗读权，不管文本）；
  - 事件可携带 `seq`，页面去重与 revision 语义照旧。
- 页面在 `clip.read` 响应 `ok:true` 后**不自行读取任何剪贴板 API**，只等待事件；若 `truncated=true`，导入通道显示"文本过长，已截断"（§9）。
- `reason` 枚举映射到导入通道文案（§9.2），不进 errorBar。

**删除**：`WM_CLIPBOARDUPDATE` → `handleClipboardUpdate()` 的自动广播路径。

### 4.3 Host 读取实现（硬边界 B1/B3）

复用既有 `clipboardReadText()`（`OpenClipboard → IsClipboardFormatAvailable(CF_UNICODETEXT) → GetClipboardData → WideCharToMultiByte`，5 次重试 + 1MB 上限 + UTF-8 安全截断 48KB），零合成按键、零写入。差异仅在调用点：由 RPC 处理器按需调用，而非监听线程。

### 4.4 与既有铁律的关系

| 铁律（Stage 1 冻结） | 本设计 |
|---|---|
| 剪贴板只读 | 不变（B1/B3） |
| 内存权威：页面文本唯一 | 不变；textarea 只是同一内存的可编辑视图（§5） |
| 失败容错：空/非文本/占用不动作 | 保留"不清空阅读区"；**新增**：显式触发的失败要在导入通道可见反馈（§9.2）——触发是用户主动行为，静默失败不可接受。此为对铁律 3 的**补充而非违反**（修订申请见 §12-C） |
| 连续相同文本去重 | 保留 Host 侧 `clipText` 相同即不广播（`handleClipboardUpdate` 的去重逻辑移植到 `clip.read` 处理器） |

---

## 5. 文本编辑区设计（问题 2）

### 5.1 结构

```
┌ 当前阅读文本（页面内存，唯一权威）──────────────┐
│ <textarea id="requestText">（可编辑、可滚动）    │
│ 顶部右侧：[导入剪贴板] 按钮                      │
└──────────────────────────────────────────────┘
```

- `<pre>` → `<textarea>`（原生编辑、选择、滚动；不引入 contenteditable 的光标/undo 复杂度）。
- **单一状态源**：`state.text`；textarea 是其视图 + 编辑入口。两条更新路径汇聚同一状态：

| 路径 | 更新动作 | textRevision | 在飞朗读 |
|---|---|---|---|
| 导入（`clipboard.changed` 事件到达） | `state.text = data.text`，textarea.value 同步 | **+1** | **立即替换**（`reader.setText()` 内部 stop → 若 ON 按 [AR] 自动起播） |
| 手动编辑（textarea `input` 事件） | `state.text = textarea.value` | **+1** | **不中断**：朗读继续旧句快照；下次 Read/替换时生效 |

- 编辑**不触发自动朗读**（[AR] 自动路径只由"新文本到达"驱动；编辑是人的持续输入，逐键起播不可接受）。编辑后自动朗读的下一次触发仍是下一次导入。
- 编辑后 `textRevision++` 的意义：使旧 `pendingRead(revision)` 失配 → 待唤醒期间编辑过的文本，唤醒补读读取的是**当前** `state.text`（[AR] §4.2 本来就要求 revision 相等才补读，语义自然兼容）。
- 空文本编辑到空：`btnPlay` 禁用（既有逻辑 `!state.text`），朗读通道无动作。

### 5.2 快捷键与编辑焦点

热键在 textarea 聚焦时**仍然生效**（Ctrl+Shift+V 不是浏览器/系统在本页面内的保留组合；若未来换键需重新评估）。导入会整体替换 textarea 内容——这是"导入"的既定语义（替换式），用户正在编辑时按导入 = 明确选择放弃当前编辑，导入通道同时给出"已导入 N 字"反馈。

---

## 6. 多实例与多 Tab + TTS Owner Lease（问题 3）

### 6.1 拓扑事实（[R] 证据）

| 层 | 数量与关系 | 证据 |
|---|---|---|
| Host 进程 | 每实例 1 个；**多 Host 进程互相隔离**（各自 Edge、各自端口） | [R] F4：两进程并发朗读互不干扰 |
| Edge 实例 | 每 Host 1 个（bug#1 修复后备选 profile 亦然） | 既有托管 |
| Tab | 每实例 1..N（正常 1 个；孤儿 Tab、手工新开为异常态） | [R] E：同实例双 Tab 互踩且不稳定 |
| TTS 引擎 | **按 Edge 进程共享、抢占式互斥**，`speaking` 分不清说话者 | [R] F2/F6 |

结论：Lease 只需在**单 Host 进程内**仲裁；跨 Host 无需协调。

### 6.2 Lease 协议

**新增 RPC `lease.acquire` / `lease.release`**（入白名单）+ **新增事件 `lease.changed`**。

```
lease.acquire 请求：{ params: { priority: "manual" | "auto" } }
响应：{ result: { held: true } }                       ← 获得
     { result: { held: false, owner: <connId|null> } } ← 被拒（auto 礼让时）
lease.release：{ params: {} } → { result: { ok: true } }（幂等，非持有者调用也 ok）
lease.changed 事件：{ data: { owner: <connId|null> } }  ← 广播给全部连接
```

Host 侧状态：`std::optional<uint64_t> leaseHolder`（connId），规则：

| 规则 | 行为 |
|---|---|
| 首个 acquire（无主） | 授予 |
| `priority:"manual"`（用户点 Read） | **抢占**：撤销原持有者 → 授予 → 广播 `lease.changed` |
| `priority:"auto"`（自动朗读路径） | 原持有者存在 → **拒绝**（`held:false`），页面按 [AR] pendingRead 语义挂起/跳过本次自动起播 |
| 持有者 WS 断连（`wsUnregister`） | **立即撤销** + 广播（覆盖孤儿 Tab 消失场景） |
| 持有者 `lease.release` | 撤销 + 广播 |
| 连接收到自己不再是 owner 的 `lease.changed` | 页面**立即 cancel 当前朗读**（[R] §6.5 让位），状态回 idle |
| 持有者 reload | 断连→撤销→重连后需重新 acquire（与"刷新后需重新手势"无关，是独立状态） |

### 6.3 页面侧接入点

| 路径 | 动作 |
|---|---|
| 手动 Read（`startRead("manual")`） | `lease.acquire{manual}` → `held:true` 才 `reader.play()`；`held:false`（理论上 manual 必得）→ 朗读通道提示"另一页面正在朗读" |
| 自动朗读（`startRead("auto")`） | `lease.acquire{auto}` → 拒绝时**不报错**，记 `pendingRead`（[AR] 机制复用），等 `lease.changed` 到自己后补读 |
| Stop / 朗读自然结束 / error | `lease.release()`（幂等；idle 不必持约，减少孤儿占用窗口） |
| `lease.changed` owner≠self 且自己在读 | `reader.stop()` + 朗读通道提示"朗读权已移交另一页面" |

**不做**"全局语音空闲检测"（[R] F6：Web API 无法归因）；Lease 是唯一仲裁。

---

## 7. 手势激活状态定义（问题 4）

沿用 [AR] §3 的 DORMANT/AWAKE + "utterance 事件最终权威"，补充状态在各生命周期事件下的**明确定义表**：

| 事件 | 激活态变化 | 依据 |
|---|---|---|
| 新 Tab 首次加载 | `DORMANT`（`hasBeenActive=false`） | [R] F0：激活不跨 Tab |
| Tab 内任意真实点击 | → `AWAKE`（粘滞，跨分钟、跨失焦） | [R] F0、[H1] C |
| 热键 keydown（Ctrl+Shift+V） | **→ `AWAKE`**（keydown 是可信用户手势，`hasBeenActive` 置位）；设计上不依赖此点——若浏览器策略变化，`not-allowed` 事件仍走降级 | HTML 激活模型；[H1] 判定铁律 2 |
| **刷新（reload，同浏览器进程）** | **保持 `AWAKE`**（[H1] §6.2 三次复现：刷新后零点击即放行） | [H1] |
| Edge/浏览器**重启**（新进程） | `DORMANT`（每次启动首次朗读前需一次手势） | [H1] §5、[R] F0 |
| WS 断线重连（非 reload） | 激活态**不变**（页面未重载）；重连不触发朗读 | [AR] R4/冻结规则 7 |
| utterance `onerror:not-allowed` | → `DORMANT`（事件最终权威，可覆盖探针） | [AR] §3 |
| utterance `onstart` | → `AWAKE` | [AR] §3 |
| Tab 被 Edge discard 后恢复 | 视同新加载 → `DORMANT`（保守取向；恢复后首次朗读若 not-allowed 自然降级） | [R] §6.1 提示项 |

界面义务（沿用 [AR] D3/D5）：`DORMANT` 且 `timelyVoice=true` 时显示"点击页面任意处启用自动朗读"独立提示；提示清除时机不变（转 AWAKE / onstart）。

**刷新后的完整状态矩阵**（用户要求逐项定义）：

| 状态 | 刷新后 | 新 Tab | 重启后 |
|---|---|---|---|
| 阅读文本 | **空**（B4：不持久化、sync 不恢复） | 空 | 空 |
| 激活态 | AWAKE（同进程） | DORMANT | DORMANT |
| Lease | 释放（断连撤销），需重新 acquire | 无 | 无 |
| timelyVoice/音色/语速/uiLang | config 恢复 | config 恢复 | config 恢复 |
| pendingRead | 清空 | 无 | 无 |
| 连接状态 | 重连 → 已连接 | 新连接 → 已连接 | 重新启动 → 已连接 |

---

## 8. 朗读控制设计（问题 5）

### 8.1 pause/resume：按语音能力分流（[R] F5）

`pause()` 对在线语音无效（`paused` 恒 false、无 `onpause`，偶发延迟 `interrupted`）。Reader 改为**能力验证式暂停**：

```
pause():
  1. 若在 100ms 首句排队窗口 → 沿用既有逻辑（取消排队 → PAUSED）
  2. 调 speechSynthesis.pause()
  3. 200ms 后验证 speechSynthesis.paused：
     a. true（本地语音）        → 保持 native 暂停路径，state=PAUSED
     b. false（在线语音）       → 记录断点 idx=currentIndex → cancel()
                                  → state=PAUSED，记录 pauseMode="breakpoint"
resume():
  pauseMode="native"     → speechSynthesis.resume()（既有路径）
  pauseMode="breakpoint" → 从句 idx 起 speakSentence(rev, idx)（重读当前句，
                            沿用 cancel 后 100ms 延迟提交约定）
```

- 断点粒度 = **句级**（reader 架构本就按句调度；`onboundary` 字符级断点列为未来增强，不在本期）。
- 验证窗口 200ms 是设计值，2.3 实测后可调；验证期间状态显示"暂停中"，不产生中间态闪烁。
- 不依赖 `onpause` 事件（[R]：在线语音根本不产生）。

### 8.2 行为矩阵（替换 / Stop / 切音色 / 编辑）

| 当前状态 \ 动作 | 导入新文本 | 手动编辑 | Stop | 切换音色 | 暂停→继续 |
|---|---|---|---|---|---|
| idle | 替换文本；ON→自动起播，OFF→仅更新 | 更新文本（不朗读） | 无动作（清 pendingRead） | 仅更新选择 | 无动作 |
| playing | **立即 cancel 旧任务** → 替换 → ON→起播新文本（[AR] 规则 2） | **不中断**；`textRevision++`；朗读继续旧句快照 | cancel + 清队列 → idle；清 pendingRead | 沿用 [AR] R1：中断当前句，从当前句起新音色续播，旧回调记 stale | — |
| paused | 同 playing（先 resume 语义取消再替换） | 不中断断点；`textRevision++` | cancel → idle | 待机态切音色，继续时生效 | — |
| error | 替换 + 重置 error | 更新文本 | 无动作 | 更新选择 | — |

补充规则：
- **编辑不中断朗读**是本设计的明确决策：文本是人的持续输入，逐键 cancel 会把"改一个错字"变成"朗读重启"。朗读快照与权威文本的差异在**下次 Read 或下次导入**时收敛（Read 前 `reader.setText(state.text)` 保证读到最新）。
- 朗读中 Read（重新点击）= 从头读**当前**权威文本（含编辑）：`setText` → `play`。
- 在线语音偶发 `synthesis-failed`（[R] E run2）：**同句自动重试 1 次**（2s 退避），再失败才进 error 通道；重试受 Lease 约束不变。

### 8.3 暂停中的导入/编辑

暂停态收到导入 → 按"playing 行"处理（替换 + 断点作废）；编辑 → 断点保留但 `textRevision++`，继续时若 `pauseMode="breakpoint"` 则断点 idx 对**旧句快照**仍有效（编辑不重切句子，见 §5.1），下次 Read 才用新文本。

---

## 9. 错误与连接状态：三通道分离（问题 6）

现状问题：`connText` 二值"未连接"吞掉了 WS 三态；`errorBar` 是唯一错误出口，语音服务错误与 Host 连接错误混在一起。设计为**三个独立展示区，互不冒充**：

### 9.1 通道定义

| 通道 | 数据源 | 状态集 | 展示 |
|---|---|---|---|
| **A 连接**（Host/WS） | `ClipRPC.State` 三态 | `已连接 / 连接中… / 已断开（重试中）` | 状态行 `connText`（保留位置，扩为三态文案） |
| **B 导入**（剪贴板） | `clip.read` 响应 + `clipboard.changed` 事件到达 | `成功(已导入 N 字) / 剪贴板为空 / 非纯文本 / 剪贴板被占用 / 已截断(N 字) / 导入失败(未连接)` | 导入按钮旁**专用反馈行**（瞬时提示，成功 2s 消失，错误保留至下次导入） |
| **C 朗读**（TTS） | `readerState` + utterance error + Lease | `待机/朗读中/已暂停/错误(细分: 网络/权限/被中断/被让位/重试中)` | 状态行 `stateText` + `errorBar`（只属于朗读） |

### 9.2 关键裁定

1. **"未连接"只描述通道 A**。TTS 网络错误（`synthesis-failed`）→ 朗读通道"网络错误，点击朗读重试"，**绝不**显示为"未连接"。
2. WS 断开期间点导入 → 通道 B 显示"导入失败：未连接 Host"，同时通道 A 显示"已断开（重试中）"——两处各司其职，允许同时出现。
3. 导入失败（空/非文本/占用）→ **只动通道 B**，不清空阅读区（铁律 3）、不动 errorBar。
4. Lease 被抢/被让位 → 朗读通道"朗读权已移交另一页面"（这是朗读事件，不是连接事件）。
5. `timelyVoice` 提示（[AR] D3）、音色提示（[AR] D5）各自独立元素，生命周期不与三通道混用（沿用既有裁定）。

### 9.3 文案表（中英双语，与既有 STRINGS 同表管理）

| key | zh | en |
|---|---|---|
| connOn / connConnecting / connOff | 已连接 / 连接中… / 已断开（重试中） | Connected / Connecting… / Disconnected (retrying) |
| impOk | 已导入 {n} 字 | Imported {n} chars |
| impEmpty | 剪贴板为空，未导入 | Clipboard is empty — nothing imported |
| impNonText | 剪贴板不是纯文本，未导入 | Clipboard is not plain text — nothing imported |
| impBusy | 剪贴板被占用，请重试 | Clipboard busy — try again |
| impTruncated | 文本过长，已截断导入 | Text too long — imported truncated |
| impNoConn | 导入失败：未连接 Host | Import failed: not connected to Host |
| errLeaseLost | 朗读权已移交另一页面 | Reading rights passed to another page |
| errLeaseBusy | 另一页面正在朗读 | Another page is reading |
| errRetry | 语音服务暂态失败，重试中… | Transient speech failure, retrying… |

---

## 10. 状态转换表

### 10.1 页面整体状态（正交四维 + 派生显示）

```
维度1 连接 A:  DISCONNECTED ─open→ CONNECTING ─open→ CONNECTED
               CONNECTED ─close→ DISCONNECTED（1.5s 重试，既有）
维度2 文本 T:  EMPTY ⇄ LOADED（导入/编辑置 LOADED；刷新回 EMPTY）
维度3 朗读 R:  idle ⇄ playing ⇄ paused；playing/paused → error
维度4 激活 G:  DORMANT ⇄ AWAKE（§7 表）
维度5 Lease L: none ⇄ held(self) ⇄ held(other)
```

### 10.2 朗读状态机（含 Lease 与新 pause 路径）

| 从 | 事件 | 到 | 附带动作 |
|---|---|---|---|
| idle | Read（有文本，`acquire{manual}` 获准） | playing | `setText(当前权威文本)` → `play()` |
| idle | Read（`acquire` 被拒，仅 auto 可能） | idle | 通道 B/C 提示"另一页面正在朗读"；记 pendingRead |
| idle | 导入（ON、AWAKE、acquire{auto} 获准） | playing | 替换后自动起播（[AR]） |
| idle | 导入（ON、DORMANT） | idle | 尝试 → `not-allowed` → 终止清队列 → pendingRead + 提示（[AR] §4.3） |
| idle | 导入（OFF） | idle | 仅替换文本 |
| playing | Stop | idle | cancel + 清队列 + `release` + 清 pendingRead |
| playing | 自然读完（末句 onend） | idle | `release` |
| playing | pause（native 验证 true） | paused(native) | `speech.pause()` |
| playing | pause（native 验证 false） | paused(breakpoint) | 记 idx → `cancel()` |
| paused | resume(native) | playing | `speech.resume()` |
| paused | resume(breakpoint) | playing | 100ms 后 `speakSentence(rev, idx)` |
| paused | Stop / 导入新文本 | idle（导入且 ON→playing） | cancel + `release` |
| playing/paused | `lease.changed` owner≠self | idle | `stop()` + 通道 C"朗读权已移交" |
| playing | `onerror:synthesis-failed` | playing（重试） | 同句 2s 后重试 1 次；再失败 → error |
| playing | `onerror:not-allowed` | error→按 [AR] 降级 | 终止清队列 → DORMANT + pendingRead |
| playing | `onerror:network/其他` | error | 通道 C 细分文案；`release` |
| error | Read | playing | 重新 acquire → play |
| 任意 | WS 断连（自己是 holder） | idle | Host 侧撤销 Lease；页面 cancel |

### 10.3 导入通道状态机

```
idle ─按钮/热键→ requesting ─ok:true→ 事件到达→ done(成功提示, 2s 回 idle)
                      └─ok:false(reason)→ failed(对应文案, 保持到下次导入)
                      └─超时/断连→ failed(未连接)
done/failed ─新触发→ requesting（覆盖显示）
```

---

## 11. 关键时序图

### 11.1 正常导入 + 手动朗读（OFF，默认）

```
用户            页面                 Host                 Edge TTS
 │ 复制文本      │                    │                     │
 │ 按 Ctrl+Shift+V                    │                     │
 │──keydown───→│ clip.read RPC       │                     │
 │              │───────────────────→│ OpenClipboard       │
 │              │                    │ GetClipboardData    │
 │              │                    │ (CF_UNICODETEXT)    │
 │              │←─{ok:true,seq,len}─│ 更新 clipText/seq    │
 │              │←─clipboard.changed 事件(text,seq)──│      │
 │ textarea←──│ state.text=…, rev++ │                     │
 │ 通道B"已导入 N 字"                  │                     │
 │ 点击「朗读」 │ lease.acquire{manual}│                     │
 │              │───────────────────→│ holder=conn1 → {held:true}
 │              │ reader.play() ─────────────────────────→ onstart
 │              │←──────────────────────────────────── onend/idle
 │              │ lease.release       │                     │
 │              │───────────────────→│ holder=null         │
```

### 11.2 双 Tab 抢占（[R] E 场景的产品化）

```
Tab1(持有者,朗读中)     页面               Host                Tab2
 │ playing              │                  │                    │ 用户点「朗读」
 │                      │                  │←─lease.acquire{manual}
 │←─lease.changed{owner=conn2}──│──────────│                    │
 │ stop()+提示"已移交"   │                  │──{held:true}──────→│
 │ (cancel 完成,静默)    │                  │                    │ reader.play()
 │                      │                  │←─lease.acquire{auto}（若 Tab2 自动路径）
 │                      │                  │──{held:false}─────→│ pendingRead 挂起
```

### 11.3 在线语音暂停/断点续读

```
页面                    speechSynthesis        备注
 │ pause()               │                     │ state→PAUSED(暂)
 │ speech.pause() ──────→│                     │
 │ 200ms 后 paused? ────→│ false（在线）        │ [R] F5 实测
 │ 记 idx=3, cancel() ──→│ cancel 生效          │ pauseMode=breakpoint
 │ ……用户点继续……        │                     │
 │ resume():100ms 延迟 → speak(sentence[3]) ──→│ onstart → 续读
```

### 11.4 WS 断线重连（冻结规则 7：不重读）

```
页面                Host                 说明
 │←─WS close         │                   │ 通道A→"已断开（重试中）"
 │ (若是holder)      │ 撤销Lease+广播     │ 孤儿场景：他页获权
 │ 1.5s 重连 ───────→│                   │ 通道A→"连接中…"→"已连接"
 │ sync ───────────→│ 只回报信息          │ 页面：不覆盖 state.text、不触发朗读
 │ (pendingRead 保留) │                   │ 激活态不变（页面未重载）
```

### 11.5 冷启动自动朗读（DORMANT 降级，[AR] §4.3）

```
用户按热键(新Tab,零点击)  页面              Host
 │──keydown──→│ 激活→AWAKE(顺带)        │
 │             │ clip.read ────────────→│ 读取
 │             │←─事件: 新文本           │
 │             │ ON→acquire{auto}→{held:true}
 │             │ reader.play() → not-allowed（若手势未生效）
 │             │ 终止清队列→DORMANT+pendingRead(提示,不报错)
 │ 点击页面任意处│ 激活→AWAKE → 补读 pendingRead → onstart
```

---

## 12. RPC / 事件变化清单

### 12.1 变更总表

| 类型 | 名称 | 变更 | 位置 |
|---|---|---|---|
| RPC+ | `clip.read` | **新增**（params 空；响应状态不带文本） | `rpc.cpp` 白名单 + 分发 |
| RPC+ | `lease.acquire` | **新增**（`{priority}`；响应 `{held, owner?}`） | 同上 |
| RPC+ | `lease.release` | **新增**（幂等） | 同上 |
| RPC~ | `sync` | **扩展**：返回 `{..., lease:{owner, self}}` 供重连后对账；**仍不带文本**（状态所有权规则不变） | `rpc.cpp` |
| RPC~ | `config.get/set` | **扩展**：`hotkey`（字符串，默认 `"ctrl+shift+v"`，仅存偏好非内容）——若评审认为热键固定即可，此项降级为不改 | `rpc.cpp`、`config.*` |
| 事件~ | `clipboard.changed` | **语义变化**：由"监听自动广播"改为"clip.read 成功后的按需广播"；**载荷契约不变** | `clipboard.cpp` → `rpc.cpp` |
| 事件+ | `lease.changed` | **新增** `{owner}` 广播 | `server.cpp` |
| 删除 | `WM_CLIPBOARDUPDATE` 自动路径 | `clipWorker` 消息循环 + `handleClipboardUpdate` 移除；`clipboardReadText` 保留 | `clipboard.cpp` |
| 不变 | `ping/app.info/config.*` 主体、消息模型、白名单封闭性、testMode 两个方法 | — | — |

白名单净增 3 个方法（5→8），仍在"固定白名单、无剪贴板回写、无执行类方法"的 Stage 1 审计框架内。

### 12.2 对既有冻结条款的修订申请（B7：须评审批准，未批准不实施）

| # | 原条款 | 申请修订为 | 理由 |
|---|---|---|---|
| A | Stage 1 消息模型/产品 RPC 注释："剪贴板**只经事件推送**进入页面" | "文本只经**事件**进入页面不变；新增 `clip.read` 为**触发器**（读取请求），其响应只含状态" | 消息模型的实质（文本单向、事件载荷）保持；触发从"自动"变"显式"是本需求核心 |
| B | [AR] "无新 RPC 方法"（2.2 附加约束） | 2.3 起新增 `clip.read`/`lease.acquire`/`lease.release` | [R] 实验证明 Lease 必须走 Host/WS（F6）；显式导入必须有触发通道 |
| C | 铁律 3："失败……不动作……不触发错误" | "失败不清空阅读区、不改朗读状态**不变**；新增导入通道的**可见反馈**（非 errorBar）" | 显式用户动作失败必须可见（§9.2-3） |
| D | 需求 2 冻结规则 4"连续相同文本不重复朗读" | 不变；Host 去重从监听路径移植到 `clip.read` 路径 | 语义保持 |
| E | `main.cpp` 调用 `clipboardStart()`（持续监听是产品行为） | 产品模式不再启动监听；`--cliptest` 测试模式**保留监听**（既有 Stage 1 part3 测试依赖） | 测试与产品路径分离，测试代码不改（B7） |

---

## 13. 异常场景矩阵

| # | 场景 | 期望行为 | 通道反馈 |
|---|---|---|---|
| E1 | 剪贴板为空时导入 | 不改 `state.text`、不动朗读 | B: "剪贴板为空" |
| E2 | 剪贴板是图片/文件 | 同上 | B: "不是纯文本" |
| E3 | 剪贴板被其他进程短暂占用 | 读取 5 次重试（既有）；仍失败则放弃 | B: "被占用，请重试" |
| E4 | 文本 >48KB | UTF-8 安全截断导入（既有截断逻辑） | B: "已截断"；朗读读截断文本 |
| E5 | 连续两次导入相同文本 | 第二次 Host 去重不广播 | B: 第二次仍显示"已导入 N 字"（触发反馈）但文本/revision 不变、不重复朗读 |
| E6 | WS 断开时按热键 | `clip.read` 发不出（rpc.js 拒绝） | A: "已断开" + B: "导入失败：未连接" |
| E7 | 导入到达时正在朗读 | cancel 旧 → 替换 → ON 起新文本 | C: 状态正常流转 |
| E8 | 导入到达时 DORMANT + ON | 尝试→not-allowed→终止清队列→pendingRead | C 无报错 + [AR] 提示 |
| E9 | Tab2 自动朗读 vs Tab1 持约 | acquire{auto} 被拒，不打断 Tab1 | C: 无（静默挂起 pendingRead） |
| E10 | Tab1 朗读中被 Tab2 手动抢占 | Tab1 立即 cancel，静默让位 | C(Tab1): "朗读权已移交" |
| E11 | 持有者 Tab 被关闭/崩溃 | Host 断连撤销 Lease | 他页 `lease.changed`；无孤儿占位 |
| E12 | 持有者刷新 | 同 E11（断连撤销）；重连后需重新 acquire | 无残留 |
| E13 | 在线语音 pause | cancel+断点（§8.1），不依赖 `onpause` | C: "已暂停" |
| E14 | 在线语音 `synthesis-failed` 瞬态 | 同句 2s 重试 1 次，再失败才 error | C: "重试中…"→若失败"网络错误" |
| E15 | 朗读中手动编辑 | 不中断；rev++；下次 Read 收敛 | 无反馈（正常编辑） |
| E16 | 编辑到空文本后点 Read | 不动作 | 按钮已禁用 |
| E17 | 热键与其他应用冲突 | 窗口聚焦作用域（§17）：他处按下无效果、不被 ClipRead 吞键 | 无 |
| E18 | 热键在 textarea 内按下 | 照常导入（整体替换是导入语义） | B: "已导入 N 字" |
| E19 | 重连后 `sync` 带 lease 信息 | 页面对账：self 非 owner 且在读 → stop | C 若需："朗读权已移交" |
| E20 | 双 Host 进程（两个实例） | 各自 Lease 独立；TTS 按进程隔离（[R] F4） | 无交互 |
| E21 | Edge discard 恢复 Tab | 激活 DORMANT、Lease 已撤销；文本还在内存（discard 恢复可能重载→文本空，同刷新矩阵 §7） | 按 §7 矩阵 |
| E22 | 导入成功但页面未收到事件（网络闪断） | Host 侧 clipSeq 已推进；重连 sync 只带 preview/seq 信息**不补发文本**（状态所有权） | A: 重连提示；文本保持原样 |

---

## 14. 验收用例 T1–Tn（2.3/2.4 执行；本阶段仅定义）

| # | 用例 | 步骤 | 断言 |
|---|---|---|---|
| T1 | 显式导入成功 | 复制文本 → 窗口内按 Ctrl+Shift+V | `clip.read` 响应 ok；`clipboard.changed` 到达；textarea 更新；`textRevision`+1；通道 B"已导入 N 字" |
| T2 | 导入-空 | 清空剪贴板 → 按钮导入 | 无事件；文本不变；B"剪贴板为空"；errorBar 不出现 |
| T3 | 导入-非文本 | 复制图片 → 导入 | 同 T2（"非纯文本"） |
| T4 | 导入-占用 | 外部进程持锁剪贴板 → 导入 | 重试后或 B"被占用"；阅读区不清空 |
| T5 | 导入-截断 | 复制 >48KB 文本 → 导入 | 事件 `truncated=true`；B"已截断"；文本为截断版且 UTF-8 完整（无 1007 断连） |
| T6 | 去重 | 连续两次导入相同文本 | 第二轮无事件（Host 去重）；不重复朗读；rev 不变 |
| T7 | 无监听 | **不按任何触发**，外部程序写剪贴板 | 页面**零事件**（持续监听已删除的直接证明） |
| T8 | 热键作用域 | ClipRead 失焦时按 Ctrl+Shift+V（在他应用内） | ClipRead 无动作；他应用正常收到按键（不吞键） |
| T9 | 热键等价按钮 | 两路径各导一次 | 事件载荷与状态变化逐字段一致 |
| T10 | 编辑权威性 | 手动编辑 textarea → 点 Read | 朗读内容 = 编辑后文本；`reader.sentences` 由新文本切分 |
| T11 | 编辑不中断 | 朗读中编辑一个字 | 朗读不停（onend 链不断）；`textRevision`+1；下次 Read 用新文本 |
| T12 | 导入替换朗读 | 朗读中导入新文本 | 旧 cancel（stale 回调被过滤）→ 新文本 ON 时起播、OFF 时仅替换（[AR] T5/T6 回归） |
| T13 | Lease 单页正常 | 单 Tab Read→Stop→Read | acquire/release 配对；host.log 可见 lease 记录 |
| T14 | Lease 手动抢占 | Tab1 朗读中，Tab2 点 Read | Tab1 收 `lease.changed` → cancel + "已移交"；Tab2 onstart；同实例仅一方出声（[R] E 的产品化解法） |
| T15 | Lease 自动礼让 | Tab1 朗读中，Tab2 触发自动路径 | Tab2 acquire{auto} 被拒；Tab1 不受扰；Tab2 pendingRead 挂起 |
| T16 | Lease 断连撤销 | 持有者直接杀 Tab | host.log 撤销记录；他页可 acquire |
| T17 | Lease 对账 | 持有者刷新后重连 `sync` | 返回 lease 信息；页面非 owner 在读则 stop |
| T18 | 手势-刷新 | 激活后刷新（同进程）→ 导入+ON | 零点击起播（[H1] §6.2 回归）；文本从空开始 |
| T19 | 手势-新 Tab | 新 Tab 导入+ON（零点击） | not-allowed → 终止清队列 + pendingRead + 提示；点击后补读（[AR] T4 回归） |
| T20 | 手势-重启 | 重启 Host → 导入+ON | DORMANT 降级同 T19；一次点击后恢复 |
| T21 | 在线语音暂停 | 在线语音朗读中点暂停 → 继续 | 200ms 验证走 breakpoint 路径；续读从当前句 onstart；无 `paused=true` 依赖 |
| T22 | 本地语音暂停 | 本地语音同操作 | native 路径 `paused=true`，续读无缝（[R] probe3 回归） |
| T23 | 瞬态重试 | mock/断网瞬时 synthesis-failed | 同句 2s 重试 1 次成功；通道 C 显示"重试中"；不进 error |
| T24 | 三通道隔离 | 分别制造：杀 Host / 语义网络错 / 导入空 | A、C、B 各自只动自己的通道；**任何 TTS 错误不出现"未连接"字样**（问题 6 核心断言） |
| T25 | 断线不重读 | 朗读/待机中杀 Host 再拉起 | 重连 sync 后零朗读提交（冻结规则 7 回归） |
| T26 | Lease 被抢让位 | T14 的 Tab1 侧 | `speakCalls` 不再增长；队列清空；提示出现 |
| T27 | 编辑到空 | 全删文本 → Read | 按钮禁用；无提交 |
| T28 | 静态审计 | grep 全仓 | `navigator.clipboard`=0、`SetClipboardData`=0、`SendInput/keybd_event`=0、`localStorage`=0、config 无文本字段、白名单恰为设计集合、`WM_CLIPBOARDUPDATE`=0（产品路径） |
| T29 | 默认关回归 | 新配置启动 | `timelyVoice=false`；导入只更新文本（[AR] T1 回归） |
| T30 | 冻结区零改动 | `git diff v0.1-stage1-freeze -- stage0 stage01` | 无输出（B7） |

---

## 15. 文件级实施计划（2.3 授权后执行；本阶段不动任何文件）

| 文件 | 改动 | 依赖/备注 |
|---|---|---|
| `app/host/clipboard.cpp` | 删 `clipWorker`/`handleClipboardUpdate`/`AddClipboardFormatListener` 路径；保留 `clipboardReadText`；新增 `clipboardReadForRpc(result&)` 薄封装（复用去重+截断+seq 推进） | `--cliptest` 模式监听保留（§12.2-E），用编译期或运行期分支隔离 |
| `app/host/clipboard.hpp` | 导出 `clipboardReadForRpc`；注释更新（显式导入语义） | |
| `app/host/rpc.cpp` | 白名单 +3；`clip.read`/`lease.acquire`/`lease.release` 分发；`sync` 加 lease 对账字段；（可选）`config.*` 加 `hotkey` | Lease 状态放 `AppContext` 或独立 `lease.hpp` |
| `app/host/lease.hpp/cpp`（新） | holder 状态机 + 断连钩子 + `lease.changed` 广播 | 挂接点：`server.cpp:wsUnregister` |
| `app/host/server.cpp` | `wsUnregister` 时调 lease 撤销；广播 `lease.changed`；connId 分配（连接表加序号） | 锁序遵守既有约定（clientsMu/sendMu 不嵌套） |
| `app/host/config.hpp/cpp` | （若采纳）`hotkey` 字段 load/save | 非内容偏好，不违冻结 |
| `app/web/index.html` | `<pre>` → `<textarea id="requestText">`；加导入按钮 + 反馈行 | |
| `app/web/js/app.js` | 导入触发（按钮+keydown）与 `clip.read` 处理；textarea `input` → `state.text`/rev；三通道渲染（§9）；Lease acquire/release/`lease.changed` 接入 `startRead`/stop/error；（[AR] 既有逻辑保留） | **不动** [AR] 的 timelyVoice/pendingRead/手势优先级语义 |
| `app/web/js/reader.js` | pause 能力验证 + breakpoint 路径（§8.1）；synthesis-failed 同句重试 1 次 | metrics 增加 `pauseNative/pauseBreakpoint/retries` 便于断言 |
| `app/web/js/rpc.js` | 三态已具备（`State`），无需改；若 `sync` 扩字段则仅消费端读取 | |
| `app/web/css/app.css` | textarea、导入反馈行、三通道样式 | |
| `app/tests/r2/`（新） | T1–T30 驱动（沿用 autoplay/clip 范式：PowerShell + `test.event`） | 部分用例（T8/T14/T15）需双 Tab/失焦编排 |
| 构建 | `embed_web` 重新生成 `web_embed.hpp`（改 web 即触发） | `cmake --build app/build --config Release` |

**明确不改**：`edge.cpp`/`main.cpp` 启动与清理路径（bug#1 基线）、`utf8.hpp`（bug#2 基线）、`stage0/`、`stage01/`、既有测试文件（`part2/part4/clip/autoplay` 的断言不因本设计失效——`--cliptest` 监听保留使 part3 类回归继续可用）。

---

## 16. 评审决策记录（第一轮，待填）

| # | 决策点 | 建议 | 评审结论 |
|---|---|---|---|
| D1 | `clip.read` 响应不带文本、文本走事件 | 保持事件单路径 | 待评 |
| D2 | 编辑不中断在飞朗读（快照收敛） | 采纳 | 待评 |
| D3 | Lease：manual 抢占 / auto 礼让 | 采纳 | 待评 |
| D4 | pause 能力验证窗口 200ms、断点句级 | 采纳（2.3 实测可调） | 待评 |
| D5 | `hotkey` 是否进 config 持久化 | 建议进（可换键是"自定义热键"要求的一部分）；若评审简化可固定 | 待评 |
| D6 | §12.2 五项冻结条款修订 | 逐条批准/驳回 | 待评 |
| D7 | E5 导入相同文本时 B 通道仍反馈 | 采纳（触发反馈≠状态变化） | 待评 |

---

## 17. 附：热键作用域专项审查（全局 vs 窗口聚焦）

**结论：采用"仅 ClipRead 窗口获得焦点时生效"（页面 keydown）。**

| 维度 | 全局热键（Host `RegisterHotKey`/低级键盘钩子） | 窗口聚焦热键（页面 keydown，**采纳**） |
|---|---|---|
| 与其他软件冲突 | **高**：注册组合被系统独占，`Ctrl+Shift+V` 类常见组合大概率撞车；钩子方案可规避独占但引入全局键盘钩子的权限/杀软/审计负担 | **零**：不注册任何系统级热键；他处按键 ClipRead 完全无感（T8） |
| 实现位置 | Host（新线程+消息循环+钩子） | 页面（`keydown` 监听，几行） |
| 与"不模拟按键"边界 | 钩子只读不写，不违 B1；但审计面变大 | 天然满足 |
| 与手势激活协同 | 全局热键到达页面是**事件注入**，`hasBeenActive` 可能不置位 → 自动朗读仍需单独手势 | **keydown 是可信手势**，按热键顺带完成激活（§7）——冷启动导入+朗读一步到位 |
| 用户心智 | "我在任何地方按都能导入"——但导入的文本只在 ClipRead 可见，用户仍需切回来查看 → 收益折损 | "切到 ClipRead 按一下"——与"导入后立即看到文本"的动线一致 |
| 升级路径 | 保留：若评审后确需全局，可在 Host 侧加 `RegisterHotKey`（仅读剪贴板+发同一条 `clip.read` 语义事件），页面零改动——**本设计的触发器抽象已为此留口** | — |

风险与对策：`Ctrl+Shift+V` 在个别环境是"无格式粘贴"——在 ClipRead 页面内该组合默认无行为，不冲突；若实测发现 Edge 将来占用，config 中换键（D5）即解。

---

*本文件为 Stage 2.2-R2 设计交付物：设计文档 + 状态转换表（§10）+ 关键时序图（§11）+ RPC/事件变化清单（§12）+ 异常场景矩阵（§13）+ 验收用例（§14）+ 文件级实施计划（§15）+ 热键专项审查（§17）。等待评审；不进入 2.3 编码。*
