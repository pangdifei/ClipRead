// ClipRead — 本地 HTTP + WebSocket 服务（仅 127.0.0.1）
// Stage 1 安全要求（对应 STAGE-1-PLAN-REVISION 验收 #1–#4、#13）：
//   - 仅 loopback（bind + accept 双保险）；并发连接上限
//   - 初始令牌经 URL fragment 传递（不进 HTTP 请求/日志）；静态资源与 WS 校验 query token
//   - token 定长比较 + 按 &/= 精确参数解析；HTTP 日志不记录 query
//   - 动态 CSP 响应头（按本次会话端口）+ Referrer-Policy: no-referrer
//   - WS：FIN/掩码/控制帧长度/64KB 帧限校验；深嵌套 JSON 由 minjson 深度限制兜底
//   - 消息模型：{id} 请求-响应 与 {event,seq} 服务端事件分离
#pragma once
#include "minjson.hpp"
#include <string>

// 启动服务（阻塞返回 false 表示失败）
bool serverStart(const std::string& webRoot, std::string& err);
void serverStop();

int  serverPort();
bool serverRunning();

// 广播服务端事件 { event, seq, data }（无 id，不占用 RPC 关联）
void serverBroadcast(const std::string& event, long long seq, const mj::Value& data);

// 安全自检（诊断能力，非产品功能路径）：stdout 输出 + 写 <outDir>/selftest-report.json
// 返回 true = 全部通过
bool serverSelftest(const std::string& outDir);
