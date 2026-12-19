# ClipRead

[English](README.md) | 中文

> 剪贴板朗读工具 — 复制即读，隐私优先

![ClipRead 界面（中文）](docs/images/clipread-ui-zh.png)

---

## 这是什么

ClipRead 是一个 Windows 桌面小工具：你复制一段文字，它立刻用系统语音朗读出来。阅读文本只存在于页面内存中——**不落盘、不上传、绝不写回剪贴板**。

## 功能

- **剪贴板输入**：复制文本自动载入并可朗读；空文本、图片、非文本内容一律不动作；连续相同文本去重不重复朗读；主窗口「文本自动处理」区可关闭**自动导入剪裁版**（默认开）——关闭后复制不再改动文本，改由导入按钮、`Ctrl+Shift+V`、直接粘贴或拖放进入
- **文本自动处理**（Stage 2+，主窗口开关 + 基础净化说明行）：**过滤 Markdown 符号**与**过滤 URL** 两个独立开关（默认关、独立持久化、合并式写入，仅影响之后的输入，不改写编辑框或朗读中的当前文本）；基础字符净化（BOM、零宽字符、控制字符）始终开启，以不可交互说明行呈现而非假开关；四个入口（自动广播、手动导入、粘贴、拖放）统一走同一净化管线；URL 过滤边界裁定见 `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`
- **读完当前段再接收（autoLock，默认关）**：开启后，朗读或暂停期间新的剪贴板自动广播被完全丢弃——不排队、不覆盖、不改写当前文本；**手动导入、`Ctrl+Shift+V`、粘贴、拖放不受锁定限制**。文本替换统一走事务：成功替换后终止旧任务或交接新任务，Lease 归属与 Reader 故障状态按设计处理；设计见 `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`
- **输入规模状态栏 + 设置**（2026-12）：编辑框下方**单行**显示字符计数 `1,286 / 20,000 字符` 与预计朗读时间 `约 N 分钟`（中文约 275 字/分、英文约 165 词/分，混合文本两者相加；免责声明降为悬浮提示），朗读中右侧切换为 `第 12 / 48 句` 与细进度条；标题栏「设置」弹窗可调整**单次输入上限（1,000–50,000，默认 20,000，持久化）**——滑杆 + 数值双控件、快捷值档位，并实时联动显示「达到字符上限时的预计朗读时间」（按当前语言与语速换算）。粘贴 / 自动导入 / 快捷键导入任一路径超限时整体拒绝，状态栏显示 `23,000 / 20,000 字符`、`超出 3,000 字符` 与保留原文说明——**绝不截断、原有文本保持不变**
- **逐句朗读**：中英文标点断句，支持暂停 / 继续 / 停止，语速 0.5x–2.0x
- **语音选择**：语言单选（中文 / English）→ 按 `zh-*` / `en-*` 前缀两级筛选动态语音列表，保留全部地区变体
- **及时语音（自动朗读，默认关）**：用户主动开启后，新剪贴板文本自动朗读；冷启动未激活时点一下页面即可启用（详细规则见 `docs/STAGE-2-AUTO-READ-DESIGN.md`）
- **中英双语界面**：标题旁 `EN / 中文` 按钮一键切换，选择持久化
- **单文件桌面版**：一个 `.exe` 即可运行，静态资源编译期内嵌，无需附带 `app/web` 目录
- **语音与输入偏好记忆**：音色、语速、界面语言、及时语音开关、单次输入上限（1,000–50,000）经本地 config 文件持久化；**配置文件绝不保存阅读文本**

## 安全模型

- 仅监听 `127.0.0.1` 随机端口，随机 64 位十六进制会话令牌（经 URL fragment 传入后立即清除）
- 严格校验 WebSocket `Origin`；HTTP 响应带 CSP（nonce）、`Referrer-Policy`、`nosniff`、`no-store`
- RPC 白名单仅 `ping` / `app.info` / `sync` / `config.get` / `config.set`——无剪贴板读写 RPC、无 shell/文件执行类方法、无测试后门
- 不加载任何远程脚本、不暴露调试端口、无 `--autoplay-policy` 等特权启动参数
- 页面不使用 `localStorage`；无数据库、无剪贴板历史、无录音导出、无云端
- 剪贴板只读铁律：产品代码（`app/`）内零 Win32 剪贴板写入调用（冻结验收 #9，测试助手位于 `tests/`）

## 运行要求

- Windows 10/11 x64，Microsoft Edge（朗读使用 Edge 内置语音）
- 单文件版：双击 `ClipRead.exe`（或 `bin\clipread_host.exe`）即可；`app/build/Release/` 下的构建产物未纳入版本库

## 构建（开发者）

```powershell
cmake -S app -B app/build -G "Visual Studio 17 2022" -A x64
cmake --build app/build --config Release
```

- 构建时 CMake 自动运行 `scripts/embed-web.ps1`，把 `app/web/**` 重新生成为内嵌资源 `app/host/web_embed.hpp`（可用 `node scripts/verify-embed.js` 校验字节级一致）
- 静态 CRT（`/MT`）：交付 exe 不依赖目标机器的 VC 运行库

## 运行与测试

```powershell
# 单文件模式（内嵌资源）
app\build\Release\clipread_host.exe

# 开发模式（磁盘 webRoot，改动即时生效）
app\build\Release\clipread_host.exe app\web $env:TEMP\clipread-run

# 单元测试（四套件，合计 164 项）
node app\tests\test-app-task.js        # 62/62
node app\tests\test-reader.js          # 31/31
node app\tests\test-import-fail.js     # 6/6
node app\tests\test-normalize.js       # 65/65

# 四道集成门禁（串行；全部可无人值守；每次运行自动清理 ClipRead 测试 profile 的 Edge 进程）
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\part4-test.ps1   # 56 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1    # 18 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\r2\run.ps1      # 25 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1 # 14 checks
```

> 单元测试 164 项与集成门禁 113 项是两套独立统计，不能相加为同一个“集成断言”数字。

## 项目结构

```
app/web/          页面（index.html、app.js、reader.js、rpc.js、import.js、app.css）
app/host/         C++ 宿主（HTTP/WS 服务、剪贴板监听、Edge 启动、Lease、config RPC）
app/tests/        测试装置（unit、clip、part4、r2、autoplay…）
docs/             阶段计划、需求与设计文档、可行性报告
scripts/          构建辅助（内嵌资源生成/校验）
tests/            跨进程测试助手（如 clip-locker.ps1，位于 app/ 之外）
stage0/ stage01/  冻结的历史基线
```

## 项目状态

- **Stage 0 / 0.1 / 1** 已冻结：`v0.1-stage1-freeze`（安全基线 + 阅读与语音层 + 两套测试）
- **Stage 2 需求 1**（语音两级筛选）已交付；**2.1** 可行性实验（sticky activation，H1）已完成；**2.2** 设计文档就绪；**2.3** 自动朗读（Lease + 导入协议）已交付
- **2026-12 输入规模**（字符计数 / 时长预估 / 20,000 字符超限拒绝）已交付：四道门禁全绿（clip 18/18、part4 22/22、r2 25/25、autoplay 14/14）
- **2026-12 自动导入开关**（主窗口「文本自动处理」区可关自动导入；关闭后宿主零剪贴板读取，导入按钮 / `Ctrl+Shift+V` / 直接粘贴 / 拖放仍可用）已交付
- **2026-12 文本自动处理（Stage A）**：主窗口「自动导入剪裁版 / 过滤 Markdown 符号 / 过滤 URL」三开关（后两者默认关、独立持久化）+ 基础净化说明行；`config.get` 迟到响应不覆盖用户已切换字段（逐字段操作标记）；`stripUrls` 边界修复见 `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`；**已正式验收通过（基线 `cbaee72`）**，五道门禁全绿（unit：normalize 65/65 + reader 8/8 + import-fail 6/6、part4 48/48、clip 18/18、r2 25/25、autoplay 14/14）
- **2026-12-19 读完当前段再接收（autoLock）C 批正式验收**：产品 `cef4d8fa783c9adcd009e6dcc7dc5e96ac53586a`、测试 `b68093e693c73459fc320b36ea5d1225b2d7cd0c`；完成自动广播丢弃门、统一文本替换事务、Reader 故障状态/恢复与 Host testMode 诊断；单元测试四套件 164 项（app-task 62 + reader 31 + import-fail 6 + normalize 65）全部通过；四道集成门禁 113/113 PASS（part4 56/56、clip 18/18、r2 25/25、autoplay 14/14），`sync_timeout=0`；设计见 `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`，变更记录见 `docs/CHANGELOG.md`
- 详细阶段计划见 `docs/STAGE-2-PLAN.md`
