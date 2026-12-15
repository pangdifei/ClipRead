# Stage 2.2-R2 设计 — 输入机制重新设计（设计阶段）

状态：**Stage 2.2-R3 Final（终审四项小修 G1–G4 已落实）；设计冻结；Stage 2.3 编码待单独授权；本文件不修改任何产品代码。**
工程基线：bug#1 修复（profile 忙检测 / 备选 profile / 启动核验 / host.log 诊断）与 bug#2 修复（UTF-8 截断）已独立验证，**R2 不重复改动这些部分**。
证据引用：`app/tests/stage22r/REPORT.md`（Stage 2.2-R，记为 [R]）、`docs/STAGE-2-AUTO-READ-FEASIBILITY.md`（2.1，记为 [H1]）、`docs/STAGE-2-AUTO-READ-DESIGN.md`（需求 2.2，记为 [AR]）。

**第二轮修订记录（第一轮评审四项必改的落实位置）**：

| # | 评审必改 | 本稿落实 |
|---|---|---|
| 1 | 导入定向化（事件只交付发起 Tab）+ Host 去重误抑制 + 导入事件丢失恢复 | §4.2（定向事件 + `requestId` 请求级交付协议）、§4.4（Host 去重取消，改为页面侧内容比较）、§12.2-D、E5/E22、T6/T31 |
| 2 | Lease 完整化（epoch/fencing、抢占完成协议、auto pending 恢复） | §6.2（`leaseEpoch` + preempting→ack/超时→granted 协议 + 引擎预清理）、§6.3（空闲通知→重新 acquire 的恢复路径）、E10、T14/T15/T32 |
| 3 | 版本隔离（`textRevision` vs `readerTaskRevision`） | §5.1（双版本表）、§8.1/§8.2（200ms 验证、2s 重试、100ms 续读全部绑定任务版本）、T11/T21/T23 |
| 4 | 手势实证化（keydown→RPC/WS→TTS 待实测；Ctrl+Shift+V preventDefault） | §7（keydown 降级为"待实测优化路径"）、§5.2（preventDefault）、§11.5、T18/T19 扩展、T8 |

**第三轮修订记录 R3（第二轮评审四项阻塞问题的闭合位置）**：

| # | 阻塞问题 | 本稿落实 |
|---|---|---|
| 1 | Lease ACK / release 语义混淆；超时后 fencing 不闭合 | §6.2：`lease.release{epoch, reason}` 双语义参数化（`voluntary`/`preempt_ack`）+ Host 状态转移表 + **迟到 ACK 一律不得回退新 Lease**；T34 |
| 2 | 快速连续导入乱序覆盖（关联对 ≠ 顺序对） | §4.2 裁定 4：页面级 `importOrder` 单调序号，**只有最新触发的交付可改 `state.text`**；T33 |
| 3 | WS 断连时页面朗读与 Host 撤销 Lease 的危险窗口 | §10.2/§11.4：**页面检测到断连立即本地 `reader.stop()`（不等 Host 事件）**；Host 撤销 + epoch++；重连不得凭缓存 epoch 恢复；T35 |
| 4 | manual acquire 状态转换与抢占策略矛盾 | §10.2：manual 正常不被拒（走抢占流程），仅协议失败才报错；auto 才是被拒方；T36 |
| 补 | T1 版本断言歧义 | T1 改为条件断言（内容同/不同分流，成功反馈无条件） |
| 补 | 反馈行被旧请求迟到结果覆盖 | §10.3：**请求结果**（按 requestId 独立记录）与**当前反馈行**（只显示最新触发）分离；T37 |
| 补 | `owner:null` 双义（正常释放 vs 抢占中） | §6.2：`lease.changed` 增加 `reason` 枚举（`released/preempting/granted/disconnected`），只有 `released` 触发 auto 重申请 |
| 补 | 通道 C `synthesis-failed` 归因过窄；`interrupted` 与 Lease 被抢混淆 | §9.2-7：文案分层 + 原始 error 日志留存；`interrupted` = 引擎级中断，**不推断 Lease 丢失** |
| 补 | 实施顺序 | §15：按依赖排序（Host Lease 核心 → 确定性测试 → 导入协议 → 页面文本 → Reader → 整体验收） |

**Stage 2.2-R3 Final 修订记录（第三轮评审 F1–F6；本表为最新状态，与上表冲突处以本表为准）**：

| # | 修订项 | 本稿落实 |
|---|---|---|
| F1 | §10.2 缺 playing + 导入状态转换 | §10.2 新增 playing/paused + 导入两行（含内容相同 no-op 行）+ "不沿用旧任务 Lease epoch/旧 auto 申请结果"注记；E7/T12 上收进状态机 |
| F2 | not-allowed 降级未释放 Lease | §10.2 not-allowed 行 + §11.5：终止清队列 + **`release{epoch, voluntary}`** + 清任务 Lease 关联；pending 等待期**不占 Lease**；T19/T20 断言 holder 为空 |
| F3 | 最终 synthesis-failed 未释放 Lease | §10.2/§8.2：首次失败保留 Lease 等 2s；重试前校验 taskRev+epoch+opToken；**第二次失败 → 停止+清队列+error+`release`**；T23 断言扩展 |
| F4 | `disconnected` 未唤醒 auto pending | §6.2 reason 表 + §6.3 + §10.2：**`released` 与 `disconnected` 均触发重新 acquire**（`preempting`/`granted` 不触发）；重新申请后仍校验 revision/ON/激活；E9b/T15 同步 |
| F5 | preempt_ack 缺身份校验 | §6.2/§12.1：**ACK 必须同时校验（a）发送连接 = 本事务旧 holder、（b）epoch = 本 PREEMPTING 事务 epoch**；事务已完成 → 幂等 ok 零状态变化；其他连接/epoch 的 ACK 不推进事务；新增 T38 非法 ACK 测试 |
| F6 | importOrder 作用域 / pageId 绑接未定义 | §4.2 裁定 3：pageId **首次由该 WS 连接提供即绑定**，后续 clip.read/sync 不得切换；裁定 4：importOrder **页面生命周期内单调**，requestId 管关联、importOrder 管顺序，**Host 不理解 importOrder** |

**终审小修记录（G1–G4；Stage 2.2 冻结前最后修订）**：

| # | 修正 | 本稿落实 |
|---|---|---|
| G1 | `opToken` 不能等于 `taskRev`（同一任务内多次操作 token 相同，旧回调无法识别） | §8.1/§8.2/§11.3：**`opToken` 独立递增**，每次异步操作捕获三元组 `{taskRev, leaseEpoch, opToken}`，200ms 验证/100ms 续读/2s 重试均**三项全匹配才执行，任一失配即丢弃** |
| G2 | `voluntary` release 缺连接身份校验（任何知道 epoch 的 Tab 可释放他人 Lease） | §6.2 统一校验表：voluntary → **发送连接 = 当前 holder 且 epoch 匹配**；preempt_ack → 连接 = 事务旧 holder 且事务 epoch 匹配；不满足 → 幂等/拒绝均可，**状态、epoch、抢占事务进度零变化**；新增 T39 伪造释放测试（第 2 步门禁） |
| G3 | §11.2 把 manual/auto 画在一条时序线（误示获得 manual 后还要再申请 auto） | §11.2 拆为 **manual 路径 / auto 路径**两个明确分支 |
| G4 | §11.5 手势恢复未补全重新申请 Lease 流程 | §11.5：点击 → AWAKE → 校验 pendingRead.textRevision → **重新 acquire{auto}** → 确认 held → **再次校验 auto 开关与 revision** → play（F2 后不得沿用旧 Lease/旧申请结果）；另 §12.1 `clip.read` 行改为只收 `requestId`，消除 pageId 误读 |

---

## 0. 决策摘要（TL;DR）

| # | 问题 | 设计结论 |
|---|---|---|
| 1 | 输入机制 | 取消持续剪贴板监听；新增显式导入（按钮 + 热键）→ 页面发 `clip.read{requestId}` → Host 原生读 `CF_UNICODETEXT` → 经 WS 以 `clipboard.changed` **事件定向发送给发起连接**（RPC 响应只带状态，不带文本） |
| 2 | 文本编辑区 | `<pre>` 改为可编辑 `<textarea>`；页面内存 `state.text` 仍是唯一权威（**各 Tab 独立**）；导入替换文本、编辑不中断在飞朗读；**双版本隔离**：`textRevision`（文本）与 `readerTaskRevision`（朗读任务）各自递增（§5.1） |
| 3 | 多实例/多 Tab | Host(1) → Edge 实例(1) → Tab(N)；**TTS Owner Lease** 带 `leaseEpoch` fencing token：manual 抢占走 `preempting`→`preempt_ack`（**双重校验：连接身份 + 事务 epoch**）/超时→`granted` 完成协议（迟到与非法 ACK 均不回退）、auto 礼让 + `released`/`disconnected` 后重新 acquire 恢复；断连即撤销 + 页面本地停止；多 Host 进程间天然隔离（[R] F4） |
| 4 | 手势激活 | 保留 DORMANT/AWAKE + 事件最终权威；**热键 keydown 激活是待实测优化路径，不是激活保证**（not-allowed 降级保底不变）；刷新/新 Tab/重启状态逐项定义（§7） |
| 5 | 朗读控制 | 在线语音 pause = **native pause 验证失败 → cancel + 句级断点重读**；**所有延迟回调（200ms 验证 / 2s 重试 / 100ms 续读）绑定 `readerTaskRevision`**，版本失配即丢弃（§8） |
| 6 | 错误与连接状态 | 三通道分离：**连接通道**（已连接/连接中/已断开）· **导入通道**（成功/空/非文本/占用/截断/未连接）· **朗读通道**（readerState + errorBar）；禁止互相冒充（§9） |
| 7 | 导入可靠交付（评审增补） | 每次显式导入必交付（Host 不再抑制）；`requestId` 请求级关联 + Host 内存级 pendingDelivery + `sync` 按 `pageId/lastEventSeq` 对账补发；刷新/new pageId 不补发（不违 B4）（§4.2） |
| 8 | 热键作用域 | **采用"仅 ClipRead 窗口聚焦时生效"**（页面 keydown + `preventDefault`）；第一版固定 `Ctrl+Shift+V` 不进 config（D5）；分析与升级路径见 §17 |

---

## 1. 范围与硬边界（本设计必须全部满足）

| # | 边界（用户冻结） | 本设计落实 |
|---|---|---|
| B1 | 快捷键**不模拟 Ctrl+V** | 无 `SendInput`/`keybd_event`/合成按键；Host 直接 `OpenClipboard → GetClipboardData(CF_UNICODETEXT)`（§4.3）；keydown 的 `preventDefault()` 只阻止浏览器原生行为，不是模拟按键（§5.2） |
| B2 | **不调用 `navigator.clipboard`** | 页面零调用；文本只经 WS 事件进入（静态审计 T28） |
| B3 | **不写入系统剪贴板** | 剪贴板只读铁律不变；`SetClipboardData` 零出现（T28） |
| B4 | **不持久化阅读文本** | `localStorage` 零出现；config 无文本字段；pendingDelivery 仅存内存（TTL 60s，不落盘）；刷新后文本为空、不补发（`pageId` 每次加载重新生成，sync 不恢复） |
| B5 | **自动朗读默认关闭** | 沿用 [AR] `timelyVoice=false` 严格恢复，R2 不改默认值 |
| B6 | **UI 与输入机制暂不实施** | 本文档只出设计；所有产品改动列入 §15，待 2.3 授权 |
| B7 | **不修改 Stage 1 冻结区** | `stage0/`、`stage01/`、tag `v0.1-stage1-freeze` 零触碰；对既有冻结**条款**的修订申请集中于 §12.2，须评审批准后才在 2.3 生效 |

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
| 朗读回调隔离 | 单一 rev-based stale 过滤（与 `textRevision` 同源——**本设计需拆分**） | `app/web/js/reader.js` |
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
┌── ClipRead 页面（Edge 实例内 Tab，每 Tab 独立文本）──┐
│  textarea（唯一权威 state.text，Tab 本地）         │
│  导入按钮 + 热键(keydown+preventDefault) ─► clip.read{requestId} ┐│
│  Read/Stop ──► lease.acquire/release{epoch} ────────────┐││
└────────────────────────────────────────────────────────┼┼┘
                       WS（127.0.0.1 + token）            ││
                       ▼                                  ││
┌── clipread_host.exe ────────────────────────────────────┴┴─┐
│  rpc 白名单：ping/app.info/sync/config.*/clip.read           │
│              /lease.acquire/lease.release                    │
│  剪贴板：仅按需读取（无监听线程）                              │
│  定向事件：clipboard.changed 只发给发起连接（connId 定向）      │
│  pendingDelivery{pageId,requestId}：内存级、TTL、对账补发      │
│  Lease 表：holder{connId, epoch}（断连即撤销，epoch 单调递增）  │
│  事件：clipboard.changed(定向) / lease.changed(广播,带 epoch)  │
└──────────────────────┬────────────────────────────────────┘
                       │ CreateProcess（既有托管，不动）
                       ▼
              Edge 实例（独立 profile）
```

原则：
1. **文本流单向且定向**：剪贴板 → Host（按需读）→ WS 事件 → **发起导入的**页面内存。页面永不反向写；一个 Tab 的导入不覆盖另一个 Tab 的文本。
2. **控制流双向但白名单封闭**：页面→Host 只有 RPC 请求；Host→页面只有 RPC 响应 + 事件。
3. **朗读权唯一且带 fencing**：同一 Edge 实例内同一时刻只有一个 Tab 持有 TTS Owner Lease，持有资格由 `leaseEpoch` 证明。
4. **文本权威与朗读权正交**：Lease 只管"谁能开口"，不管文本内容；文本只归各页面自己管。
5. **Host 不参与句子级调度**（Stage 1 冻结不变）。

---

## 4. 输入机制设计

### 4.1 触发方式（问题 1）

| 触发 | 行为 |
|---|---|
| 页面「导入剪贴板」按钮 click | 发 `clip.read` RPC |
| 热键 keydown（第一版固定 `Ctrl+Shift+V`，§17 作用域=窗口聚焦，`preventDefault()`） | 发 `clip.read` RPC（与按钮完全同路） |
| 持续监听 | **删除**：`clipboardStart()` 不再创建监听窗口（保留函数签名以最小化 main.cpp 改动，内部改为 no-op 或移除调用，§15） |

### 4.2 RPC/事件契约（问题 1 + 6 的导入通道 + 评审增补的可靠交付）

**新增 RPC `clip.read`**（入白名单）：

```
请求：{ id, method: "clip.read", params: { requestId } }
      requestId：页面每次加载内单调递增的整数（标识本次导入）
成功响应：{ id, result: { ok: true, requestId, seq, length, truncated } }
失败响应：{ id, result: { ok: false, requestId, reason: "empty"|"non-text"|"busy"|"disconnected-clipboard" } }
事件（定向，仅发给发起该 requestId 的 WS 连接）：
      { event: "clipboard.changed", seq,
        data: { requestId, text, length, preview, truncated } }
```

**裁定 1 —— 定向交付，不广播**（评审问题 1）：

- `clipboard.changed` **只发给发起 `clip.read` 的连接**。每个 Tab 的 `state.text` 是自己的权威（§5），导入只影响发起方；Lease 只管朗读权，不管理文本内容。
- 由此，场景"Tab A 导入 C 覆盖 Tab B 的编辑 B"不再可能成立。
- `seq` 仍为全局事件序号（对账用，见裁定 3）；`requestId` 为页面内请求关联（防响应/事件错配）。

**裁定 2 —— 每次显式导入必交付，Host 不做内容抑制**（评审问题 2）：

- Host **取消**"新文本 == 上次 `clipText` 就不发事件"的去重逻辑（原 `handleClipboardUpdate` 去重不移植到 `clip.read` 路径）。`clipText` 仅保留为 `sync` 的剪贴板信息预览，不再影响交付。
- 内容相同的判定移到**页面**：收到事件后比较 `data.text === state.text`：
  - 相同 → **不增 `textRevision`、不触发朗读**；导入通道仍反馈"已导入 {n} 字（内容未变）"（D7）。
  - 不同 → `state.text = data.text`，`textRevision++`，按 §5.1 流程替换朗读。
- 由此，"导入 A → 页面编辑 B → 再导入 A"必然恢复为 A（T6）。

**裁定 3 —— 请求级交付与恢复**（评审问题 3，不违 B4）：

Host 侧维护**内存级** `pendingDelivery` 表（`AppContext`，TTL 60s，不落盘）：

| 时机 | 动作 |
|---|---|
| `clip.read` 读取成功 | 记 `pendingDelivery{pageId, requestId, payload, seq}`（**pageId 绑定规则（F6）：由该 WS 连接首次 `clip.read`/`sync` 提供的 pageId 即与该连接绑定；此后同一连接的 `clip.read`/`sync` 携带不同 pageId → 拒绝（`reason:"bad-pageid"`），客户端不得随意切换页面身份**；pageId 每次页面加载随机生成） |
| 事件帧 `wsSend` 成功且连接存活 | 保留（等确认），不立即删 |
| 页面重连后 `sync{pageId, lastEventSeq}` | Host 对账：`seq > lastEventSeq` 的 pending **定向补发**；`lastEventSeq ≥ seq` 视为已确认 → 删除 |
| TTL 60s 到期 | 删除（纯内存，刷新即自然清空） |
| 页面刷新/新 Tab | 新 `pageId` → 无匹配 → **不补发**（B4：刷新不恢复旧文本） |

页面侧规则：

- `issuedImports`：本页面加载内发出过的 `requestId` 集合。事件 `requestId ∈ issuedImports` 才接受（防御性去重/错配丢弃），已应用过的 `requestId` 丢弃（幂等）。
- 收到 `ok:true` 响应后进入"等待交付"：先于事件断线 → 重连 `sync` 携带 `pageId + lastEventSeq + inflightRequestId` → 等 Host 补发；补发到达前导入通道显示"导入中…"，**不提前显示成功**。
- RPC 响应 3s 超时 → 导入通道"导入失败：未连接 Host"（`issuedImports` 保留该 id：迟到的合法事件仍可完成**该请求的结果记账**；**是否改写当前反馈行/文本，另受 §10.3 反馈行归属与 §4.2 裁定 4 的 importOrder 约束**——只有仍是最新触发的请求才能改显示）。
- 页面**不因重连主动重发 `clip.read`**（重读剪贴板可能读到不同内容，交付必须对应原请求）。

**"文本只经事件进入页面"的单一路径不变**（Stage 1 消息模型的实质保持）；响应永远只带状态。

**裁定 4 —— 导入顺序保护（第二轮评审问题 2：关联对 ≠ 顺序对）**：

- 页面每次导入触发时分配**页面内单调递增**的 `importOrder`（与 `requestId` 同源递增即可）。
- **作用域与分工（F6）**：`importOrder` 在**页面生命周期（一次加载）内单调递增**，刷新后从头计；`requestId` 负责**请求关联**（响应/事件配对），`importOrder` 负责**文本应用顺序**；**Host 不理解、不比较 importOrder**（纯页面侧概念，不进协议）。
- **只有 `importOrder` 等于当前最新触发序号的交付事件，才允许修改 `state.text`**。旧请求的迟到事件：
  - 可以完成该请求的结果记录（`requestId` 独立记账，供 §10.3 反馈行与调试）；
  - **不得覆盖更新的文本、不得触发朗读、不得改动当前反馈行**。
- 例：R1（内容 A）与 R2（内容 B）反序交付 → 先应用 B（最新），迟到的 A 被丢弃 → 最终文本 = B（T33）。
- Host 侧不做强制串行（读剪贴板本身可并发/乱序返回）；**顺序权威在页面**，直接保护 UI 文本权威性。

**删除**：`WM_CLIPBOARDUPDATE` → `handleClipboardUpdate()` 的自动广播路径。

### 4.3 Host 读取实现（硬边界 B1/B3）

复用既有 `clipboardReadText()`（`OpenClipboard → IsClipboardFormatAvailable(CF_UNICODETEXT) → GetClipboardData → WideCharToMultiByte`，5 次重试 + 1MB 上限 + UTF-8 安全截断 48KB），零合成按键、零写入。差异仅在调用点：由 RPC 处理器按需调用，而非监听线程。

### 4.4 与既有铁律的关系

| 铁律（Stage 1 冻结） | 本设计 |
|---|---|
| 剪贴板只读 | 不变（B1/B3） |
| 内存权威：页面文本唯一 | 不变；细化为**每 Tab 各自权威**，导入定向交付互不覆盖（§4.2 裁定 1）；textarea 只是同一内存的可编辑视图（§5） |
| 失败容错：空/非文本/占用不动作 | 保留"不清空阅读区"；**新增**：显式触发的失败要在导入通道可见反馈（§9.2）——触发是用户主动行为，静默失败不可接受。此为对铁律 3 的**补充而非违反**（修订申请见 §12.2-C） |
| 连续相同文本不重复朗读 | **去重位置变更**：Host 不抑制交付（裁定 2），页面侧内容比较保证"不增版本、不重复朗读"——语义保持（修订申请见 §12.2-D） |

---

## 5. 文本编辑区设计（问题 2）

### 5.1 结构与双版本隔离

```
┌ 当前阅读文本（页面内存，本 Tab 唯一权威）─────────┐
│ <textarea id="requestText">（可编辑、可滚动）    │
│ 顶部右侧：[导入剪贴板] 按钮 + 导入反馈行          │
└──────────────────────────────────────────────┘
```

- `<pre>` → `<textarea>`（原生编辑、选择、滚动；不引入 contenteditable 的光标/undo 复杂度）。
- **单一状态源**：`state.text`；textarea 是其视图 + 编辑入口。两条更新路径汇聚同一状态：

| 路径 | 更新动作 | textRevision | 在飞朗读 |
|---|---|---|---|
| 导入（`clipboard.changed` 定向事件到达，内容不同） | `state.text = data.text`，textarea.value 同步 | **+1** | **立即替换**（`reader.setText()` 内部 stop → 若 ON 按 [AR] 自动起播） |
| 导入（内容与当前相同） | 无变化 | **不变** | 不动（不重复朗读，D7） |
| 手动编辑（textarea `input` 事件） | `state.text = textarea.value` | **+1** | **不中断**：朗读继续旧句快照；下次 Read/替换时生效 |

**双版本隔离（评审问题 6）**——两个版本号职责严格分开：

| 版本 | 所有者 | 递增时机 | 用途 |
|---|---|---|---|
| `textRevision` | 页面 `state` | 导入（内容变化）/ 手动编辑 | `pendingRead` 失配判断（[AR] §4.2）、下次 Read 取当前权威文本 |
| `readerTaskRevision` | Reader | **新朗读任务开始 / stop / `setText` 替换 / 切换音色 / 让位 cancel** | 过滤旧 utterance 回调；**所有延迟回调（§8）执行前校验，失配即丢弃** |

- 单纯编辑只动 `textRevision`，**不动** `readerTaskRevision` → 在飞朗读的 `onend`/`onerror` 链不会因编辑一个字被判 stale（否则"编辑不中断朗读"无法成立）。
- 朗读任务持有自己的**文本快照**（`setText` 时切分）；编辑不重切句子。
- 编辑后 `textRevision++` 使旧 `pendingRead(revision)` 失配 → 待唤醒期间编辑过的文本，唤醒补读读取的是**当前** `state.text`（[AR] §4.2 语义自然兼容）。
- 空文本编辑到空：`btnPlay` 禁用（既有逻辑 `!state.text`），朗读通道无动作。
- 编辑**不触发自动朗读**（[AR] 自动路径只由"新文本到达"驱动；逐键起播不可接受）。

### 5.2 快捷键与编辑焦点

- 热键在 textarea 聚焦时**仍然生效**；keydown 处理器对匹配组合执行 **`preventDefault()`**——阻止 Chromium 在部分环境将 `Ctrl+Shift+V` 解释为"粘贴为纯文本"等原生行为，避免浏览器原生粘贴与 Host 导入同时发生（评审问题 5 后半）。`preventDefault()` 只阻止浏览器默认行为，**不是模拟 Ctrl+V，不违 B1**。
- 导入会整体替换 textarea 内容——这是"导入"的既定语义（替换式），用户正在编辑时按导入 = 明确选择放弃当前编辑，导入通道同时给出"已导入 N 字"反馈。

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

### 6.2 Lease 协议（含 epoch/fencing 与抢占完成协议，评审问题 4）

**新增 RPC `lease.acquire` / `lease.release`**（入白名单）+ **新增事件 `lease.changed`**。

```
lease.acquire 请求：{ params: { priority: "manual" | "auto" } }
响应：{ result: { held: true,  epoch } }                    ← 获得
     { result: { held: false, owner: <connId|null>, epoch } } ← 被拒（仅 auto；见 §10.2）
lease.release：{ params: { epoch, reason: "voluntary" | "preempt_ack" } }
               → { result: { ok: true, epoch } }
               reason 语义（第二轮评审问题 1：一个方法、两个明确语义，不混用）：
                 "voluntary"   → 正常结束朗读/Stop/页面卸载时主动释放当前 Lease
                 "preempt_ack" → 收到抢占/撤销通知后，确认已执行停止（仅应答，不发起状态变更）
                 **ACK 校验（F5，缺一不可）**：Host 受理 preempt_ack 前必须同时验证——
                   (a) 发送连接 = 当前 PREEMPTING 事务中的**旧 holder 连接**；
                   (b) 参数 epoch = 该次 PREEMPTING 事务的 epoch。
                 仅 epoch 匹配但连接不符（或其他连接伪造）→ **不推进事务**（返回 ok、记 warn 日志）；
                 事务已完成授予（超时/已 granted）→ 幂等 ok、状态零变化；
                 其他连接、其他 epoch 的 ACK 一律不得推进抢占状态（T38）。
               幂等：epoch 非当前持有 epoch → 返回 ok 但**状态零变化**（迟到 ack/重复 release 均安全）
               **统一连接身份校验（G2，release 两分支都查连接）**：
                 | release 类型 | 必须同时验证 | 不满足时 |
                 |---|---|---|
                 | voluntary | **发送连接 = 当前 holder** 且 epoch 匹配 | 幂等/拒绝均可，**不得改变 Lease 状态、epoch 或抢占事务进度** |
                 | preempt_ack | **发送连接 = 本 PREEMPTING 事务旧 holder** 且事务 epoch 匹配 | 同上（不推进事务） |
                 理由：仅查 epoch 时，任何通过 `sync` 得知当前 epoch 的 Tab 都能伪造
                 `release{epoch, voluntary}` 释放**别人**的 Lease（T39 伪造释放测试）。
lease.changed 事件：{ data: { owner: <connId|null>, epoch, reason } }
               reason 枚举（第二轮评审问题 7：双义必须拆开）：
                 "released"      → 正常释放，Lease 真正空闲（**触发** auto 页面重新 acquire，F4）
                 "preempting"    → 抢占进行中：Host 正在等旧 holder ack/超时，**暂不可申请**
                 "granted"       → 已授予某连接（不触发重新申请）
                 "disconnected"  → 因断连撤销，Lease 同样空闲（**同样触发** auto 重新 acquire，F4——
                                   否则持有者崩溃后 pending 永远得不到恢复；重新申请后仍须
                                   校验 textRevision/timelyVoice/激活状态，避免朗读过期文本）
               ← 广播给全部连接（控制信息，允许广播）
```

**Host 持有者状态机**（含抢占中间态）：

```
FREE ──acquire(grant)──→ HELD(conn,epoch)
HELD ──release(voluntary)/断连──→ REVOKING(无等待) ──epoch++──→ FREE
HELD ──acquire(manual 抢占)──→ PREEMPTING{oldConn, newConn, deadline=300ms, epoch++}
PREEMPTING ──收到 preempt_ack(旧epoch) 或 超时──→ GRANTED(newConn, epoch++) ──→ HELD
PREEMPTING ──旧连接断连──→ 直接 GRANTED(newConn)
```

**迟到 ACK fencing 规则（第二轮评审问题 1 后半，硬性）**：

- 超时强制授予后，旧 epoch 的 `release/ack` 到达 → **幂等 ok，状态零变化，绝不撤销/回退新持有者**。
- 一切状态变更必须携带**当前 epoch** 才生效；Host 拒绝任何 epoch ≠ 当前值的写操作（T34 断言）。

**Host 侧状态**：`holder { connId, epoch }`（可空）。`leaseEpoch` 为 Host 进程内**单调递增** uint64，**每次状态变更（授予或撤销）+1**。

**Fencing 规则（页面侧）**：

- 页面记录 `leaseEpoch`（从 `held:true` 响应或 `lease.changed` 事件更新）；`epoch ≤` 已见最大值的异步响应/事件一律视为 stale 丢弃。
- **页面只在"自己是 holder 且 epoch 为当前"时提交 `speak()`**；旧 epoch 的一切异步回调（acquire 响应、pause 验证、重试定时器）作废。

**抢占完成协议（manual acquire 遇现有 holder）**——定义"撤销旧持有者"与"允许新持有者开始"的顺序：

```
1. Host: 状态 → PREEMPTING，epoch++（E），向旧持有者（及全部连接）广播
   lease.changed{owner:null, epoch:E, reason:"preempting"}
2. Host: 等待旧持有者回 lease.release{epoch:E, reason:"preempt_ack"} 作为让位确认（ack），上限 300ms
3a. ack 到达（epoch 匹配）→ 立即进入 4
3b. 超时或旧连接断连 → 强制移交（旧页冻结/崩溃不阻塞），host.log 记 "LEASE_FORCE_GRANT"
4. Host: 状态 → GRANTED → HELD{newConn, epoch:E+1}，响应 {held:true, epoch:E+1}，
   广播 lease.changed{owner:newConn, epoch:E+1, reason:"granted"}
5. 新持有者：起播前先执行一次 speechSynthesis.cancel()（引擎预清理——
   它已持约，清理合法；兜底切断旧持有者残留音频，覆盖 3b 场景）
6. 旧持有者页面（正常情况）：收到 reason:"preempting" → 立即 reader.cancel()（taskRev++）
   + 回 lease.release{E, preempt_ack}（[R] §6.5 让位的协议化）
   迟到 ack（步骤 4 之后到达）→ 见上述 fencing 规则：幂等 ok，零状态变化
```

- 残余风险声明：旧页若在收到广播**之前**已入队 utterance → 被步骤 5 的预清理切断；旧页若完全冻结 → 不会再提交新 speak，恢复后因 epoch stale 被自身规则拦住。**不依赖"发出事件后旧页面会立即停止"作为唯一保证。**

**Host 侧完整规则表**：

| 规则 | 行为 |
|---|---|
| 首个 acquire（无主） | 授予（epoch++），响应 + 广播 |
| `priority:"manual"`（用户点 Read） | **抢占**：走上述 1–5 完成协议 |
| `priority:"auto"`（自动朗读路径） | 原持有者存在 → **拒绝**（`held:false`，带当前 epoch），页面按 §6.3 挂起 pendingRead |
| 持有者 WS 断连（`wsUnregister`） | **立即撤销**（epoch++）+ 广播 `reason:"disconnected"`（覆盖孤儿 Tab 消失场景）；无 ack 等待（对端已不在）；**该事件同样唤醒等待中的 auto pending（F4）** |
| 持有者 `lease.release{epoch, voluntary}` | 撤销 + 广播 `reason:"released"`；epoch 不匹配 → 幂等 ok 不改状态 |
| 连接收到 `reason:"preempting"`（自己原是 holder） | 立即 cancel + 回 `preempt_ack`；**此时 Lease 已进入 PREEMPTING，页面不得再提交 speak** |
| 连接收到 `owner≠self`（`granted`/`disconnected`） | 页面**立即 cancel 当前朗读**（taskRev++）；若自己是新 holder 按步骤 5 预清理 |
| 持有者 reload | 断连→撤销→重连后需重新 acquire（与"刷新后需重新手势"无关，是独立状态） |
| 全部转移 | host.log 记 `LEASE_GRANT/REVOKE/PREEMPT/FORCE_GRANT{epoch,connId}`（T13/T32 断言） |

### 6.3 页面侧接入点（含 auto pending 恢复路径，评审问题 7）

| 路径 | 动作 |
|---|---|
| 手动 Read（`startRead("manual")`） | `lease.acquire{manual}` → `held:true`（校验 epoch）→ 引擎预清理 → `reader.play()`；`held:false`（理论上 manual 必得，含则为异常）→ 朗读通道提示"另一页面正在朗读" |
| 自动朗读（`startRead("auto")`） | `lease.acquire{auto}` → 拒绝时**不报错**，记 `pendingRead`（[AR] 机制复用）+ 记下"因 Lease 挂起"标志 |
| **pending 恢复（增补，F4）** | 收到 `lease.changed{reason:"released"}` 或 `reason:"disconnected"`（**真正空闲通知；`preempting`/`granted` 不触发**）→ **重新执行 `lease.acquire{auto}`**（事件本身不隐含授予权）→ `held:true` → 校验 pending 仍有效：`pendingRead.revision === state.textRevision` 且 `timelyVoice` 仍 ON 且激活态/未被 Stop 取消 → 起播；任一校验失败 → 丢弃 pending |
| `lease.changed{owner:self}`（`granted`） | **不用于恢复**——只有显式 acquire 成功才起播（统一裁定：`released`/`disconnected` → 重新 acquire；`preempting` 期间不得申请） |
| Stop / `timelyVoice` 关闭 / 页面卸载 | **取消 pending** + `lease.release`（幂等；idle 不必持约，减少孤儿占用窗口） |
| `lease.changed` owner≠self 且自己在读 | `reader.stop()`（taskRev++）+ 朗读通道提示"朗读权已移交另一页面" |
| 收到 `owner:other` 且 pending 挂起中 | pending **保留**（等下一次 `reason:"released"`/`"disconnected"`） |

**不做**"全局语音空闲检测"（[R] F6：Web API 无法归因）；Lease 是唯一仲裁。

---

## 7. 手势激活状态定义（问题 4）

沿用 [AR] §3 的 DORMANT/AWAKE + "utterance 事件最终权威"，补充状态在各生命周期事件下的**明确定义表**：

| 事件 | 激活态变化 | 依据 |
|---|---|---|
| 新 Tab 首次加载 | `DORMANT`（`hasBeenActive=false`） | [R] F0：激活不跨 Tab |
| Tab 内任意真实点击 | → `AWAKE`（粘滞，跨分钟、跨失焦） | [R] F0、[H1] C |
| 热键 keydown（Ctrl+Shift+V） | **待实测的优化路径（非激活保证）**：keydown 是可信用户手势，页面**尝试**置 `AWAKE`；但 keydown → `clip.read` RPC → WS 异步往返**之后**调用 `speak()` 是否被 Edge 放行，与"事件本身 trusted"是两件事，**必须在真实 Edge 中实测**（T18/T19 扩展）。无论实测结果，`not-allowed` → 终止清队列 → DORMANT + pendingRead 降级保底**不变** | HTML 激活模型；[H1] 判定铁律 2；评审问题 5 |
| **刷新（reload，同浏览器进程）** | **保持 `AWAKE`**（[H1] §6.2 三次复现：刷新后零点击即放行） | [H1] |
| Edge/浏览器**重启**（新进程） | `DORMANT`（每次启动首次朗读前需一次手势） | [H1] §5、[R] F0 |
| WS 断线重连（非 reload） | 激活态**不变**（页面未重载）；重连不触发朗读 | [AR] R4/冻结规则 7 |
| utterance `onerror:not-allowed` | → `DORMANT`（事件最终权威，可覆盖探针与 keydown 假设） | [AR] §3 |
| utterance `onstart` | → `AWAKE` | [AR] §3 |
| Tab 被 Edge discard 后恢复 | 视同新加载 → `DORMANT`（保守取向；恢复后首次朗读若 not-allowed 自然降级） | [R] §6.1 提示项 |

界面义务（沿用 [AR] D3/D5）：`DORMANT` 且 `timelyVoice=true` 时显示"点击页面任意处启用自动朗读"独立提示；提示清除时机不变（转 AWAKE / onstart）。

**刷新后的完整状态矩阵**（用户要求逐项定义）：

| 状态 | 刷新后 | 新 Tab | 重启后 |
|---|---|---|---|
| 阅读文本 | **空**（B4：不持久化、sync 不恢复、pageId 新生成不补发） | 空 | 空 |
| 激活态 | AWAKE（同进程） | DORMANT | DORMANT |
| Lease | 释放（断连撤销），需重新 acquire | 无 | 无 |
| timelyVoice/音色/语速/uiLang | config 恢复 | config 恢复 | config 恢复 |
| pendingRead | 清空 | 无 | 无 |
| 导入 inflight/pendingDelivery | 页面侧清空；Host 旧 pageId 的 pending 60s TTL 自然过期 | 无 | 无 |
| 连接状态 | 重连 → 已连接 | 新连接 → 已连接 | 重新启动 → 已连接 |

---

## 8. 朗读控制设计（问题 5）

### 8.1 pause/resume：按语音能力分流 + 任务版本守卫（[R] F5）

`pause()` 对在线语音无效（`paused` 恒 false、无 `onpause`，偶发延迟 `interrupted`）。Reader 改为**能力验证式暂停**：

```
pause():
  1. 若在 100ms 首句排队窗口 → 沿用既有逻辑（取消排队 → PAUSED）
  2. opToken++（独立递增计数器，**不等于 taskRev**——G1）
     捕获三元组 guard = {taskRev: readerTaskRevision,
                         leaseEpoch: 当前持有 epoch,
                         opToken}
     调 speechSynthesis.pause()
  3. 200ms 后验证（回调先比对 guard 三元组：
     **三项全部匹配 → 执行验证结果；任一失配 → 直接丢弃**，
     不 cancel、不改 state）：
     a. speechSynthesis.paused = true（本地语音） → native 暂停路径，state=PAUSED
     b. false（在线语音） → 记录断点 idx=currentIndex → cancel()
                            → state=PAUSED，pauseMode="breakpoint"
resume():
  pauseMode="native"     → speechSynthesis.resume()（既有路径）
  pauseMode="breakpoint" → 从句 idx 起 speakSentence(rev, idx)（重读当前句，
                            沿用 cancel 后 100ms 延迟提交约定，同样捕获三元组校验）
```

- **opToken 独立性（G1，实质性修正）**：`taskRev` 识别**任务**是否被替换/终止；`opToken` 识别**某一次异步操作**是否仍有效。同一任务内连续两次 pause/状态转换会得到不同 opToken——若 opToken 直接取 taskRev，同一任务内多个操作 token 相同，**第一次暂停的 200ms 延迟回调无法被识别为过期**。100ms 续读、2s 重试同样各自 `opToken++` 后捕获三元组。

- **200ms 验证窗口的并发保护（评审问题 8）**：窗口内发生 Stop / 导入替换 / 切音色 / Lease 抢占 / 当前句自然结束 → `readerTaskRevision` 已变 → 验证回调作废，**不可能**对新任务执行 `cancel()` 或改写 `readerState`。
- 断点粒度 = **句级**（`onboundary` 字符级断点列为未来增强，不在本期）。
- 验证窗口 200ms 是设计值，2.3 实测后可调；验证期间状态显示"暂停中"，不产生中间态闪烁。
- 不依赖 `onpause` 事件（[R]：在线语音根本不产生）。

### 8.2 行为矩阵（替换 / Stop / 切音色 / 编辑）

| 当前状态 \ 动作 | 导入新文本 | 手动编辑 | Stop | 切换音色 | 暂停→继续 |
|---|---|---|---|---|---|
| idle | 替换文本；ON→自动起播，OFF→仅更新 | 更新文本（不朗读） | 无动作（清 pendingRead） | 仅更新选择 | 无动作 |
| playing | **立即 cancel 旧任务**（taskRev++）→ 替换 → ON→起播新文本（[AR] 规则 2） | **不中断**；`textRevision++`（taskRev **不变**）；朗读继续旧句快照 | cancel + 清队列 → idle；清 pendingRead | 沿用 [AR] R1：中断当前句，从当前句起新音色续播（taskRev++），旧回调记 stale | — |
| paused | 同 playing（先 resume 语义取消再替换） | 不中断断点；`textRevision++`（taskRev 不变） | cancel → idle | 待机态切音色，继续时生效 | — |
| error | 替换 + 重置 error | 更新文本 | 无动作 | 更新选择 | — |

补充规则：
- **编辑不中断朗读**是本设计的明确决策（双版本隔离保证，§5.1）：文本是人的持续输入，逐键 cancel 会把"改一个错字"变成"朗读重启"。朗读快照与权威文本的差异在**下次 Read 或下次导入**时收敛（Read 前 `reader.setText(state.text)` 保证读到最新）。
- 朗读中 Read（重新点击）= 从头读**当前**权威文本（含编辑）：`setText` → `play`。
- 在线语音偶发 `synthesis-failed`（[R] E run2）：**同句自动重试 1 次**（2s 退避）。**重试定时器同样 `opToken++` 后捕获三元组 `{taskRev, leaseEpoch, opToken}`（G1）**：2s 内发生替换文本/Stop/切音色/被抢占/新一次 pause → 任一失配即作废旧重试，不会覆盖新任务；重试发起时再次校验 Lease 仍归自己。**第二次失败（F3）：停止任务 + 清队列 + error 通道 + `release{epoch, voluntary}`（首次失败保留 Lease 等待重试）**——其他 Tab 不被失败任务占住朗读权。

### 8.3 暂停中的导入/编辑

暂停态收到导入 → 按"playing 行"处理（替换 + taskRev++ + 断点作废）；编辑 → 断点保留但 `textRevision++`（taskRev 不变），继续时若 `pauseMode="breakpoint"` 则断点 idx 对**旧句快照**仍有效（编辑不重切句子，见 §5.1），下次 Read 才用新文本。

---

## 9. 错误与连接状态：三通道分离（问题 6）

现状问题：`connText` 二值"未连接"吞掉了 WS 三态；`errorBar` 是唯一错误出口，语音服务错误与 Host 连接错误混在一起。设计为**三个独立展示区，互不冒充**：

### 9.1 通道定义

| 通道 | 数据源 | 状态集 | 展示 |
|---|---|---|---|
| **A 连接**（Host/WS） | `ClipRPC.State` 三态 | `已连接 / 连接中… / 已断开（重试中）` | 状态行 `connText`（保留位置，扩为三态文案） |
| **B 导入**（剪贴板） | `clip.read` 响应 + 定向 `clipboard.changed` 事件到达 | `导入中… / 成功(已导入 N 字) / 内容未变 / 剪贴板为空 / 非纯文本 / 剪贴板被占用 / 已截断(N 字) / 导入失败(未连接)` | 导入按钮旁**专用反馈行**（瞬时提示，成功 2s 消失，错误保留至下次导入） |
| **C 朗读**（TTS） | `readerState` + utterance error + Lease | `待机/朗读中/已暂停/错误(细分: 网络/权限/被中断/被让位/重试中)` | 状态行 `stateText` + `errorBar`（只属于朗读） |

### 9.2 关键裁定

1. **"未连接"只描述通道 A**。TTS 网络错误（`synthesis-failed`）→ 朗读通道"网络错误，点击朗读重试"，**绝不**显示为"未连接"。
2. WS 断开期间点导入 → 通道 B 显示"导入失败：未连接 Host"，同时通道 A 显示"已断开（重试中）"——两处各司其职，允许同时出现。
3. 导入失败（空/非文本/占用）→ **只动通道 B**，不清空阅读区（铁律 3）、不动 errorBar。
4. Lease 被抢/被让位 → 朗读通道"朗读权已移交另一页面"（这是朗读事件，不是连接事件）。
5. 导入等待交付期间断线 → 通道 B 显示"导入中…"（不提前报成功），通道 A 显示断开；补发到达后 B 更新为成功（§4.2 裁定 3）。
6. `timelyVoice` 提示（[AR] D3）、音色提示（[AR] D5）各自独立元素，生命周期不与三通道混用（沿用既有裁定）。
7. **朗读错误归因分层（第二轮评审问题 8）**：
   - `synthesis-failed` 首次 → C 通道"语音服务暂时失败，重试中…"；重试后再失败 → "语音服务不可用，请检查网络或重试"。**不把所有 `synthesis-failed` 永久等同网络故障**——内部日志保留原始 `SpeechSynthesisErrorEvent.error`，供后续区分引擎/网络/权限。
   - **`interrupted` = 引擎级中断**（被外部/新 utterance 打断），**不推断 Lease 已丢失**；Lease 是否丢失只看 `lease.changed`/`sync` 的 epoch 对账，两者独立（T24 断言）。

### 9.3 文案表（中英双语，与既有 STRINGS 同表管理）

| key | zh | en |
|---|---|---|
| connOn / connConnecting / connOff | 已连接 / 连接中… / 已断开（重试中） | Connected / Connecting… / Disconnected (retrying) |
| impPending | 导入中… | Importing… |
| impOk | 已导入 {n} 字 | Imported {n} chars |
| impSame | 已导入 {n} 字（内容未变） | Imported {n} chars (content unchanged) |
| impEmpty | 剪贴板为空，未导入 | Clipboard is empty — nothing imported |
| impNonText | 剪贴板不是纯文本，未导入 | Clipboard is not plain text — nothing imported |
| impBusy | 剪贴板被占用，请重试 | Clipboard busy — try again |
| impTruncated | 文本过长，已截断导入 | Text too long — imported truncated |
| impNoConn | 导入失败：未连接 Host | Import failed: not connected to Host |
| errLeaseLost | 朗读权已移交另一页面 | Reading rights passed to another page |
| errLeaseBusy | 另一页面正在朗读 | Another page is reading |
| errRetry | 语音服务暂态失败，重试中… | Transient speech failure, retrying… |
| errSpeechDown | 语音服务不可用，请检查网络或重试 | Speech service unavailable — check network or retry |

---

## 10. 状态转换表

### 10.1 页面整体状态（**正交五维** + 派生显示；评审问题 9）

五个维度**各自独立、各有所有者**，实现时不得合并为一个总状态：

```
维度1 连接 A:  DISCONNECTED ─open→ CONNECTING ─open→ CONNECTED
               CONNECTED ─close→ DISCONNECTED（1.5s 重试，既有）
维度2 文本 T:  EMPTY ⇄ LOADED（导入/编辑置 LOADED；刷新回 EMPTY）
维度3 朗读 R:  idle ⇄ playing ⇄ paused；playing/paused → error
维度4 激活 G:  DORMANT ⇄ AWAKE（§7 表）
维度5 Lease L: none ⇄ held(self,epoch) ⇄ held(other,epoch)
```

**维度所有者与隔离规则**：

| 维度 | 状态所有者 | 隔离规则（例） |
|---|---|---|
| 连接 A | `rpc.js`（`ClipRPC.State`） | TTS `synthesis-failed` 不得改变连接维度 |
| 文本 T | 页面 `state`（`app.js`） | Lease 被抢不得清空/改写文本维度 |
| 朗读 R | `reader.js` | 连接断开**不隐式改写**朗读状态；断连时的本地 `stop()` 是页面规则定义的**显式安全动作**（§10.2 断连行），不构成维度合并 |
| 激活 G | 页面 + 浏览器实际反馈（事件权威） | Lease/连接变化不影响激活态 |
| Lease L | Host（权威）+ 页面缓存 epoch | Lease 变化不改文本/激活维度 |

### 10.2 朗读状态机（含 Lease epoch 与新 pause 路径）

| 从 | 事件 | 到 | 附带动作 |
|---|---|---|---|
| idle | Read → `acquire{manual}`（**正常不被拒**：现有 holder 则走抢占流程 §6.2） | playing（granted 后） | PREEMPTING 等 ack/300ms 超时 → `{held:true,epoch}` → 预清理 + `setText` + `play()`；**仅协议失败**（WS 异常等）才回 idle + C 通道"另一页面正在朗读/朗读权获取失败" |
| idle | `acquire{auto}` 被拒（存在 holder） | idle | **静默**记 pendingRead，等 `reason:"released"`/`"disconnected"`（§6.3，F4）；不报错、不抢占（T36） |
| idle | 导入（ON、AWAKE、acquire{auto} 获准） | playing | 替换后自动起播（[AR]） |
| idle | 导入（ON、DORMANT） | idle | 尝试 → `not-allowed` → **终止清队列 + 若已持 Lease 立即 `release{epoch,voluntary}` + 清任务 Lease 关联（F2）** → pendingRead + 提示（[AR] §4.3）；**pending 等待期不占 Lease** |
| idle | 导入（OFF） | idle | 仅替换文本 |
| idle | `lease.changed{reason:"released"/"disconnected"}` 且 pending 挂起 | playing/idle | **重新 acquire{auto}** → 校验 pending 有效 → 起播 / 丢弃（§6.3；`preempting`/`granted` 不触发，F4） |
| playing | **导入新文本（内容不同）——F1** | idle →（ON 且 AWAKE、重新取得 Lease 后）playing；OFF → idle | **taskRev++ → cancel 旧任务 + 清旧队列 → 更新文本（textRev++）**；ON 时按 auto 规则**重新申请** Lease（**不沿用旧任务的 epoch、不沿用旧任务的 auto 申请结果**），获准才起播；OFF 只替换不启动新任务（E7/T12 上收进本行） |
| playing | 导入（内容相同） | playing | 不改 textRev、不 cancel、不重复朗读（§4.2 裁定 2；与 F1 行配对） |
| playing | Stop | idle | cancel（taskRev++）+ 清队列 + `release` + 清 pendingRead |
| playing | 自然读完（末句 onend） | idle | `release` |
| playing | pause（native 验证 true） | paused(native) | `speech.pause()` |
| playing | pause（native 验证 false） | paused(breakpoint) | 记 idx → `cancel()` |
| playing | pause 验证窗口内任务被替换/Stop/抢占 | 不变（已换新任务） | 200ms 回调因 opToken 失配**丢弃**（§8.1） |
| paused | resume(native) | playing | `speech.resume()` |
| paused | resume(breakpoint) | playing | 100ms 后 `speakSentence(rev, idx)`（opToken 校验） |
| paused | Stop / 导入新文本 | idle（导入且 ON→playing） | cancel（taskRev++）+ `release`；导入 ON 时按 F1 行**重新申请** Lease |
| playing/paused | `lease.changed` `reason:"preempting"`（自己是旧 holder） | idle | `stop()`（taskRev++）+ 回 `release{epoch, preempt_ack}`；**Lease 已在 PREEMPTING，不得再 speak** |
| playing/paused | `lease.changed` `owner≠self`（`granted`/`disconnected`） | idle | `stop()`（taskRev++）+ 通道 C"朗读权已移交"（无需 ack，撤销已完成） |
| playing | `onerror:synthesis-failed`（第 1 次） | playing（重试中） | **保留 Lease**；记 opToken，2s 后同句重试 1 次（重试前校验 taskRev + epoch + opToken，F3） |
| playing | `synthesis-failed` 重试后**再失败**（F3） | error | 停止任务 + 清队列 + C 通道"语音服务不可用…" + **`release{epoch, voluntary}` + 清任务 Lease 关联**（其他 Tab 可取得朗读权，T23） |
| playing | `onerror:not-allowed`（F2） | error→按 [AR] 降级 | **终止清队列 + 若已持 Lease 立即 `release{epoch, voluntary}` + 清任务 Lease 关联** → DORMANT + pendingRead（**pending 等待期不占 Lease**，Host holder 必须为空，T19/T20） |
| playing | `onerror:network/其他` | error | 通道 C 细分文案；`release` |
| error | Read | playing | 重新 acquire → play |
| 任意 | **WS 断连（页面侧检测到 onclose）** | idle | **页面立即本地 `reader.stop()`（taskRev++），不等 Host 事件**——断连后的明确安全动作（不视为状态维度合并，§10.1 隔离规则不变）；Host 侧同时撤销 Lease + epoch++（`reason:"disconnected"`）；**重连后不得凭缓存 epoch 恢复朗读，必须重新 acquire** |

### 10.3 导入通道状态机（含请求关联与反馈行归属）

**两个概念严格分离（第二轮评审问题 6）**：

- **请求结果**：按 `requestId` 独立记账（`requestResults[requestId] = pending|ok|failed(reason)`）；迟到事件可以完成它——记账不受时间限制。
- **当前反馈行**：**只展示最新一次用户触发的导入请求**（`latestRequestId`）；旧请求的迟到结果**不得改写反馈行**（记账更新，显示不动）。

```
idle ─按钮/热键→ requesting(importOrder=最新; latestRequestId=Rn)
        ├─ok:true→ awaiting-delivery（等待定向事件，通道B="导入中…"）
        │             ├─事件到达(Rn 匹配且 importOrder 为最新)→ done("已导入 N 字"/"内容未变", 2s 回 idle)
        │             ├─事件到达(Rn 但 importOrder 已过期)→ 只记账，文本/反馈行不动（§4.2 裁定 4）
        │             ├─断线→ 重连 sync 对账 → 补发到达 → done（§4.2 裁定 3）
        │             └─3s 无响应→ failed("未连接")（迟到合法事件仍可回 done，仅当 Rn 仍为 latest）
        ├─ok:false(reason)→ failed(对应文案, 保持到下次导入)
        └─超时/断连→ failed(未连接)
done/failed ─新触发(Rn+1)→ requesting（反馈行整体切换到新请求；Rn 的迟到结果只记账）
```

---

## 11. 关键时序图

### 11.1 正常导入 + 手动朗读（OFF，默认）

```
用户            页面                   Host                 Edge TTS
 │ 复制文本      │                      │                     │
 │ 按 Ctrl+Shift+V（preventDefault）    │                     │
 │──keydown───→│ clip.read{requestId:1} │                     │
 │              │─────────────────────→│ OpenClipboard        │
 │              │                      │ GetClipboardData     │
 │              │                      │ (CF_UNICODETEXT)     │
 │              │←─{ok:true,requestId:1,seq,len}──│ 记 pendingDelivery
 │              │←─clipboard.changed{requestId:1,…}（定向）──│
 │ textarea←───│ 内容不同→state.text=…, textRev++ │            │
 │ 通道B"已导入 N 字"                    │                     │
 │ 点击「朗读」 │ lease.acquire{manual}  │                     │
 │              │─────────────────────→│ holder={conn1,e}→{held:true,e}
 │              │ 引擎预清理+reader.play() ──────────────────→ onstart
 │              │←──────────────────────────────────────── onend/idle
 │              │ lease.release{e,voluntary}│                     │
 │              │─────────────────────→│ holder=null(e+1)     │
```

### 11.2 双 Tab 抢占（含 preempting→ack/超时→granted 完成协议；**manual 与 auto 是两条互斥路径，G3**）

**路径 A —— manual（用户点「朗读」，可抢占）：**

```
Tab1(持有者e,朗读中)   页面                 Host                Tab2
 │ playing            │                    │                    │ 用户点「朗读」
 │                    │                    │←─lease.acquire{manual}
 │←─lease.changed{owner:null,e+1,reason:"preempting"}（广播）──│
 │ reader.cancel()+回release{e+1,"preempt_ack"} ──→│ ack 到达(或300ms超时/断连)
 │                    │                    │ 状态 GRANTED→HELD{conn2,e+2}
 │←─lease.changed{owner:conn2,e+2,reason:"granted"}（广播）──│
 │ (若仍残留音频→被 Tab2 预清理切断)          │──{held:true,e+2}→│
 │ (迟到/非法 preempt_ack → 幂等 ok 或不推进)  │                    │ 预清理+reader.play()
```

**路径 B —— auto（自动朗读触发，不可抢占，与路径 A 互斥、不会在 A 之后再发生）：**

```
Tab1(持有者e,朗读中)   页面                 Host                Tab2
 │ playing            │                    │←─lease.acquire{auto}
 │ (完全不受扰)        │                    │──{held:false,e}───→│ 静默挂起 pendingRead
 │ Tab1 释放/断连      │ 广播 reason:"released"/"disconnected" ──→│
 │                    │                    │←─lease.acquire{auto}（重新申请）
 │                    │                    │──{held:true,e'}───→│ 校验 revision/ON → play
```

> 实现提示：**获得 manual Lease 后不得再补申请 auto Lease**；两条路径在代码上是 `startRead("manual")` 与 `startRead("auto")` 两个入口，互不串联。

### 11.3 在线语音暂停/断点续读（带 opToken）

```
页面                    speechSynthesis        备注
 │ pause():opToken++，捕获{taskRev,epoch,opToken} │            │ state→PAUSED(暂)
 │ speech.pause() ──────────→│                 │
 │ 200ms 后校验三元组 ──────→│ 三项全匹配      │ 任一失配（Stop/替换/抢占/新操作）→丢弃
 │ paused? false（在线）─────→│                 │ [R] F5 实测
 │ 记 idx=3, cancel() ──────→│ cancel 生效      │ pauseMode=breakpoint
 │ ……用户点继续……            │                 │
 │ resume():opToken++ 捕获三元组，100ms 延迟 → speak(sentence[3]) →│ onstart → 续读
```

### 11.4 WS 断线重连（冻结规则 7：不重读；导入按对账恢复）

```
页面                Host                     说明
 │←─WS close         │                       │ 通道A→"已断开（重试中）"
 │ **本地立即 stop()**│                       │ 不等 Host 事件的显式安全动作（§10.2 断连行）
 │ (若是holder)      │ 撤销Lease(epoch++,reason:"disconnected")+广播 │ 孤儿场景：他页获权
 │ (若inflight导入)  │ pendingDelivery 保留    │ 通道B保持"导入中…"
 │ 1.5s 重连 ───────→│                       │ 通道A→"连接中…"→"已连接"
 │ sync{pageId,lastEventSeq,inflight} ──────→│ 对账：只补发 seq>lastEventSeq
 │←─clipboard.changed{requestId}（定向补发）   │ 通道B→"已导入 N 字"
 │ (pendingRead 保留) │                       │ 激活态不变（页面未重载）；零朗读提交；
 │                    │                       │ **朗读须重新 acquire，缓存 epoch 作废**
```

### 11.5 冷启动自动朗读（DORMANT 降级 + keydown 待实测路径）

```
用户按热键(新Tab,零点击)  页面              Host
 │──keydown──→│ preventDefault；尝试激活→AWAKE（**待实测**，非保证）
 │             │ clip.read{requestId} ──→│ 读取
 │             │←─定向事件: 新文本          │
 │             │ ON→acquire{auto}→{held:true}
 │             │ reader.play()
 │             ├─实测放行→ onstart（keydown 优化路径成立）
 │             └─not-allowed→ 终止清队列+release{voluntary}(F2)→DORMANT+pendingRead(提示,不报错)
 │ 点击页面任意处│ 激活→AWAKE → 校验 pendingRead.textRevision === state.textRevision
 │             │ → 重新 acquire{auto}（F2 后不得沿用旧 Lease/旧申请结果）
 │             │ → 确认 held:true + epoch 校验
 │             │ → 再次校验 timelyVoice=ON 且 revision 仍匹配
 │             │ → reader.play() → onstart（任一校验失败 → 丢弃 pending，不占 Lease）
```

### 11.6 导入事件丢失与请求级恢复（评审增补）

```
页面                     Host                     说明
 │ clip.read{pageId:P1,requestId:7} ──→│ 读取成功，记 pendingDelivery{P1,7,seq}
 │←─响应{ok:true,requestId:7}          │ 通道B="导入中…"（不提前报成功）
 │ ←─WS 断线（事件未达）                 │ pendingDelivery 保留（内存 TTL 60s）
 │ 1.5s 重连（同一页面，pageId 仍为 P1）─→│
 │ sync{pageId:P1, lastEventSeq, inflight:7} ─→│ 对账
 │←─clipboard.changed{requestId:7}（定向补发）  │ issuedImports 含 7 → 应用
 │ 通道B→"已导入 N 字"                  │
 ── 对比：用户刷新（新 pageId:P2）─────────────│ sync{P2} 无匹配 pending
                                             │ → 不补发，文本为空（B4）
```

---

## 12. RPC / 事件变化清单

### 12.1 变更总表

| 类型 | 名称 | 变更 | 位置 |
|---|---|---|---|
| RPC+ | `clip.read` | **新增**（params **只收 `requestId`**；`pageId` 仅在**首次 WS 连接建立时**随连接绑定，`clip.read` **不接受、也不可修改** `pageId`——G4 消除"首连带 pageId"误读；响应状态不带文本、回显 requestId） | `rpc.cpp` 白名单 + 分发 |
| RPC+ | `lease.acquire` | **新增**（`{priority}`；响应 `{held, owner?, epoch}`） | 同上 |
| RPC+ | `lease.release` | **新增**（`{epoch, reason:"voluntary"|"preempt_ack"}`，幂等；epoch ≠ 当前 → ok 零状态变化，**迟到 ack 不回退新 Lease**；**统一连接身份校验（G2，§6.2 表）：voluntary 须发送连接 = 当前 holder，preempt_ack 须发送连接 = 本事务旧 holder——不满足不得改变状态/epoch/抢占进度**） | 同上 |
| RPC~ | `sync` | **扩展**：返回 `{..., lease:{owner, self, epoch}, import:{pending:[requestId]}}`；**请求侧**接受 `{pageId, lastEventSeq, inflight}` 用于导入对账补发，其中 `pageId` **必须等于该连接绑定值，不得借 sync 切换页面身份**（G4）；**仍不带文本**（状态所有权规则不变） | `rpc.cpp` |
| 事件~ | `clipboard.changed` | **语义变化**：由"监听自动广播"改为"clip.read 成功后的**定向**交付"；载荷 +`requestId`；**Host 不做内容抑制**（每次必发） | `clipboard.cpp` → `rpc.cpp` |
| 事件+ | `lease.changed` | **新增** `{owner, epoch, reason}` 广播；`reason ∈ {released, preempting, granted, disconnected}`（**仅 `released` 触发 auto 重申请**） | `server.cpp` |
| 新增 | `pendingDelivery` | 内存级交付对账表（pageId/requestId/seq/TTL 60s）；**不落盘** | `rpc.cpp`/`AppContext` |
| 删除 | `WM_CLIPBOARDUPDATE` 自动路径 | `clipWorker` 消息循环 + `handleClipboardUpdate`（含其去重）移除；`clipboardReadText` 保留 | `clipboard.cpp` |
| ~~删除~~ | ~~`config.*` 加 `hotkey`~~ | **第一版不改 config**（D5：固定 `Ctrl+Shift+V`，降低配置复杂度；换键需求出现时再立项） | — |
| 不变 | `ping/app.info/config.*` 主体、消息模型（响应/事件分离）、白名单封闭性、testMode 两个方法 | — | — |

白名单净增 3 个方法（5→8），仍在"固定白名单、无剪贴板回写、无执行类方法"的 Stage 1 审计框架内。

### 12.2 对既有冻结条款的修订申请（B7：须评审批准，未批准不实施）

| # | 原条款 | 申请修订为 | 理由 |
|---|---|---|---|
| A | Stage 1 消息模型/产品 RPC 注释："剪贴板**只经事件推送**进入页面" | "文本只经**事件**进入页面不变；新增 `clip.read` 为**触发器**（读取请求），其响应只含状态；事件**定向发给发起连接**（澄清：Stage 1 的事件本就按连接发送，无'必须广播'条款；单连接场景两者等价）" | 消息模型的实质（文本单向、事件载荷）保持；定向是多 Tab 文本独立权威的必要条件（评审问题 1） |
| B | [AR] "无新 RPC 方法"（2.2 附加约束） | 2.3 起新增 `clip.read`/`lease.acquire`/`lease.release` | [R] 实验证明 Lease 必须走 Host/WS（F6）；显式导入必须有触发通道 |
| C | 铁律 3："失败……不动作……不触发错误" | "失败不清空阅读区、不改朗读状态**不变**；新增导入通道的**可见反馈**（非 errorBar）" | 显式用户动作失败必须可见（§9.2-3） |
| D | 需求 2 冻结规则 4"连续相同文本不重复朗读" | 语义不变；**实现位置变更**：Host 不再抑制交付（每次 `clip.read` 必发事件），"不重复朗读"由页面侧内容比较保证（内容相同 → 不增 textRevision、不起播） | 评审问题 2：Host 抑制会让"编辑后再导入同一文本"失效；页面侧比较同样满足冻结规则的用户可见语义 |
| E | `main.cpp` 调用 `clipboardStart()`（持续监听是产品行为） | 产品模式不再启动监听；`--cliptest` 测试模式**保留监听**（既有 Stage 1 part3 测试依赖） | 测试与产品路径分离，测试代码不改（B7）；T28 审计按模式区分 |

---

## 13. 异常场景矩阵

| # | 场景 | 期望行为 | 通道反馈 |
|---|---|---|---|
| E1 | 剪贴板为空时导入 | 不改 `state.text`、不动朗读 | B: "剪贴板为空" |
| E2 | 剪贴板是图片/文件 | 同上 | B: "不是纯文本" |
| E3 | 剪贴板被其他进程短暂占用 | 读取 5 次重试（既有）；仍失败则放弃 | B: "被占用，请重试" |
| E4 | 文本 >48KB | UTF-8 安全截断导入（既有截断逻辑） | B: "已截断"；朗读读截断文本 |
| E5 | **导入 A → 页面编辑 B → 再导入 A（剪贴板仍为 A）** | **Host 必交付**（无内容抑制）；页面比较内容不同 → 替换回 A、rev++、ON 时按规则起播 | B: "已导入 N 字"；连续两次相同内容导入则 B: "已导入 N 字（内容未变）"、rev 不变、不重复朗读 |
| E6 | WS 断开时按热键 | `clip.read` 发不出（rpc.js 拒绝） | A: "已断开" + B: "导入失败：未连接" |
| E7 | 导入到达时正在朗读 | cancel 旧（taskRev++）→ 替换 → ON 起新文本（**已上收为 §10.2 F1 行**；ON 时重新申请 Lease） | C: 状态正常流转 |
| E8 | 导入到达时 DORMANT + ON | 尝试→not-allowed→**终止清队列 + `release{voluntary}`（F2）**→pendingRead；**Host holder 为空**（pending 等待期不占 Lease） | C 无报错 + [AR] 提示 |
| E9 | Tab2 自动朗读 vs Tab1 持约 | acquire{auto} 被拒，不打断 Tab1 | C: 无（静默挂起 pendingRead） |
| E9b | Tab1 释放/**断连**后 Tab2 pending 恢复 | Tab2 收 `reason:"released"` 或 `"disconnected"`（`preempting`/`granted` 不触发，F4）→ **重新 acquire{auto}** → 校验 revision/ON/激活 → 起播（§6.3） | C: 正常起播 |
| E10 | Tab1 朗读中被 Tab2 手动抢占 | `preempting`→`preempt_ack`(300ms 超时强制)→`granted`；Tab1 cancel+ack；Tab2 起播前引擎预清理；epoch 单调递增、stale 回调作废 | C(Tab1): "朗读权已移交" |
| E10b | **抢占超时后旧持有者迟到 ACK** | 幂等 ok，**状态零变化**，新持有者不被撤销/回退（fencing 规则，§6.2） | 无异常；T34 断言 |
| E10c | **非法 ACK（F5）**：非旧 holder 连接、或 epoch ≠ 本 PREEMPTING 事务 | **不推进抢占状态**（返回 ok、记 warn 日志）；事务按原节奏走 ack 或 300ms 超时 | 无异常；T38 断言 |
| E11 | 持有者 Tab 被关闭/崩溃 | Host 断连立即撤销（无 ack 等待） | 他页 `lease.changed`；无孤儿占位 |
| E12 | 持有者刷新 | 同 E11（断连撤销）；重连后需重新 acquire | 无残留 |
| E13 | 在线语音 pause | cancel+断点（§8.1），不依赖 `onpause`；200ms 回调带 opToken | C: "已暂停" |
| E13b | 200ms 验证窗口内 Stop/导入/切音色/被抢占 | opToken 失配 → 验证回调丢弃，不误伤新任务 | 无异常反馈 |
| E14 | 在线语音 `synthesis-failed` 瞬态 | 首次失败**保留 Lease** 等 2s；重试前校验 taskRev+epoch+opToken；**重试再失败 → 停止+清队列+error+`release{voluntary}`（F3）**；重试等待期间替换文本 → 旧重试作废；原始 `error` 留日志 | C: "暂态失败，重试中…"→再失败"语音服务不可用，请检查网络或重试"（§9.2-7）；其他 Tab 可取得朗读权 |
| E15 | 朗读中手动编辑 | 不中断（taskRev 不变）；textRev++；下次 Read 收敛 | 无反馈（正常编辑） |
| E16 | 编辑到空文本后点 Read | 不动作 | 按钮已禁用 |
| E17 | 热键与其他应用冲突 | 窗口聚焦作用域（§17）：他处按下无效果、不被 ClipRead 吞键 | 无 |
| E18 | 热键在 textarea 内按下 | `preventDefault()` → 无浏览器原生粘贴叠加；照常导入（整体替换是导入语义） | B: "已导入 N 字" |
| E19 | 重连后 `sync` 带 lease/导入对账信息 | lease：self 非 owner 且在读 → stop；import：按 `lastEventSeq` 补发未确认事件 | C 若需："朗读权已移交"；B 补显成功 |
| E20 | 双 Host 进程（两个实例） | 各自 Lease/epoch 独立；TTS 按进程隔离（[R] F4） | 无交互 |
| E21 | Edge discard 恢复 Tab | 激活 DORMANT、Lease 已撤销；恢复若重载 → 文本空（同刷新矩阵 §7） | 按 §7 矩阵 |
| E22 | 导入成功但页面未收到事件（响应后、事件前断线） | Host pendingDelivery 保留；页面重连 `sync{pageId,lastEventSeq,inflight}` → 定向补发；**刷新/new pageId → 不补发**（B4） | A: 重连提示；B: "导入中…"→补发后"已导入 N 字" |
| E23 | 快速连续两次导入（响应/事件**乱序**到达） | 各按 `requestId` 关联不错配；**文本应用按 `importOrder`**：只有最新触发的交付可改 `state.text`，旧请求迟到事件只记账（§4.2 裁定 4） | B 只显示最新触发的结果；T33 断言最终文本 = 最后一次导入内容 |
| E24 | 旧持有者冻结不回 ack | 300ms 超时强制移交（host.log `LEASE_FORCE_GRANT`）；新持有者预清理切断残留音频 | T14 竞争断言通过 |
| E25 | **holder 的 WS 断开但 Edge Tab 存活** | 页面检测 onclose → **本地立即 stop()**（不等 Host 事件）；Host 撤销 Lease + epoch++（`disconnected`）；其他 Tab 获权后**不会双重发声** | A: "已断开"；C(Tab1): 朗读停；T35 断言 |
| E26 | **旧请求迟到反馈** | R1 结果迟到（R2 已触发）→ 只更新 `requestResults[R1]`，**不改当前反馈行、不改文本** | B 保持 R2 状态；T37 断言 |
| E27 | 浏览器 `interrupted` vs Lease revoke | `interrupted` 仅记引擎级中断（日志留原始 error）；**不推断 Lease 丢失**——Lease 状态只看 `lease.changed`/epoch | C 不误报"朗读权移交"；§9.2-7 |

---

## 14. 验收用例 T1–T39（2.3/2.4 执行；本阶段仅定义）

| # | 用例 | 步骤 | 断言 |
|---|---|---|---|
| T1 | 显式导入成功（**条件断言，第二轮评审修正**） | 复制文本 → 窗口内按 Ctrl+Shift+V | `clip.read` 响应 ok 且回显 requestId；定向事件到达且 requestId 匹配；**内容与当前不同** → textarea 更新、`textRevision`+1；**内容相同** → 版本不变、不重读；**两种情况通道 B 均显示成功反馈**（"已导入 N 字"/"内容未变"） |
| T2 | 导入-空 | 清空剪贴板 → 按钮导入 | 无事件；文本不变；B"剪贴板为空"；errorBar 不出现 |
| T3 | 导入-非文本 | 复制图片 → 导入 | 同 T2（"非纯文本"） |
| T4 | 导入-占用 | 外部进程持锁剪贴板 → 导入 | 重试后或 B"被占用"；阅读区不清空 |
| T5 | 导入-截断 | 复制 >48KB 文本 → 导入 | 事件 `truncated=true`；B"已截断"；文本为截断版且 UTF-8 完整（无 1007 断连） |
| T6 | **导入-编辑-再导入**（评审修订） | 导入 A → 页面编辑为 B → 再导入 A（剪贴板仍为 A） | **恢复为 A**（Host 无抑制）；rev+1；ON 时按规则起播；另：连续两次相同导入 → 第二次 B"内容未变"、rev 不变、不重复朗读 |
| T7 | 无监听 | **不按任何触发**，外部程序写剪贴板 | 页面**零事件**（持续监听已删除的直接证明） |
| T8 | 热键作用域 + 原生粘贴冲突（评审修订） | ① ClipRead 失焦时按 Ctrl+Shift+V（他应用内）；② textarea 聚焦时按热键 | ① ClipRead 无动作、他应用正常收到按键（不吞键）；② **无浏览器原生粘贴叠加**（preventDefault 生效），仅发生一次 Host 导入 |
| T9 | 热键等价按钮 + 请求关联（评审修订） | 两路径各导一次；再快速连续触发两次导入 | 事件载荷与状态变化逐字段一致；两次导入的事件各按 requestId 关联，无错配（旧结果不冒充新请求） |
| T10 | 编辑权威性 | 手动编辑 textarea → 点 Read | 朗读内容 = 编辑后文本；`reader.sentences` 由新文本切分 |
| T11 | 编辑不中断 + 双版本隔离（评审修订） | 朗读中编辑一个字 | 朗读不停（onend 链不断）；`textRevision`+1 而 **`readerTaskRevision` 不变**；下次 Read 用新文本 |
| T12 | 导入替换朗读 | 朗读中导入新文本 | 旧 cancel（taskRev++，stale 回调被过滤）→ 新文本 ON 时起播、OFF 时仅替换（[AR] T5/T6 回归） |
| T13 | Lease 单页正常 | 单 Tab Read→Stop→Read | acquire/release 配对；epoch 单调递增；host.log 可见 `LEASE_GRANT/REVOKE` 记录 |
| T14 | Lease 手动抢占 + 竞争（评审修订） | Tab1 朗读中，Tab2 点 Read；另构造旧持有者延迟 cancel 的竞争 | Tab1 收 `reason:"preempting"` → cancel+`preempt_ack`（或 300ms 超时强制）；Tab2 获 `granted`（更高 epoch）→ 预清理 → onstart；**同实例仅一方出声**；stale epoch 回调作废 |
| T15 | Lease 自动礼让 + pending 恢复（评审修订） | Tab1 朗读中 Tab2 自动路径被拒 → Tab1 释放**或断连** | Tab2 acquire{auto} 被拒、挂起；Tab1 结束后 Tab2 收 `reason:"released"`/`"disconnected"`（`preempting` 不触发）→ **重新 acquire** → 校验 revision/ON → 自动起播；期间 Stop 则 pending 取消 |
| T16 | Lease 断连撤销 + 本地停止（评审修订） | 持有者直接杀 Tab；另：**断开 holder 的 WS 但保留 Edge Tab 存活** | host.log 撤销记录；他页可 acquire；**Tab 存活分支：页面 onclose → 本地朗读立即停止**，其他 Tab 获权后同实例不双重发声（T35 场景并入此处执行亦可） |
| T17 | Lease 对账 | 持有者刷新后重连 `sync` | 返回 lease{owner,self,epoch}；页面非 owner 在读则 stop |
| T18 | 手势-刷新 + keydown 异步往返实测（评审修订） | 激活后刷新（同进程）→ 导入+ON；另：新 Tab 冷启动**只按热键**（零点击），经真实 RPC/WS 往返 | 零点击起播（[H1] §6.2 回归）；文本从空开始；**keydown→clip.read→事件→speak 异步链是否放行 = 实测记录**（放行→记为优化路径成立；不放行→走 not-allowed 降级即为通过） |
| T19 | 手势-新 Tab + keydown 异步往返实测（评审修订） | 新 Tab 导入+ON（零点击，按热键路径） | 若放行 → onstart；若不放行 → not-allowed → 终止清队列 + **`release{voluntary}` 后 Host holder 为空（F2）** + pendingRead + 提示；**其他 Tab 此时可取得朗读权**；点击后补读（[AR] T4 回归）。两种结果均记录为 §7 实证数据 |
| T20 | 手势-重启 | 重启 Host → 导入+ON | DORMANT 降级同 T19 降级分支（**含 holder 为空断言**）；一次点击后恢复 |
| T21 | 在线语音暂停 + 窗口内竞争（评审修订） | 在线语音朗读中点暂停 → 继续；另在 200ms 验证窗口内执行 Stop/导入/被抢占 | breakpoint 路径续读从当前句 onstart；窗口内竞争时 opToken 失配 → 旧回调丢弃，新任务不受影响 |
| T22 | 本地语音暂停 | 本地语音同操作 | native 路径 `paused=true`，续读无缝（[R] probe3 回归） |
| T23 | 瞬态重试 + 重试窗口竞争 + 最终失败释放（评审修订） | mock/断网瞬时 synthesis-failed（走完两次失败）；另在 2s 等待期间替换文本/Stop | 同句重试 1 次成功、C"重试中"；**等待期间任务变化 → 旧重试作废不执行**；**两次均失败 → error + `release{voluntary}`，Host holder 为空，其他 Tab 可取得朗读权（F3）** |
| T24 | 三通道隔离 | 分别制造：杀 Host / 语义网络错 / 导入空 | A、C、B 各自只动自己的通道；**任何 TTS 错误不出现"未连接"字样**（问题 6 核心断言） |
| T25 | 断线不重读 | 朗读/待机中杀 Host 再拉起 | 重连 sync 后零朗读提交（冻结规则 7 回归） |
| T26 | Lease 被抢让位 + fencing（评审修订） | T14 的 Tab1 侧 | `speakCalls` 不再增长；队列清空；提示出现；epoch 已递增，旧 epoch 异步回调全部作废 |
| T27 | 编辑到空 | 全删文本 → Read | 按钮禁用；无提交 |
| T28 | 静态审计（按模式区分，评审修订） | grep 全仓 | 产品模式：`navigator.clipboard`=0、`SetClipboardData`=0、`SendInput/keybd_event`=0、`localStorage`=0、config 无文本字段、白名单恰为设计集合、`WM_CLIPBOARDUPDATE`=0；**`--cliptest` 模式豁免项单列清单**（监听仅测试模式存在，与产品路径编译/运行期隔离） |
| T29 | 默认关回归 | 新配置启动 | `timelyVoice=false`；导入只更新文本（[AR] T1 回归） |
| T30 | 冻结区零改动 | `git diff v0.1-stage1-freeze -- stage0 stage01` | 无输出（B7） |
| T31 | **导入可靠交付**（评审新增） | 导入后在响应与事件之间断线 → 等重连；另：导入成功后**刷新**页面 | 重连后 sync 对账补发 → 文本到达、B 显示成功；刷新后**不补发**、文本为空（B4） |
| T32 | **Lease 抢占完成协议**（评审新增） | 双 Tab 抢占 + 人为延迟旧持有者 ack | `preempting`→`preempt_ack`/300ms 超时→`granted` 顺序成立；epoch 严格单调；`LEASE_FORCE_GRANT` 日志；同实例仅一方出声 |
| T33 | **导入事件反序到达**（第二轮评审新增） | R1（内容 A）、R2（内容 B）连续触发，Host 侧乱序交付（先 B 后 A 或人为延迟 R1） | 最终 `state.text` = **最后触发的 R2 内容 B**；迟到的 R1 只记账不覆盖（§4.2 裁定 4）；反馈行显示 R2 结果 |
| T34 | **Lease ACK 迟到**（第二轮评审新增） | 300ms 超时授予新 holder 后，旧持有者才回 `preempt_ack` | Host 状态**不回退**，新 holder 仍持最新 epoch；迟到 ack 返回幂等 ok 零状态变化（§6.2 fencing） |
| T35 | **holder WS 断开但 Tab 存活**（第二轮评审新增） | 断开 holder 的 WS 连接，不关闭 Edge Tab | 页面 onclose → **本地朗读立即停止**（不等 Host 事件）；Host 撤销 Lease + epoch++；其他 Tab 获权后**同实例不双重发声**；**断连后旧页面凭缓存 epoch 提交的任何 utterance/speak 请求必须为零（F 补充）** |
| T36 | **manual 与 auto 竞争**（第二轮评审新增） | Tab1 持约时，Tab2 分别发起 manual 与 auto | manual → 走抢占流程（`preempting`→ack/超时→`granted`）；auto → 仅被拒挂起 pending，**不得反向抢占**；与 §6.2/§10.2 状态表一致 |
| T37 | **旧导入反馈迟到**（第二轮评审新增） | R1 超时 failed 后 R2 进行中，R1 迟到成功事件到达 | `requestResults[R1]` 更新为成功（记账），**当前反馈行保持 R2 状态、文本不被 R1 改写**（§10.3） |
| T38 | **非法 Lease ACK（F5，终审新增）** | PREEMPTING 期间：① 由**非旧 holder 连接**发 `preempt_ack`；② 由旧 holder 发 **epoch ≠ 本事务** 的 ACK | 两种情况均**不推进抢占状态**（返回 ok、warn 日志）；事务按原节奏（合法 ack 或 300ms 超时）完成；**其他连接无法伪造 ACK 提前完成抢占**（§6.2 ACK 校验） |
| T39 | **伪造 voluntary release（G2，终审新增）** | Tab1 持有 Lease（epoch=12）；Tab2 经 `sync` 得知 epoch 后发 `lease.release{epoch:12, reason:"voluntary"}` | Host **不释放 Tab1 的 Lease**（连接 ≠ 当前 holder → 幂等/拒绝，状态零变化）；Tab1 仍可正常朗读；Tab2 不能借此获得朗读权；**属 §15 第 2 步门禁测试** |

---

## 15. 文件级实施计划（2.3 授权后执行；本阶段不动任何文件）

| 文件 | 改动 | 依赖/备注 |
|---|---|---|
| `app/host/clipboard.cpp` | 删 `clipWorker`/`handleClipboardUpdate`/`AddClipboardFormatListener` 路径（**含其内容去重**）；保留 `clipboardReadText`；新增 `clipboardReadForRpc(result&)` 薄封装（复用截断+seq 推进，不做内容抑制） | `--cliptest` 模式监听保留（§12.2-E），用编译期或运行期分支隔离 |
| `app/host/clipboard.hpp` | 导出 `clipboardReadForRpc`；注释更新（显式导入、定向交付语义） | |
| `app/host/rpc.cpp` | 白名单 +3；`clip.read{requestId,pageId}`/`lease.acquire`/`lease.release{epoch}` 分发；定向事件发送；`pendingDelivery` 表 + TTL；`sync` 加 lease epoch + 导入对账字段 | Lease/pending 状态放 `AppContext` 或独立 `lease.hpp` |
| `app/host/lease.hpp/cpp`（新） | `holder{connId,epoch}` 状态机（含 PREEMPTING 中间态）+ epoch 单调递增 + `preempting`→`preempt_ack`/300ms 超时→`granted` 协议 + **release 双分支连接身份校验（voluntary=当前 holder、preempt_ack=事务旧 holder，G2/F5）** + **迟到/非法 ACK 幂等 fencing** + 断连钩子 + `lease.changed{reason}` 广播 + host.log 记录 | 挂接点：`server.cpp:wsUnregister`、rpc 分发 |
| `app/host/server.cpp` | 连接表加 connId；**定向发送 `wsSendTo(connId, ...)`**（clipboard.changed 用）；`wsUnregister` 时调 lease 撤销；广播 `lease.changed` | 锁序遵守既有约定（clientsMu/sendMu 不嵌套） |
| `app/host/config.hpp/cpp` | **不改**（D5：第一版固定热键，不进 config） | — |
| `app/web/index.html` | `<pre>` → `<textarea id="requestText">`；加导入按钮 + 导入反馈行 | |
| `app/web/js/app.js` | 导入触发（按钮+keydown+**preventDefault**）与 `clip.read` 处理（issuedImports/inflight/lastEventSeq/对账 sync）；textarea `input` → `state.text`/textRev（**不动 taskRev**）；双版本维护；三通道渲染（§9）；Lease acquire/release/`lease.changed`（epoch 校验、空闲→重新 acquire 的 pending 恢复）接入 `startRead`/stop/error | **不动** [AR] 的 timelyVoice/pendingRead(revision)/手势优先级语义 |
| `app/web/js/reader.js` | **引入 `readerTaskRevision`**（与 textRevision 解耦）+ **独立 `opToken` 递增计数器（G1）**；pause 能力验证 + breakpoint 路径（§8.1，200ms 回调捕获三元组）；synthesis-failed 同句重试（2s，三元组校验）；100ms 续读同样守卫；not-allowed/最终失败触发 release（F2/F3） | metrics 增加 `pauseNative/pauseBreakpoint/retries/staleDrops` 便于断言 |
| `app/web/js/rpc.js` | 三态已具备（`State`），无需改；`sync` 扩字段仅消费端读取；RPC 超时（3s）支持 | |
| `app/web/css/app.css` | textarea、导入反馈行（含"导入中…"）、三通道样式 | |
| `app/tests/r2/`（新） | T1–T39 驱动（沿用 autoplay/clip 范式：PowerShell + `test.event`） | T8/T14/T15/T32–T36/T38/T39 需双 Tab/失焦/竞争/断线编排；T31/T35 需断线注入；T33/T37 需乱序/延迟注入；**T32/T34/T36/T38/T39 属 Host 协议测试，第 2 步即须通过；T31/T33/T37 属导入协议，第 3 步即须通过** |
| 构建 | `embed_web` 重新生成 `web_embed.hpp`（改 web 即触发） | `cmake --build app/build --config Release` |

**建议实施顺序（第二轮评审第五节；Stage 2.3 内部按依赖排序，不新增阶段）**：

1. **Host Lease 核心**：`lease.hpp/cpp`——holder/epoch/`preempting`→ack/超时/断连撤销 + **ACK 双重校验（连接身份 + 事务 epoch，F5）** + host.log。
2. **Lease 确定性测试**：正常释放、manual 抢占、**迟到 ACK（T34）**、**非法 ACK（T38）**、**伪造 voluntary release（T39，G2）**、断连撤销、**manual/auto 竞争（T36）**——Host 侧先闭环，页面未动；**本步通过是进入第 3 步的门禁**。
3. **显式导入协议**：`clip.read`、定向交付、`pendingDelivery`、sync 对账、**乱序保护（importOrder）**；**T31/T33/T37 本步通过**。
4. **页面文本状态**：textarea、双版本、导入反馈行（请求结果/反馈行分离）。
5. **Reader 接入**：Lease 守卫（epoch）、pause 断点（opToken）、重试与延迟回调保护、**not-allowed/最终失败的 Lease 释放（F2/F3）**。
6. **三通道 UI 与整体验收**：T1–T39。

（评审理由：Lease 是多 Tab TTS 互斥的基础设施，必须先在 Host 侧以确定性测试证明抢占协议成立，再接页面，避免 `app.js`/`reader.js` 层返工。**测试门禁：T32/T34/T36/T38/T39 在第 2 步、T31/T33/T37 在第 3 步即须通过，不得全部堆到第 6 步整体验收——否则协议问题发现过晚，返工范围大。**）

**明确不改**：`edge.cpp`/`main.cpp` 启动与清理路径（bug#1 基线）、`utf8.hpp`（bug#2 基线）、`stage0/`、`stage01/`、既有测试文件（`part2/part4/clip/autoplay` 的断言不因本设计失效——`--cliptest` 监听保留使 part3 类回归继续可用）。

---

## 16. 评审决策记录

### 16.1 第一轮评审决议（已确认）

| # | 决策点 | 第一轮评审意见 | 本稿落实 |
|---|---|---|---|
| D1 | `clip.read` 响应不带文本、文本走事件 | **有条件采纳**：增加请求关联和可靠交付 | §4.2 裁定 1/3（requestId + pendingDelivery + sync 对账）；T31 |
| D2 | 编辑不中断在飞朗读 | **采纳**，但必须区分文本版本与朗读任务版本 | §5.1 双版本表；§8 opToken 守卫；T11 |
| D3 | Lease：manual 抢占 / auto 礼让 | **有条件采纳**：增加 epoch 和抢占完成协议 | §6.2 fencing + `preempting`→ack/超时→`granted`（R3 参数化）；§6.3 pending 恢复；T14/T15/T32/T34 |
| D4 | 200ms pause 验证、句级断点 | **有条件采纳**：延迟回调必须有任务版本保护 | §8.1/§8.2（200ms、100ms、2s 全部绑定 taskRev+epoch）；T21/T23 |
| D5 | hotkey 持久化 | **第一版固定 `Ctrl+Shift+V`**，不增加配置复杂度 | §12.1 删除 config 变更；§17 |
| D6 | 冻结条款修订 | **原则批准，但需修订条文**，明确产品行为与测试模式边界 | §12.2 A–E 逐条修订（含 D 的实现位置变更、E 的模式边界）；T28 按模式审计 |
| D7 | 相同文本再次导入 | **修订**：每次显式导入都必须交付；内容相同才不增版本、不重复朗读 | §4.2 裁定 2；E5；T6 |

### 16.2 第二轮待复审点

| # | 决策点 | 本稿建议 | 状态 |
|---|---|---|---|
| R2-1 | 定向交付 + Host 取消内容抑制（§4.2 裁定 1/2） | 采纳 | 待复审 |
| R2-2 | 请求级恢复协议参数（pendingDelivery TTL 60s、sync 携带 pageId/lastEventSeq/inflight、RPC 3s 超时） | 采纳（数值 2.3 可调） | 待复审 |
| R2-3 | 抢占协议细节（ack 等待 300ms、新持有者起播前引擎预清理、epoch 每次状态变更 +1） | 采纳 | 待复审 |
| R2-4 | Lease 空闲通知语义（原拟 `owner:null`） | 采纳；**R3 细化为 reason 枚举；R3-Final（F4）再细化：`released` 与 `disconnected` 均触发重新 acquire，`preempting`/`granted` 不触发**——见 §6.2/§16.4 | 已按 R3-Final 落实，待终审 |
| R2-5 | keydown 激活定位为"待实测优化路径"，T18/T19 双分支均算通过、记录实证 | 采纳 | 待复审 |
| R2-6 | `pageId` 每次页面加载随机生成（不持久化），作为导入对账的页面身份 | 采纳（不违 B4） | 待复审 |

### 16.3 第二轮评审决议与 R3 落实

**第二轮评审决议：架构方向通过；Stage 2.3 编码暂不通过。四项阻塞问题须闭合。**

| 阻塞项 | R3 落实位置 | 状态 |
|---|---|---|
| 1. Lease ACK/release 语义与超时 fencing | §6.2（`reason` 双语义参数化 + 持有者状态机 + 迟到 ACK 零状态变化规则）、§10.2、§11.2、E10b、T34 | 已闭合，待复审 |
| 2. 快速连续导入顺序保护 | §4.2 裁定 4（`importOrder` 页面级权威）、§10.3（反馈行分离）、E23/E26、T33/T37 | 已闭合，待复审 |
| 3. WS 断连本地停止与 Host 撤销一致 | §10.1 隔离规则澄清、§10.2 断连行、§11.4、E25、T16/T35 | 已闭合，待复审 |
| 4. manual acquire 状态转换统一 | §10.2 头两行（manual 走抢占、仅协议失败报错；auto 静默挂起）、T36 | 已闭合，待复审 |
| 补 | T1 条件断言、T33–T37、`owner:null` reason 枚举、通道 C 归因分层、§15 实施顺序 | 已落实，待复审 |

### 16.4 第三轮评审决议与 Stage 2.2-R3 Final

**第三轮评审决议：第二轮四项阻塞问题基本通过；架构方向通过；编码暂不授权——剩余为状态机闭环，做一次小幅修订（F1–F6）形成 R3 Final，之后 Stage 2.2 冻结、单独授权 Stage 2.3。**

| 修订项 | 内容 | 本稿落实 | 状态 |
|---|---|---|---|
| F1 | playing + 导入状态转换 | §10.2 新增 F1 行（内容不同/相同两行）+ paused 行改写；不沿用旧任务 epoch/旧 auto 申请结果；E7 上收 | 已落实 |
| F2 | not-allowed 后释放 Lease | §10.2 两处 not-allowed 行 + §11.5 + E8：`release{voluntary}` + 清任务 Lease 关联；pending 等待期不占 Lease；T19/T20 holder 为空断言 | 已落实 |
| F3 | 最终 synthesis-failed 后释放 Lease | §10.2 拆两行（首败保留 Lease / 再失败释放）+ §8.2 + E14 + T23 扩展 | 已落实 |
| F4 | `disconnected` 同样唤醒 auto pending | §6.2 reason 表、§6.3、§10.2、E9b、T15：`released`/`disconnected` 均触发，`preempting`/`granted` 不触发；重申请后校验 revision/ON/激活 | 已落实 |
| F5 | ACK 校验连接身份 + 事务 epoch | §6.2 ACK 双重校验块 + §12.1 + E10c + 新增 T38（非法 ACK） | 已落实 |
| F6 | pageId 绑定 + importOrder 作用域 | §4.2 裁定 3（连接绑定、切换拒绝 `bad-pageid`）、裁定 4（页面生命周期单调、Host 不理解 importOrder） | 已落实 |
| 补 | 测试门禁 | §15：T32/T34/T36/T38 第 2 步通过、T31/T33/T37 第 3 步通过，不堆到第 6 步 | 已落实 |

**F1–F6 全部落实 → Stage 2.2 可冻结；Stage 2.3 单独授权后按 §15 六步实施（重点：Host Lease 确定性实现与测试）。**

### 16.5 终审决议与冻结（G1–G4）

**终审结论：R3 Final 主体设计通过；架构方向通过；§11–§17 完整性基本通过；四项小修（G1–G4）闭合后 Stage 2.2 正式冻结；不开第四轮架构评审；Stage 2.3 编码授权不自动生效，须单独下达。**

| 终审项 | 结论 | 落实 |
|---|---|---|
| Lease 协议 | 补充连接身份校验 | G2：`voluntary` release 同样校验发送连接 = 当前 holder（§6.2 统一校验表）；T39 伪造释放测试进第 2 步门禁 |
| 异步回调保护 | 明确独立 `opToken` | G1：`opToken` 独立递增（≠ taskRev），三元组 `{taskRev, leaseEpoch, opToken}` 三项全匹配才执行（§8.1/§8.2/§11.3） |
| §11.2 表达 | manual/auto 分支拆画 | G3：路径 A（manual 抢占）/ 路径 B（auto 礼让→等待→重申请）互斥分支 + 实现提示 |
| §11.5 补全 | 手势恢复重新申请 | G4：点击 → AWAKE → 校验 revision → 重新 acquire{auto} → held → 复验 auto 开关/revision → play；`clip.read` 只收 requestId、sync 不得切换 pageId |
| 实施计划 | 六步 + 两道门禁保留 | 第 2 步 T32/T34/T36/T38/**T39**；第 3 步 T31/T33/T37 |

**→ Stage 2.2 设计冻结（本文件为最终交付物）。下一动作：单独授权 Stage 2.3，从 §15 第 1 步（Host Lease 确定性状态机）开始。**

---

## 17. 附：热键作用域专项审查（全局 vs 窗口聚焦）

**结论：采用"仅 ClipRead 窗口获得焦点时生效"（页面 keydown + `preventDefault()`）；第一版固定 `Ctrl+Shift+V`（D5）。**

| 维度 | 全局热键（Host `RegisterHotKey`/低级键盘钩子） | 窗口聚焦热键（页面 keydown，**采纳**） |
|---|---|---|
| 与其他软件冲突 | **高**：注册组合被系统独占，`Ctrl+Shift+V` 类常见组合大概率撞车；钩子方案可规避独占但引入全局键盘钩子的权限/杀软/审计负担；**多 Host 实例争用同一组合键** | **零**：不注册任何系统级热键；他处按键 ClipRead 完全无感（T8） |
| 实现位置 | Host（新线程+消息循环+钩子 + 注册失败处理） | 页面（`keydown` 监听 + `preventDefault`，几行） |
| 与"不模拟按键"边界 | 钩子只读不写，不违 B1；但审计面变大 | 天然满足 |
| 与手势激活协同 | 全局热键到达页面是**事件注入**，`hasBeenActive` 可能不置位 → 自动朗读仍需单独手势 | keydown 是可信事件，页面**尝试**顺带激活——但经异步 RPC/WS 往返后 `speak()` 是否放行**属待实测优化路径**（§7、T18/T19），`not-allowed` 降级保底不变 |
| 用户心智 | "我在任何地方按都能导入"——但导入的文本只在 ClipRead 可见，用户仍需切回来查看 | "切到 ClipRead 按一下"——与"导入后立即看到文本"的动线一致。**（评审裁定：这是产品交互取舍，非技术上天然更优；此取舍可接受，记录为产品决策）** |
| 升级路径 | 保留：若后续确需全局，可在 Host 侧加 `RegisterHotKey`（仅读剪贴板 + 触发同一条 `clip.read` 语义），页面零改动——**本设计的触发器抽象已为此留口** | — |

风险与对策：
- `Ctrl+Shift+V` 在部分环境是"粘贴为纯文本"——keydown 处理器 `preventDefault()` 阻止其原生行为（§5.2，T8-② 断言）；这不等于模拟 Ctrl+V，不违 B1。
- 若实测发现该组合在目标 Edge 版本被占用 → 第一版不支持换键（D5），届时再立项评估进 config。

---

*本文件为 Stage 2.2 设计交付物（**Stage 2.2-R3 Final，已冻结**）：设计文档 + 状态转换表（§10）+ 关键时序图（§11）+ RPC/事件变化清单（§12）+ 异常场景矩阵（§13）+ 验收用例 T1–T39（§14）+ 文件级实施计划（§15）+ 热键专项审查（§17）。三轮评审 + 终审小修全部落实：第一轮四项必改、第二轮四项阻塞 + 补充项、第三轮 F1–F6、终审 G1–G4（见文首四份修订记录与 §16）。**设计冻结；Stage 2.3 编码待单独授权，按 §15 六步实施（第 2/3 步测试门禁前置）。***
