// ClipRead — RPC 分发（固定白名单）
// 消息模型（Stage 1 冻结）：
//   请求 client→host: { id, method, params }
//   响应 host→client: { id, result | error }      ← 仅关联 RPC
//   事件 host→client: { event, seq, data }         ← 无 id，不占用 RPC 关联
#pragma once
#include "minjson.hpp"
#include <string>
#include <mutex>
#include <map>
#include <vector>
#include <atomic>

// Stage 2.3 §4.2 裁定 3：内存级交付对账条目（TTL 60s，不落盘，刷新自然清空）
struct PendingDelivery {
    long long   requestId = 0;
    long long   seq = 0;          // 全局事件序号（sync 对账用）
    std::string text;             // 已按 WS 帧上限截断的 UTF-8 文本
    long long   length = 0;       // 截断前完整长度
    std::string preview;
    bool        truncated = false;
    long long   tMs = 0;          // 记录时刻（GetTickCount64，TTL 判定）
};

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

    // Stage 2.3 §4.2：显式导入交付对账（纯内存；TTL 60s；不落盘——B4）
    std::mutex  importMu;
    std::map<std::string, std::vector<PendingDelivery>> pendingDelivery;  // pageId → 未确认交付
    std::map<long long, std::string> connPageId;                          // connId → 绑定的 pageId（F6）

    // 全局事件序号（lease.changed 与 clipboard.changed 共用同一单调空间）。
    // 页面 sync 对账用 lastEventSeq = 已收事件最大 seq；单连接帧有序 + 单一计数器
    // 才能保证 “收到过 N ⇒ 收到过 ≤N 的全部事件”。两套计数器会破坏该不变式。
    std::mutex  seqMu;
    long long   eventSeq = 0;

    // 测试模式（--gestures 专用；产品模式恒 false）：
    // 允许白名单外的 test.event 方法，仅用于手势集成测试采集事件
    bool testMode = false;

    // Stage 2 autoImport 测试观测点（设计 §2.1.1）：宿主剪贴板读取计数。
    // 仅 testMode 下写 CLIP_READ 日志（不含内容）；产品模式仅原子自增、
    // 零日志。S11 用差值证明「关闭时自动路径根本没碰剪贴板」。
    std::atomic<long long> clipAutoReads{0};    // 自动监听路径（gate 通过后）
    std::atomic<long long> clipManualReads{0};  // clip.read 手动导入路径
};
extern AppContext g_app;

// 取下一个全局事件序号（seqMu 内 +1）。lease/clipboard 事件共用。
long long nextEventSeq();

// serverStop 时调用：等待 testMode 延迟投递线程（clip.read eventDelayMs 测试缝）
void importJoinDelayed();

// 白名单分发；wantClose=true 表示响应发送后关闭该 WS 连接
// connId = 本请求所在 WS 连接标识（Lease 连接身份校验 G2/F5 用，§6.2）
mj::Value rpcDispatch(const mj::Value& req, bool& wantClose, long long connId);

// 白名单快照（诊断输出用）
std::string rpcWhitelistText();
