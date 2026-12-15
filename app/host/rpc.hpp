// ClipRead — RPC 分发（固定白名单）
// 消息模型（Stage 1 冻结）：
//   请求 client→host: { id, method, params }
//   响应 host→client: { id, result | error }      ← 仅关联 RPC
//   事件 host→client: { event, seq, data }         ← 无 id，不占用 RPC 关联
#pragma once
#include "minjson.hpp"
#include <string>
#include <mutex>

// 应用共享上下文（server / rpc / clipboard / edge / window）
struct AppContext {
    int         port = 0;
    std::string token;                       // 64 hex chars（随机）
    std::string origin;                      // http://127.0.0.1:<port>
    std::string webRoot;
    std::string outDir;

    // 剪贴板状态（clipboard 模块维护；仅作 sync 信息上报，
    // 状态所有权规则：页面阅读文本才是权威，本字段不是状态恢复指令）
    std::mutex  clipMu;
    std::string clipText;
    long long   clipSeq = 0;
    bool        clipHasText = false;

    // Edge 会话（edge 模块维护）
    unsigned long edgePid = 0;

    // 测试模式（--gestures 专用；产品模式恒 false）：
    // 允许白名单外的 test.event 方法，仅用于手势集成测试采集事件
    bool testMode = false;
};
extern AppContext g_app;

// 白名单分发；wantClose=true 表示响应发送后关闭该 WS 连接
// connId = 本请求所在 WS 连接标识（Lease 连接身份校验 G2/F5 用，§6.2）
mj::Value rpcDispatch(const mj::Value& req, bool& wantClose, long long connId);

// 白名单快照（诊断输出用）
std::string rpcWhitelistText();
