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

// 定向发送服务端事件给单个连接（Stage 2.3 §4.2 裁定 1：clipboard.changed 只发
// 发起 clip.read 的连接）。connId 不在连接表（已断线）→ 返回 false，不发。
// 帧体锁外构造；连接表快照与发送分属 clientsMu/sendMu，两锁不嵌套。
bool serverSendTo(long long connId, const std::string& event, long long seq,
                  const mj::Value& data);

// 引导页 GET / 被取次数（bug#1 启动核验：页面是否真正加载；原子计数线程安全）
long serverPageFetchCount();

// 共享日志：stdout + <outDir>/host.log（与内部 logLine 同实现，供启动/诊断路径用）
void serverLog(const std::string& msg);

// 安全自检（诊断能力，非产品功能路径）：stdout 输出 + 写 <outDir>/selftest-report.json
// 返回 true = 全部通过
bool serverSelftest(const std::string& outDir);
