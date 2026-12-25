// ClipRead — CLEAN-1 专用数据清理能力
// 安全约束（FR-017 / CL-1..CL-15）：
//   - 仅操作 %LOCALAPPDATA%\ClipRead\ 下的已知专用目录；
//   - 默认保留；路径逐级校验 + 拒绝任意一级重解析点；
//   - 外部竞争保护未通过 TC-UNI-12 前，执行入口保持禁用（executionEnabled=false）。
#pragma once
#include <string>

// 检查：路径、是否存在、占用字节数、历史目录标记、是否被占用、执行门禁状态
std::string cleanupInspectJson();

// 执行：当前实现受门禁保护，恒返回 gate-blocked（不删除任何文件）
std::string cleanupExecuteJson();

// 启动期历史目录探测日志（EdgeProfile2/3 只提示，不迁移、不删除）
void cleanupLogLegacyProfiles();
