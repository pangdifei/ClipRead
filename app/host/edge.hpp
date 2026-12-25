// ClipRead — Edge App Mode 生命周期（Stage 1 部分 2）
// 安全要求（STAGE-1-PLAN-REVISION P0-4 / P1-1）：
//   - 路径探测：x64/x86 安装路径 + App Paths 注册表；找不到给出明确错误，不使用不确定路径
//   - 启动参数：App Mode + 独立 profile；无 --autoplay-policy 特权参数；无 CDP/远程调试端口
//   - 进程身份：优先保存 CreateProcess 句柄；PID + CreateTime 双重核验覆盖清理链路每个目标；
//     身份无法确认 → 宁可不杀（绝不误杀用户自己的 Edge）
//   - Job Object（KILL_ON_JOB_CLOSE）仅作补充手段，须经 --part2test 实测
#pragma once
#include <string>

// 探测 Edge 可执行文件；找不到返回空串并给出明确 err（列出探测过的位置）
std::wstring edgeFindPath(std::wstring& err);

// Edge 文件版本（测试环境记录用）
std::string edgeVersion();

// 下一次 launch 是否附加 Job Object（默认 true；--part2test 实验验证其语义）
void  edgeSetJobEnabled(bool enable);
bool  edgeJobEnabled();

// 启动 Edge App 模式窗口；成功保存根进程句柄/PID/创建时间
bool  edgeLaunch(const std::string& url, std::wstring& err);

// 最近一次启动参数（URL 的 #fragment 已剥离，绝不含会话令牌）
std::string edgeLaunchArgsSanitized();

// 最近一次 launch 实际使用的 profile 目录（UTF-8；未 launch 时为空）
std::string edgeProfileDir();

// 专用 UDD 绝对路径（未 launch 时也按固定规则计算：%LOCALAPPDATA%\ClipRead\EdgeProfile）
std::string edgeProfilePath();

// 专用 UDD 当前是否被 Edge 占用（独占 lockfile 探测；用于启动前 fail-closed 与清理保护）
bool edgeProfileInUse();

// 根进程存活（经句柄核验）
bool  edgeRootAlive();
unsigned long edgeRootPid();
std::string edgeRootCreateTimeIso();

// 枚举并记录当前后代进程（身份：句柄钉住 + 父链锚定 + exe 匹配），返回 JSON 数组
std::string edgeChildrenJson();

// 身份核验后的清理：逐目标 PID+CreateTime 核验 → 只杀已确认身份者；
// 返回 JSON：{ killed:[...], skipped:[...], rootDead:bool, residual:int }
std::string edgeCleanupAll();

// Job 实验（测试专用）：快照成员 pid+createTime → 关闭 job 句柄（KILL_ON_JOB_CLOSE）
// → 等待后核验成员是否全部退出。返回仍存活数（-1 = job 未启用）；detail 写 JSON
int  edgeJobCloseKill(std::string& detail);
// 当前 job 成员快照 JSON（[{pid,createTime}]），count 返回成员数
std::string edgeJobMembersJson(int& count);

// 诊断 JSON（根 pid、创建时间、句柄存活、job 状态、路径、版本、启动参数）
std::string edgeDiagnosticsJson();
