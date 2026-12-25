#include "rpc.hpp"
#include "config.hpp"
#include "lease.hpp"
#include "server.hpp"
#include "utf8.hpp"
#include "clipboard.hpp"
#include "cleanup.hpp"

#include <windows.h>

#include <algorithm>
#include <fstream>
#include <thread>

AppContext g_app;

// ---------------------------------------------------------------------------
// 全局事件序号 + testMode 延迟投递线程（Stage 2.3 §4.2 / §15 第 3 步）
// ---------------------------------------------------------------------------
long long nextEventSeq() {
    std::lock_guard<std::mutex> lk(g_app.seqMu);
    return ++g_app.eventSeq;
}

// clip.read 的 eventDelayMs 测试缝：把事件帧延迟到后续事件之后送达（乱序注入）。
// 仅 testMode 可达；serverStop() 会 join（线程只 Sleep + serverSendTo，无其它状态）。
namespace {
std::mutex        g_delayMu;
std::vector<std::thread> g_delayThreads;
}

void importJoinDelayed() {
    std::vector<std::thread> ts;
    {
        std::lock_guard<std::mutex> lk(g_delayMu);
        ts.swap(g_delayThreads);
    }
    for (auto& t : ts) if (t.joinable()) t.join();
}

namespace {
// config.get / config.set 共用的权威配置序列化（config.set 成功时回传给页面，
// 页面采用 Host 归正后的值，不自行复制互斥规则）。
mj::Value configToJson(const AppConfig& cfg) {
    mj::Value r = mj::Value::makeObject();
    r.set("voiceURI", mj::Value::makeString(cfg.voiceURI));
    r.set("rate", mj::Value::makeNumber(cfg.rate));
    r.set("timelyVoice", mj::Value::makeBool(cfg.timelyVoice));
    r.set("uiLang", mj::Value::makeString(cfg.uiLang));
    r.set("maxInputChars", mj::Value::makeNumber(cfg.maxInputChars));
    r.set("autoImport", mj::Value::makeBool(cfg.autoImport));
    r.set("stripMarkdown", mj::Value::makeBool(cfg.stripMarkdown));
    r.set("stripUrls", mj::Value::makeBool(cfg.stripUrls));
    r.set("autoLock", mj::Value::makeBool(cfg.autoLock));
    r.set("autoAppend", mj::Value::makeBool(cfg.autoAppend));
    r.set("clearAfterRead", mj::Value::makeBool(cfg.clearAfterRead));
    return r;
}
}

// 白名单：产品方法 10 个（Stage 1 五个 + Stage 2.3 lease×2 + clip.read + cleanup×2）
//   - 文本只经 clipboard.changed 事件进入页面；clip.read 是触发器，响应只含状态
//   - 无剪贴板回写、无执行类方法（Stage 1 审计框架不变）
// 部分实现进度：部分1 = ping/app.info/sync/config.*；Stage 2.3 第1步 = lease.*；第3步 = clip.read。
// ---------------------------------------------------------------------------
static const char* kWhitelist[] = {
    "ping",
    "app.info",
    "sync",
    "config.get",
    "config.set",
    "lease.acquire",     // Stage 2.3 §6.2：TTS Owner Lease 申请
    "lease.release",     // Stage 2.3 §6.2：{epoch, reason:"voluntary"|"preempt_ack"}
    "clip.read",         // Stage 2.3 §4.2：显式导入触发器 {requestId}；文本走定向事件
    "cleanup.inspect",   // CLEAN-1：只读检查（路径/体积/占用/门禁状态）
    "cleanup.execute",   // CLEAN-1：受门禁保护；未通过 TC-UNI-12 前恒 gate-blocked
};

std::string rpcWhitelistText() {
    std::string s;
    for (const char* m : kWhitelist) {
        if (!s.empty()) s += ", ";
        s += m;
    }
    return s;
}

static bool methodAllowed(const std::string& m) {
    for (const char* x : kWhitelist) if (m == x) return true;
    // 仅 --gestures 测试模式开放事件采集/结束通道；产品构建路径恒 false
    if (g_app.testMode && m == "test.event") return true;
    if (g_app.testMode && m == "test.done") return true;
    return false;
}

static mj::Value rpcError(const mj::Value* id, int code, const std::string& msg) {
    mj::Value e = mj::Value::makeObject();
    e.set("code", mj::Value::makeNumber(code));
    e.set("message", mj::Value::makeString(msg));
    mj::Value r = mj::Value::makeObject();
    if (id) r.set("id", *id); else r.set("id", mj::Value::makeNull());
    r.set("error", e);
    return r;
}

// ---------------------------------------------------------------------------
// clip.read 读取与失败分类（§4.3：复用 clipboardReadText；分类逻辑自包含，
// 不改动 clipboard.cpp 的既有实现）。reason 对应设计 §4.2 失败枚举：
//   "empty" | "non-text" | "busy" | "disconnected-clipboard"
// ---------------------------------------------------------------------------
static constexpr size_t kMaxImportText = 256 * 1024;  // 传输帧防御（正常不可达：
                                                       // 输入先经配置上限拒绝，
                                                       // 接受文本 ≤ 200KB + 转义余量；
                                                       // 256KB 覆盖 50,000 字符 × 4 字节 UTF-8）

static bool clipReadForImport(std::string& text, std::string& reason) {
    // autoImport 观测点（设计 §2.1.1）：手动路径被触发即证明开关不影响 clip.read。
    // 仅 testMode 写日志；计数在入口（本函数一旦调用就会触碰剪贴板）。
    if (g_app.testMode) {
        long long n = g_app.clipManualReads.fetch_add(1) + 1;
        serverLog("CLIP_READ path=manual n=" + std::to_string(n));
    }
    // 1) 打开探测 + 格式分类（区分空剪贴板与非文本格式）
    bool opened = false;
    for (int i = 0; i < 5 && !opened; ++i) {
        if (OpenClipboard(nullptr)) opened = true;
        else Sleep(15);
    }
    if (!opened) { reason = "busy"; return false; }
    UINT formats = CountClipboardFormats();
    bool cfText = IsClipboardFormatAvailable(CF_UNICODETEXT) != 0;
    CloseClipboard();
    if (formats == 0)  { reason = "empty"; return false; }
    if (!cfText)       { reason = "non-text"; return false; }

    // 2) 正式读取（复用既有只读实现：5 次重试 + 1MB 上限 + UTF-8 安全截断）
    if (clipboardReadText(text, 1024 * 1024)) {
        reason.clear();
        return true;
    }
    // 3) 读取失败再分类：格式已消失 → 空；CF 在但内容为空串 → 空；否则被占用
    if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) { reason = "empty"; return false; }
    opened = false;
    for (int i = 0; i < 5 && !opened; ++i) {
        if (OpenClipboard(nullptr)) opened = true;
        else Sleep(15);
    }
    if (!opened) { reason = "busy"; return false; }
    bool hasContent = false;
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    if (h) {
        const wchar_t* w = static_cast<const wchar_t*>(GlobalLock(h));
        if (w) { hasContent = wcslen(w) > 0; GlobalUnlock(h); }
    }
    CloseClipboard();
    reason = hasContent ? "busy" : "empty";
    return false;
}

mj::Value rpcDispatch(const mj::Value& req, bool& wantClose, long long connId) {
    wantClose = false;
    std::string method = req.getString("method");
    const mj::Value* idv = req.find("id");

    mj::Value resp = mj::Value::makeObject();
    if (idv) resp.set("id", *idv); else resp.set("id", mj::Value::makeNull());

    if (!methodAllowed(method)) {
        return rpcError(idv, -32601, "method not allowed (not in whitelist)");
    }

    if (method == "ping") {
        mj::Value r = mj::Value::makeObject();
        r.set("pong", mj::Value::makeBool(true));
        r.set("serverTime", mj::Value::makeNumber(static_cast<double>(GetTickCount64())));
        resp.set("result", r);
        return resp;
    }

    if (method == "app.info") {
        mj::Value r = mj::Value::makeObject();
        r.set("name", mj::Value::makeString("ClipRead"));
        r.set("version", mj::Value::makeString("1.0.0"));
        r.set("pid", mj::Value::makeNumber(static_cast<double>(GetCurrentProcessId())));
        r.set("edgePid", mj::Value::makeNumber(static_cast<double>(g_app.edgePid)));
        resp.set("result", r);
        return resp;
    }

    if (method == "sync") {
        // 重连状态同步：只上报 Host 侧信息。
        // 状态所有权规则（冻结）：页面当前阅读文本是唯一权威状态；
        // 本返回值中的剪贴板状态仅是信息，不是状态恢复指令，
        // 页面不得用它覆盖自己较新的阅读状态。
        //
        // Stage 2.3 §4.2 裁定 3（F6）：请求侧可携带 {pageId, lastEventSeq, inflight}
        //   - pageId：本连接首次提供即绑定；之后不同值 → {ok:false, reason:"bad-pageid"}
        //   - lastEventSeq：页面已收事件最大 seq；Host 将 seq > lastEventSeq 的
        //     pendingDelivery 定向补发，seq ≤ lastEventSeq 视为已确认 → 删除
        //   - inflight：页面诊断用（权威 pending 列表由 Host 返回，不据此改状态）
        std::string pageId;
        long long lastEventSeq = -1;
        {
            const mj::Value* p = req.find("params");
            if (p) {
                pageId = p->getString("pageId", "");
                const mj::Value* le = p->find("lastEventSeq");
                if (le && le->type == mj::Value::Number)
                    lastEventSeq = static_cast<long long>(le->number);
            }
        }

        bool badPageId = false;
        if (!pageId.empty()) {
            std::lock_guard<std::mutex> li(g_app.importMu);
            auto it = g_app.connPageId.find(connId);
            if (it == g_app.connPageId.end()) g_app.connPageId[connId] = pageId;
            else if (it->second != pageId)    badPageId = true;
        }

        mj::Value r = mj::Value::makeObject();
        r.set("connected", mj::Value::makeBool(true));
        if (badPageId) {
            // F6：不得借 sync 切换页面身份
            r.set("ok", mj::Value::makeBool(false));
            r.set("reason", mj::Value::makeString("bad-pageid"));
            resp.set("result", r);
            return resp;
        }
        {
            std::lock_guard<std::mutex> lk(g_app.clipMu);
            r.set("seq", mj::Value::makeNumber(static_cast<double>(g_app.clipSeq)));
            mj::Value clip = mj::Value::makeObject();
            clip.set("hasText", mj::Value::makeBool(g_app.clipHasText));
            clip.set("seq", mj::Value::makeNumber(static_cast<double>(g_app.clipSeq)));
            // 文本可能很大：sync 只带长度与前缀摘要，完整内容由 clipboard.changed 事件推送
            clip.set("length", mj::Value::makeNumber(static_cast<double>(g_app.clipText.size())));
            // 摘要同样必须是完整 UTF-8：重连后的 sync 若带半个汉字，浏览器会立刻
            // 以 1007 关掉连接（表现为重连循环、状态恒为“未连接”）
            clip.set("preview", mj::Value::makeString(utf8SafeTruncate(g_app.clipText, 80)));
            r.set("clipboard", clip);
        }
        // Stage 2.3 §12.1：Lease 状态信息（页面重连对账用；非状态恢复指令）
        r.set("lease", leaseSnapshot(connId));

        // ---- 导入对账（§4.2 裁定 3）：TTL 清扫 → 确认删除 → 未确认定向补发 ----
        mj::Value pendingArr = mj::Value::makeArray();
        if (!pageId.empty()) {
            std::vector<PendingDelivery> toResend;
            {
                std::lock_guard<std::mutex> li(g_app.importMu);
                long long now = static_cast<long long>(GetTickCount64());
                auto it = g_app.pendingDelivery.find(pageId);
                if (it != g_app.pendingDelivery.end()) {
                    std::vector<PendingDelivery> keep;
                    for (auto& e : it->second) {
                        if (now - e.tMs > 60000) continue;                  // TTL 60s → 删
                        if (lastEventSeq >= 0 && e.seq <= lastEventSeq) continue;  // 已确认 → 删
                        keep.push_back(e);
                        pendingArr.push(mj::Value::makeNumber(static_cast<double>(e.requestId)));
                        if (lastEventSeq >= 0) toResend.push_back(e);       // 页面说没收到 → 补发
                    }
                    if (keep.empty()) g_app.pendingDelivery.erase(it);
                    else              it->second = std::move(keep);
                }
            }
            // 补发在 importMu 之外做（serverSendTo 内部取 clientsMu/sendMu）
            for (auto& e : toResend) {
                mj::Value d = mj::Value::makeObject();
                d.set("requestId", mj::Value::makeNumber(static_cast<double>(e.requestId)));
                d.set("text", mj::Value::makeString(e.text));
                d.set("length", mj::Value::makeNumber(static_cast<double>(e.length)));
                d.set("preview", mj::Value::makeString(e.preview));
                d.set("truncated", mj::Value::makeBool(e.truncated));
                serverSendTo(connId, "clipboard.changed", e.seq, d);
            }
        }
        mj::Value import = mj::Value::makeObject();
        import.set("pending", pendingArr);
        r.set("import", import);

        resp.set("result", r);
        return resp;
    }

    if (method == "config.get") {
        AppConfig cfg;
        configLoad(cfg);
        resp.set("result", configToJson(cfg));
        return resp;
    }

    if (method == "config.set") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        AppConfig cfg;
        const bool cfgLoaded = configLoad(cfg);         // 失败时不推断旧状态
        const bool autoImportBefore = cfg.autoImport;   // testMode 诊断：切换时点
        cfg.voiceURI = p->getString("voiceURI", cfg.voiceURI);
        double rate = p->getNumber("rate", cfg.rate);
        if (rate >= 0.5 && rate <= 2.0) cfg.rate = rate;   // 合理范围钳制
        // 需求 2.2：合并式写入——缺字段保持原值（向后兼容旧页面）
        cfg.timelyVoice = p->getBool("timelyVoice", cfg.timelyVoice);
        // 界面语言：配置层规范值；兼容旧值 "zh"，缺字段保持原值
        {
            std::string lang = p->getString("uiLang", cfg.uiLang);
            if (lang == "zh" || lang == "zh-CN") cfg.uiLang = "zh-CN";
            else if (lang == "en") cfg.uiLang = "en";
        }
        // 单次输入上限：合并式写入 + 整数范围钳制（缺字段保持原值）
        {
            const mj::Value* mc = p->find("maxInputChars");
            if (mc && mc->type == mj::Value::Number) {
                double d = mc->number;
                long long n = static_cast<long long>(d);
                if (static_cast<double>(n) == d) {
                    if (n < 1000) n = 1000;
                    if (n > 50000) n = 50000;
                    cfg.maxInputChars = static_cast<int>(n);
                }
            }
        }
        // 自动导入开关：合并式写入——仅字面 bool 生效，缺字段保持原值（D2）
        {
            const mj::Value* ai = p->find("autoImport");
            if (ai && ai->type == mj::Value::Bool) cfg.autoImport = ai->boolean;
        }
        // Stage 2.x 文本过滤：合并式写入——仅字面 bool 生效，缺字段保持原值
        {
            const mj::Value* sm = p->find("stripMarkdown");
            if (sm && sm->type == mj::Value::Bool) cfg.stripMarkdown = sm->boolean;
            const mj::Value* su = p->find("stripUrls");
            if (su && su->type == mj::Value::Bool) cfg.stripUrls = su->boolean;
            const mj::Value* al = p->find("autoLock");
            if (al && al->type == mj::Value::Bool) cfg.autoLock = al->boolean;
        }
        // Stage 2.x autoAppend / clearAfterRead：合并式写入——仅字面 bool 生效，
        // 缺字段保持原值（D1.5 §6.1）
        const mj::Value* aa = p->find("autoAppend");
        const mj::Value* cr = p->find("clearAfterRead");
        const bool autoAppendSet = (aa && aa->type == mj::Value::Bool);
        if (autoAppendSet) cfg.autoAppend = aa->boolean;
        if (cr && cr->type == mj::Value::Bool) cfg.clearAfterRead = cr->boolean;
        // 互斥归正（D1.5 §1/§6.1）：只保存一次。
        // - 仅显式 autoAppend=true → 关闭 autoLock（页面单字段写入的主路径）
        // - 仅显式 autoLock=true   → 关闭 autoAppend
        // - 两者同时显式 true      → autoLock 优先（与加载归正一致）
        const mj::Value* al2 = p->find("autoLock");
        const bool autoLockSet = (al2 && al2->type == mj::Value::Bool);
        if (autoAppendSet && autoLockSet) {
            if (cfg.autoAppend && cfg.autoLock) cfg.autoAppend = false;
        } else if (autoAppendSet) {
            if (cfg.autoAppend) cfg.autoLock = false;
        } else if (autoLockSet) {
            if (cfg.autoLock) cfg.autoAppend = false;
        } else if (cfg.autoAppend && cfg.autoLock) {
            cfg.autoAppend = false;
        }
        bool ok = configSave(cfg);
        const DWORD configTick = (ok && g_app.testMode) ? GetTickCount() : 0;
        if (ok && cfgLoaded && g_app.testMode && cfg.autoImport != autoImportBefore) {
            // 仅 testMode：记录 autoImport 实际保存成功后的切换时点（与
            // CLIP_MSG.message_time / process_tick 同一 GetTickCount 时钟域）
            serverLog(std::string("CLIP_CONFIG autoImport=") +
                      (cfg.autoImport ? "1" : "0") +
                      " tick=" + std::to_string(configTick));
        }
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(ok));
        if (ok) r.set("config", configToJson(cfg));   // 归正后的权威配置（字段级 patch 后）
        resp.set("result", r);
        return resp;
    }

    // ---- Stage 2.3 第1步：TTS Owner Lease（设计 §6.2）----
    if (method == "lease.acquire") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        std::string priority = p->getString("priority", "auto");
        if (priority != "manual" && priority != "auto")
            return rpcError(idv, -32602, "priority must be manual|auto");
        // manual 走抢占完成协议（可能等待旧持有者 ack，上限 300ms）；
        // auto 有 holder 即拒绝（页面挂起 pendingRead，不抢占）
        resp.set("result", leaseAcquire(connId, priority));
        return resp;
    }

    if (method == "lease.release") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        long long epoch = static_cast<long long>(p->getNumber("epoch", -1));
        std::string reason = p->getString("reason", "");
        if (epoch < 0) return rpcError(idv, -32602, "epoch required");
        if (reason != "voluntary" && reason != "preempt_ack")
            return rpcError(idv, -32602, "reason must be voluntary|preempt_ack");
        // 恒返回 ok：G2/F5 连接身份校验不满足时为幂等零状态变化（T38/T39）
        resp.set("result", leaseRelease(connId, epoch, reason));
        return resp;
    }

    // ---- Stage 2.3 第3步：显式导入触发器（设计 §4.2 / §4.3）----
    // 契约：params 只收 requestId（G4：不接受 pageId，连接身份由首次 sync 绑定）；
    //       响应只含状态不含文本；文本经定向 clipboard.changed 事件交付发起连接。
    if (method == "clip.read") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        long long requestId = static_cast<long long>(p->getNumber("requestId", -1));
        if (requestId < 0) return rpcError(idv, -32602, "requestId required");

        std::string pageId;
        {
            std::lock_guard<std::mutex> li(g_app.importMu);
            auto it = g_app.connPageId.find(connId);
            if (it == g_app.connPageId.end())
                return rpcError(idv, -32602, "pageId not bound (sync{pageId} first)");
            pageId = it->second;
        }

        // 测试缝（仅 testMode；产品路径恒不读取这些参数）：
        //   respDelayMs  — 同步延迟响应（T37：页面侧 RPC 3s 超时后迟到成功）
        //   eventDelayMs — 异步延迟事件帧（T33：乱序交付注入）
        //   hold         — 只记 pendingDelivery 不发事件（T31：响应后断线注入）
        //   mockText     — 替代剪贴板读取（测试不触碰系统剪贴板）
        long long respDelayMs = 0, eventDelayMs = 0;
        bool hold = false;
        std::string mockText;
        bool hasMock = false;
        if (g_app.testMode) {
            respDelayMs  = static_cast<long long>(p->getNumber("respDelayMs", 0));
            eventDelayMs = static_cast<long long>(p->getNumber("eventDelayMs", 0));
            hold = p->getBool("hold", false);
            const mj::Value* mv = p->find("mockText");
            if (mv && mv->type == mj::Value::String) { hasMock = true; mockText = mv->str; }
        }
        if (respDelayMs > 0) Sleep(static_cast<DWORD>(respDelayMs));
        // 读取（B1/B3：只读、零写入；失败分类 → 页面通道 B 反馈，不改任何状态）
        std::string text, reason;
        bool readOk;
        if (hasMock) {
            text = mockText;
            readOk = !text.empty();
            if (!readOk) reason = "empty";
        } else {
            readOk = clipReadForImport(text, reason);
        }
        if (!readOk) {
            serverLog("CLIP_READ rid=" + std::to_string(requestId) +
                      " delay=" + std::to_string(respDelayMs) + " -> " + reason);
            mj::Value r = mj::Value::makeObject();
            r.set("ok", mj::Value::makeBool(false));
            r.set("requestId", mj::Value::makeNumber(static_cast<double>(requestId)));
            r.set("reason", mj::Value::makeString(reason));
            resp.set("result", r);
            return resp;
        }

        // 单次输入上限（2026-12 需求；2026-12 UI 整理后为可配置值）：超限 →
        // 拒绝并上报实际字符数（码点），不组帧、不发交付事件、绝不截断——
        // 原文本保留在页面侧不被替换。
        size_t chars = utf8Length(text);
        AppConfig limCfg;
        configLoad(limCfg);
        if (chars > static_cast<size_t>(limCfg.maxInputChars)) {
            serverLog("CLIP_READ rid=" + std::to_string(requestId) +
                      " -> too-long chars=" + std::to_string(chars) +
                      " limit=" + std::to_string(limCfg.maxInputChars));
            mj::Value r = mj::Value::makeObject();
            r.set("ok", mj::Value::makeBool(false));
            r.set("requestId", mj::Value::makeNumber(static_cast<double>(requestId)));
            r.set("reason", mj::Value::makeString("too-long"));
            r.set("chars", mj::Value::makeNumber(static_cast<double>(chars)));
            resp.set("result", r);
            return resp;
        }

        // 交付准备：全局事件序号 → clip 预览信息 → pendingDelivery 记账
        long long seq = nextEventSeq();
        serverLog("CLIP_READ rid=" + std::to_string(requestId) +
                  " delay=" + std::to_string(respDelayMs) +
                  " hold=" + (hold ? "1" : "0") + " -> ok len=" +
                  std::to_string(text.size()) + " seq=" + std::to_string(seq));
        long long fullLen = static_cast<long long>(text.size());
        std::string textToSend = utf8SafeTruncate(text, kMaxImportText);
        bool truncated = (textToSend.size() != text.size());
        std::string preview = utf8SafeTruncate(text, 80);
        {
            std::lock_guard<std::mutex> lk(g_app.clipMu);
            // clipText 仅为 sync 信息预览（§4.2 裁定 2：不再影响交付）
            g_app.clipText = text;
            g_app.clipHasText = true;
            g_app.clipSeq = seq;
        }
        {
            std::lock_guard<std::mutex> li(g_app.importMu);
            long long now = static_cast<long long>(GetTickCount64());
            auto& q = g_app.pendingDelivery[pageId];
            // TTL 清扫 + 上限保护（纯内存防御；正常页面每次导入都会确认/刷新）
            q.erase(std::remove_if(q.begin(), q.end(),
                                   [&](const PendingDelivery& e) { return now - e.tMs > 60000; }),
                    q.end());
            if (q.size() >= 64) q.erase(q.begin());
            PendingDelivery e;
            e.requestId = requestId;
            e.seq = seq;
            e.text = textToSend;
            e.length = fullLen;
            e.preview = preview;
            e.truncated = truncated;
            e.tMs = now;
            q.push_back(std::move(e));
        }

        // 定向交付：只发给发起该 requestId 的连接（裁定 1）；不做内容抑制（裁定 2）
        if (!hold) {
            mj::Value d = mj::Value::makeObject();
            d.set("requestId", mj::Value::makeNumber(static_cast<double>(requestId)));
            d.set("text", mj::Value::makeString(textToSend));
            d.set("length", mj::Value::makeNumber(static_cast<double>(fullLen)));
            d.set("preview", mj::Value::makeString(preview));
            d.set("truncated", mj::Value::makeBool(truncated));
            if (g_app.testMode && eventDelayMs > 0) {
                std::lock_guard<std::mutex> lk(g_delayMu);
                g_delayThreads.emplace_back([connId, seq, d, eventDelayMs] {
                    Sleep(static_cast<DWORD>(eventDelayMs));
                    serverSendTo(connId, "clipboard.changed", seq, d);
                });
            } else {
                serverSendTo(connId, "clipboard.changed", seq, d);
            }
        }

        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(true));
        r.set("requestId", mj::Value::makeNumber(static_cast<double>(requestId)));
        r.set("seq", mj::Value::makeNumber(static_cast<double>(seq)));
        r.set("length", mj::Value::makeNumber(static_cast<double>(fullLen)));
        r.set("truncated", mj::Value::makeBool(truncated));
        resp.set("result", r);
        return resp;
    }

    // CLEAN-1：专用数据清理（inspect 只读；execute 受门禁保护）
    if (method == "cleanup.inspect" || method == "cleanup.execute") {
        std::string raw = (method == "cleanup.inspect") ? cleanupInspectJson()
                                                       : cleanupExecuteJson();
        mj::Value v;
        std::string e;
        if (!mj::parse(raw, v, e)) return rpcError(idv, -32603, "cleanup result invalid");
        resp.set("result", v);
        return resp;
    }

    // 手势集成测试事件采集（仅 testMode；产品路径不可达）
    if (method == "test.event") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        bool ok = false;
        {
            std::ofstream f(g_app.outDir + "/gesture-events.jsonl",
                            std::ios::app | std::ios::binary);
            if (f) { f << mj::dump(*p) << "\n"; ok = f.good(); }
        }
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(ok));
        resp.set("result", r);
        return resp;
    }

    // 手势测试结束通道（仅 testDone 时可达）：宿主进入清理并正常退出
    if (method == "test.done") {
        serverStop();
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(true));
        resp.set("result", r);
        return resp;
    }

    return rpcError(idv, -32601, "method not allowed");
}
