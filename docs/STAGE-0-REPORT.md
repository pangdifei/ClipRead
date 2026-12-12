# ClipRead Stage 0 — 技术可行性验证报告

- 日期：2026-12-12
- 状态：**已完成实验，等待人工审查**（按指令未执行 Git 提交）
- 结论先行：**Edge 中 Web Speech API 可用微软在线自然语音；WebView2 不可用（只有 3 个本地语音）。**

---

## 1. 环境信息

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 专业版，Build 26300，64 位 |
| Microsoft Edge | 158.0.4370.61 |
| WebView2 Runtime | Evergreen，158.0.4370.61（与 Edge 同版本，已安装） |
| WebView2 SDK | 1.0.4370.26（NuGet，x64 头文件 + `WebView2LoaderStatic.lib`） |
| 编译器 | MSVC 19.39.33523（VS2022 Professional 14.39） |
| CMake | 已安装（`C:\Program Files\CMake`） |
| Windows SDK | 10.0.22621.0 |
| Edge 策略 | `HKLM\SOFTWARE\Policies\Microsoft\Edge` 下**无任何 TTS 相关策略**（未修改，仅读取） |
| 测试服务 | `127.0.0.1:8899`（Python，本地收集 `/report`） |

测试产物目录：`C:\py--projects\ClipRead\stage0\`
- `page/index.html` — 主测试页（枚举 + 自动套件）
- `page/pause.html` — pause/resume 专项对照页
- `server.py` — 本地收集服务
- `host/` — 最小 C++17 + WebView2 宿主（CMake，Release 编译通过，77 KB）
- `report-*.json` — 各轮原始报告

---

## 2. Edge 语音枚举结果

测试页在**正式 Edge** 中打开（含普通窗口与 `--app` App Mode 两种形态）：

| 运行形态 | 语音总数 | 在线（localService=false） | 本地（localService=true） |
|---|---|---|---|
| Edge 普通窗口（默认 profile） | 325 | 322 | 3 |
| Edge 普通窗口（独立 profile） | 321~324 | 321~324 | 0~3 |
| Edge App Mode（`--app=`） | 324 | 321 | 3 |

在线语音全部为 `Microsoft ... Online (Natural)`，例如：

- 中文：`Microsoft 晓晓 Online (Natural) - Chinese (Mainland)`、`Microsoft 云希 Online (Natural)`、`Microsoft 云扬 Online (Natural)`、粤语/台湾普通话/东北官话/中原官话等共 14 个 zh*
- 英文：`Microsoft Ava/Andrew/Emma/Brian Online (Natural) - English (United States)` 及 Multilingual 版本
- 其余语言覆盖 60+ 语言/地区

关键属性：`localService=false`，`voiceURI` 与 `name` 一致。

`getVoices()` 行为：
- 首次调用可能返回**空数组**，需监听 `voiceschanged`（实测触发，5 秒内就绪）。
- 语音列表会**缓存**：断网后仍返回 324 条（见第 6 节）。

---

## 3. WebView2 语音枚举结果

最小 C++17 宿主（`stage0_host.exe`）加载同一测试页，日志确认：

```
WEBVIEW2_RUNTIME_VERSION=158.0.4370.61
ENV_OK / CONTROLLER_OK
```

| 条件 | 语音总数 | 在线 | 本地 |
|---|---|---|---|
| 默认参数 | **3** | **0** | 3 |
| `--autoplay-policy=no-user-gesture-required` | 3 | 0 | 3 |
| + `--enable-features=EdgeTts,WebSpeechSynthesisOnlineVoices,msEdgeOnlineTTS` | 3 | 0 | 3 |

3 个本地语音为：

| name | lang | localService |
|---|---|---|
| Microsoft Huihui - Chinese (Simplified, PRC) | zh-CN | true |
| Microsoft Kangkang - Chinese (Simplified, PRC) | zh-CN | true |
| Microsoft Yaoyao - Chinese (Simplified, PRC) | zh-CN | true |

结论：**WebView2 与 Edge 使用同一版本 Chromium 内核，但语音枚举结果完全不同（3 vs 324），且尝试额外浏览器参数无法改变结果。** 未发现可用开关把在线语音引入 WebView2。

---

## 4. 实际在线语音验证证据

判定方式：不依赖 `name` 猜测，而是**实际朗读 + 记录事件**，并做断网对照（见第 6 节）。

Edge 自动测试日志（原始）：

```
[05:36:10.237] speak() 调用
[05:36:11.269] onstart  (延迟 1032 ms) voice=Microsoft 晓晓 Online (Natural) - Chinese (Mandarin, Simplified)
[05:36:15.998] onend  (总耗时 5761 ms)
```

断网时同一语音立即失败（`synthesis-failed`，508 ms），恢复网络后再次成功（`onstart` 1671 ms）。**证明该语音依赖微软在线服务，不是本地合成。**

自动播放策略：默认策略下首次 `speak()` 返回 `error=not-allowed`（Chromium 需用户手势）；加 `--autoplay-policy=no-user-gesture-required` 后通过。**ClipRead 正式应用必须由用户点击触发首次朗读**（或在宿主中设置该浏览器参数，需在 Stage 1 权衡）。

---

## 5. 中英文及功能测试结果

完整自动套件（Edge 在线语音，原始报告 `report-edge-full.json`）：

| 测试项 | 结果 | 证据 |
|---|---|---|
| 中文在线朗读 | **PASS** | onstart 1410ms → onend 5884ms |
| 英文朗读 | **PASS** | onstart 335ms → onend 3838ms |
| 中英混合朗读 | **PASS** | onstart 396ms → onend 4701ms |
| rate/pitch/volume 生效 | **PASS**（事件层面） | rate=1.5 pitch=1.2 vol=0.6 正常朗读完成，2546ms |
| 暂停/继续 | **FAIL** | `pause()` 后 `speechSynthesis.paused` 始终为 `false`，继续朗读 |
| 停止（cancel） | **PASS** | `cancel()` → `onerror error=interrupted` |
| 长文本持续朗读 | **PASS** | 1920 字，12s 后 `speaking=true`、未中断 |

App Mode 对照（`report-appmode.json`）：7 项中同样 6 PASS / 暂停 FAIL，结论一致。

### pause/resume 专项对照（关键差异）

| 环境 | 语音 | pause() 结果 |
|---|---|---|
| Edge（在线） | Microsoft 晓晓 Online (Natural) zh-CN | `paused=false`（立即与 1s 后均 false），持续朗读 ❌ |
| WebView2（本地） | Microsoft Huihui（localService=true） | 1s 后 `paused=true`，`resume()` 后恢复朗读 ✅ |

**限制：Chromium 系（Edge）对在线语音不支持 `speechSynthesis.pause()/resume()`；本地语音支持。** 这直接影响 ClipRead Stage 3/4 的"暂停/继续"设计，必须在正式架构决策时处理（见第 8 节建议）。

---

## 6. 网络异常测试结果

方法：仅针对测试用 Edge 实例加 `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"` 造成 DNS 黑洞，不改动系统网络。

| 阶段 | 语音枚举 | 朗读结果 |
|---|---|---|
| 断网中 | 324（缓存，不受影响） | `onerror synthesis-failed`，508ms 失败 |
| 网络恢复后（同一 profile） | 324 | `onstart` 1671ms → `onend` 6221ms，恢复正常 |

结论：
- 断网时**语音列表不会消失**（缓存），不能用 `getVoices()` 判断网络可用性。
- 断网朗读失败为**明确的 `synthesis-failed` 错误事件**，可在 UI 中给出"在线语音不可用"提示。
- 恢复网络后无需重启即可正常朗读。

附：代理法（`--proxy-server=127.0.0.1:9`）**未能**阻断 Edge 在线语音，说明 TTS 通道不走该代理设置——如需真实断网验证应使用 DNS/防火墙层面手段。

---

## 7. 关键限制

1. **WebView2 无法获得微软在线自然语音**（3 个本地语音 vs Edge 324 个）。未发现可通过参数、SDK 选项或现有策略开启。
2. **在线语音不支持 pause/resume**（Edge 实测 `paused` 恒为 false）；本地语音支持。
3. **自动播放策略**：无用户手势时 `speak()` 返回 `not-allowed`。
4. **断网时语音列表仍显示在线语音**，必须以朗读错误事件判定可用性。
5. `getVoices()` 首次可能为空，必须处理 `voiceschanged`。
6. 未覆盖项（如实记录）：
   - rate/pitch/volume 只做了事件级验证，未做声学效果人工试听；
   - 未测试 5000/20000 字超长文本（仅 1920 字）；
   - 未测试 WebView2 断网场景（其本就无在线语音，无意义）；
   - 未验证 Edge 私有接口或逆向 TTS 端点（按指令禁止）；
   - 未修改任何系统策略/注册表（仅只读检查）。

---

## 8. 最终技术路线建议

**Stage 0 判定：WebView2 路线不满足"微软在线自然语音"这一核心价值，触发停止条件，等待人工决策。**

三个候选路线（按推荐顺序）：

### 方案 A — Edge App Mode + C++ Native Host（推荐评估）
宿主启动 `msedge.exe --app=<本地页面>`，原生窗口由 Edge 提供，宿主负责启动、单实例、配置、托盘等。
- ✅ 已实测：324 语音、在线朗读全部功能 PASS（除 pause）、与普通 Edge 完全一致。
- ✅ 不需要 WebView2 SDK，窗口仍是独立"应用"形态（无地址栏）。
- ⚠️ 代价：窗口样式控制受限（无边框/置顶/透明需对 Edge 顶层窗口做窗口样式处理，稳定性一般）；JS↔C++ 双向通信需改用 `--remote-debugging-port`（CDP）或本地 WebSocket 中转，Native Bridge 白名单要重新设计；Edge 更新可能影响行为。
- ⚠️ pause/resume 在线语音同样不支持（这是语音通道本身的限制，与宿主无关）。

### 方案 B — WebView2 + 仅本地语音（放弃在线自然语音）
- ✅ 架构最干净、窗口控制最完整、通信最可靠。
- ❌ 失去 ClipRead 的核心差异点（只有 Huihui/Kangkang/Yaoyao 等 SAPI 语音），产品价值大幅下降。

### 方案 C — WebView2 + 云端 TTS API（如 Azure Speech）
- ✅ 音质可控、无 pause 限制（音频流可自行控制播放/暂停）、窗口控制完整。
- ❌ 需要 API Key 与付费额度、需要网络账号体系、与"免费利用 Edge 在线语音"的初衷不同。
- 0.1 阶段不建议引入。

**待人工决策的问题：**
1. 选 A 还是 B（或 C）？
2. 在线语音不支持 pause/resume，产品上如何处理：隐藏暂停按钮 / 用"停止+从当前位置重读"近似 / 只对本地语音显示暂停？
3. 是否授权做一次只读之外的验证（例如临时测试 Edge 策略 `ConfigureOnlineTextToSpeech` 对 WebView2 的影响——需要写注册表并会还原）？

**按 Stage 0 指令：验证完成即停止，不进入 Stage 1，不执行 Git 提交，等待审查。**
