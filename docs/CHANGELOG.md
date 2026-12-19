# ClipRead 变更记录

本文件记录已正式验收的里程碑变更；历史阶段细节仍以对应的 `docs/STAGE-*` 报告为准。

## 2026-12-19 — AutoLock C 批

- 产品提交：`cef4d8fa783c9adcd009e6dcc7dc5e96ac53586a`
  - 自动广播统一丢弃门（AutoLock 锁定期 / Reader 故障期），覆盖普通广播、超长与 sync 补发
  - 统一文本替换事务：手动导入、Paste、Drop、自动广播均经同一入口；手动导入 A→B 交接、Paste/Drop 终止旧任务且不自动起播
  - Reader 故障状态与显式恢复；停止/起播异常的安全闭环
  - Host testMode 诊断：`CLIP_MSG` / `CLIP_RESULT` / `CLIP_CONFIG`，用于 AutoImport 边界时序归因（不记录正文）
- 测试提交：`b68093e693c73459fc320b36ea5d1225b2d7cd0c`
  - 单元 U1–U19；S15 集成场景（锁定丢弃、超长隔离、手动导入、Paste/Drop、自然结束、开关归位）
- 验收：
  - 单元四套件 164 项：app-task 62/62、reader 31/31、import-fail 6/6、normalize 65/65
  - 四道集成门禁 113/113：part4 56/56、clip 18/18、r2 25/25、autoplay 14/14；`sync_timeout=0`
  - S11 边界：关闭窗口内 Host 自动读取为零，重新开启后恢复自动读取；`message_time` 仅为消息时间（近似入队时间），不代表剪贴板实际写入时间
- 设计依据：`docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`（R1.2）
