# ClipRead

[English](README.md) | 中文

> 剪贴板朗读工具 —— 复制即读，隐私优先

![ClipRead 界面（中文）](docs/images/clipread-ui-zh.png)

---

## 这是什么

ClipRead 是一个 Windows 桌面小工具：你复制一段文字，它立刻用系统语音朗读出来。阅读文本只存在于页面内存中——**不落盘、不上传、绝不写回剪贴板**。

## 功能

- **剪贴板输入**：复制文本自动载入并可朗读；空文本、图片、非文本内容一律不动作；连续相同文本去重不重复朗读。可在设置中关闭**自动导入剪贴板**——关闭后复制不再改动文本，改用导入按钮、`Ctrl+Shift+V`、直接粘贴或拖放进入。
- **统一设置（草稿 + 单次保存）**：全部配置开关集中在同一个**设置**弹窗——*自动导入*、*过滤 Markdown 符号*、*过滤 URL*（文本导入与处理），以及*读完当前段再接收（autoLock）*、*autoAppend*、*读完清空*（朗读行为），再加上**单次输入上限**与**界面语言**。修改先进入草稿；点击**保存**时一次性提交八个字段（`config.set`）。保存失败保留草稿并提示；**取消**、点击遮罩、按 **Esc** 都丢弃草稿；保存进行中禁止取消。`autoLock` 与 `autoAppend` 互斥（autoLock 优先）。
- **文本自动处理**：**过滤 Markdown 符号**与**过滤 URL** 两个独立开关（默认关、独立持久化，仅影响之后的输入，不改写编辑框或朗读中的当前文本）；基础字符净化（BOM、零宽字符、控制字符）始终开启，以不可交互说明行呈现而非假开关；四个入口（自动广播、手动导入、粘贴、拖放）统一走同一净化管线；URL 过滤边界裁定见 `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`。
- **读完当前段再接收（autoLock，默认关）**：开启后，朗读或暂停期间新的剪贴板自动广播被完全丢弃——不排队、不覆盖、不改写当前文本；**手动导入、`Ctrl+Shift+V`、粘贴、拖放不受限制**，仍可替换文本。文本替换统一走事务：成功替换后终止旧任务或交接新任务，Lease 归属与 Reader 故障状态按设计处理；设计见 `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`。
- **输入规模状态栏 + 设置**：编辑框下方**单行**显示字符计数 `1,286 / 20,000 字符` 与预计朗读时间 `约 N 分钟`（中文约 275 字/分、英文约 165 词/分，混合文本两者相加；免责声明降为悬浮提示），朗读中右侧切换为 `第 12 / 48 句` 与细进度条；设置弹窗可调整**单次输入上限（1,000–50,000，默认 20,000，持久化）**——滑块 + 数值双控件、快捷值档位，并实时联动显示「达到字符上限时的预计朗读时间」（按当前语言与语速换算）。粘贴 / 自动导入 / 快捷键导入任一超限时整体拒绝，状态栏显示 `23,000 / 20,000 字符`、`超出 3,000 字符` 与保留原文说明——**绝不截断、原文保持不变**。
- **逐句朗读**：中英文标点断句，支持暂停 / 继续 / 停止，语速 0.5x–2.0x。
- **语音选择**：语言单选（中文 / English）→ 按 `zh-*` / `en-*` 前缀两级筛选动态语音列表，保留全部地区变体。
- **及时语音（自动朗读，默认关）**：用户主动开启后，新剪贴板文本自动朗读；冷启动未激活时点一下页面即可启用（规则见 `docs/STAGE-2-AUTO-READ-DESIGN.md`）。该开关保留在主窗口，维持即时保存行为。
- **中英双语界面**：标题旁 `EN / 中文` 入口打开设置并定位到语言控件；选择在保存时持久化。
- **单文件桌面版**：一个 `.exe` 即可运行，静态资源编译期内嵌，无需附带 `app/web` 目录。
- **偏好记忆**：音色、语速、界面语言、及时语音开关、六个配置开关与单次输入上限（1,000–50,000）经本地 config 文件持久化；**配置文件绝不保存阅读文本**。

## 安全模型

- 仅监听 `127.0.0.1` 随机端口，随机 64 位十六进制会话令牌（经 URL fragment 传入后立即清除）
- 严格校验 WebSocket `Origin`；HTTP 响应带 CSP（nonce）、`Referrer-Policy`、`nosniff`、`no-store`
- RPC 白名单仅 `ping` / `app.info` / `sync` / `config.get` / `config.set` / `lease.acquire` / `lease.release` / `clip.read`——阅读文本只经 `clipboard.changed` 事件进入；`clip.read` 是触发器、响应只含状态。无剪贴板读/写 RPC、无 shell/文件执行类方法、无测试后门
- 不加载任何远程脚本、不暴露调试端口、无 `--autoplay-policy` 等特权启动参数
- 页面不使用 `localStorage`；无数据库、无剪贴板历史、无录音导出、无云端
- 剪贴板只读铁律：产品代码（`app/`）内零 Win32 剪贴板写入调用（冻结验收 #9，测试助手位于 `tests/`）

## 运行要求

- Windows 10/11 x64，Microsoft Edge（朗读使用 Edge 内置语音）
- 单文件版：双击 `ClipRead.exe`（它会启动 `bin\clipread_host.exe`）；`app/build/Release/` 下的构建产物未纳入版本库

## 构建（开发者）

```powershell
cmake -S app -B app/build -G "Visual Studio 17 2022" -A x64
cmake --build app/build --config Release
```

- CMake 构建 `clipread_host.exe`（部署到 `bin/`）与仓库根目录的 `ClipRead.exe` GUI 启动器
- CMake 自动运行 `scripts/embed-web.ps1`，把 `app/web/**` 重新生成为内嵌资源 `app/host/web_embed.hpp`（可用 `node scripts/verify-embed.js` 校验字节级一致）
- 静态 CRT（`/MT`）：交付的 exe 不依赖目标机器安装 VC 运行时

## 运行与测试

```powershell
# 单文件模式（内嵌资源）——经 GUI 启动器
ClipRead.exe
# 或直接运行
app\build\Release\clipread_host.exe

# 开发模式（磁盘 webRoot，改动即时生效）
app\build\Release\clipread_host.exe app\web $env:TEMP\clipread-run

# 单元测试：共 203 条断言
node app\tests\test-app-task.js        # 101/101
node app\tests\test-reader.js          # 31/31
node app\tests\test-import-fail.js     # 6/6
node app\tests\test-normalize.js       # 65/65

# 集成门禁（串行、无人值守；每次运行清理 ClipRead 测试 profile 上的 Edge）
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\part4-test.ps1    # 70 项
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1      # 18 项
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\r2\run.ps1        # 25 项
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1  # 14 项
```

> **203 条单元断言**与集成门禁断言（part4 70 + clip 18 + r2 25 + autoplay 14，共 127 项）是分开的计数，不得相加成一个「集成」总数。part4 70/70 为当前构建的最新运行结果；其余门禁为既有受理运行结果。

## 目录结构

```
app/web/          页面（index.html、app.js、reader.js、rpc.js、import.js、app.css）
app/host/         C++ 宿主（HTTP/WS 服务、剪贴板监听、Edge 启动、Lease、config RPC）
app/launcher/     GUI 启动器（ClipRead.exe → bin/clipread_host.exe）
app/tests/        测试装置（unit、clip、part4、r2、autoplay…）
docs/             阶段计划、需求与设计文档、可行性报告、图片
scripts/          构建助手（内嵌资源生成/校验）
tests/            跨进程测试助手（如 clip-locker.ps1，位于 app/ 之外）
stage0/ stage01/  冻结的历史基线
```

## 状态

- **Stage 0 / 0.1 / 1** 已冻结：`v0.1-stage1-freeze`（安全基线 + 朗读/语音层 + 两套测试）
- **Stage 2** 需求 1（语音两级筛选）已交付；**2.1** 可行性实验（粘性激活，H1）完成；**2.2** 设计就绪；**2.3** 自动朗读（Lease + 导入协议）已交付
- **2026-12 输入规模**（字符计数 / 朗读时长估算 / 20,000 字符超限拒绝）已交付
- **2026-12 自动导入开关**（在设置中关闭；关闭时宿主**零剪贴板读取**——导入按钮、`Ctrl+Shift+V`、粘贴、拖放仍可用）已交付
- **2026-12 文本自动处理（Stage A）**：过滤 Markdown / 过滤 URL（独立、默认关、持久化）+ 不可交互的基础净化说明行
- **2026-12-19 读完当前段再接收（autoLock）** 批次 C 正式受理；设计 `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`；变更记录 `docs/CHANGELOG.md`
- **2026-12-23 配置交互简化**（`e7ed9eb`）：主窗口五个开关（自动导入、Markdown/URL 过滤、autoLock、autoAppend）迁入设置弹窗；设置改为**草稿 + 单次八字段保存**，保存失败保留草稿，取消 / 遮罩 / Esc 丢弃草稿；移除逐开关乐观事务状态机；标题旁语言入口改为打开设置。已验证：单元 203/203、part4 70/70、Embed 往返一致、Release 构建通过，并完成**独立进程重启持久化**（保存 → 退出 → 重启 → 读取）验收 PASS
- 完整阶段计划见 `docs/STAGE-2-PLAN.md`

## 截图

- 中文界面：`docs/images/clipread-ui-zh.png`
- 英文界面：`docs/images/clipread-ui-en.png`
