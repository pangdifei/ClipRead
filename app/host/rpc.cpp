#include "rpc.hpp"
#include "config.hpp"
#include "server.hpp"

#include <windows.h>

#include <fstream>

AppContext g_app;

// ---------------------------------------------------------------------------
// 产品 RPC 白名单（Stage 1）：ping / app.info / sync / config.get / config.set
//   - 不提供剪贴板读取或回写 RPC：剪贴板只经事件推送进入页面，
//     杜绝“刷新后从剪贴板重新拉取并恢复阅读状态”的通道（页面内存文本唯一权威）
//   - 无回读/回写测试 RPC（测试专用入口已按审查移除）
//   - 无测试专用 HTTP 入口（已按 P0-5 删除）
//   - 无任何 shell / 文件执行类方法
// 部分实现进度：部分1 = ping/app.info/sync/config.*。
// ---------------------------------------------------------------------------
static const char* kWhitelist[] = {
    "ping",
    "app.info",
    "sync",
    "config.get",
    "config.set",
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

mj::Value rpcDispatch(const mj::Value& req, bool& wantClose) {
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
        mj::Value r = mj::Value::makeObject();
        r.set("connected", mj::Value::makeBool(true));
        std::lock_guard<std::mutex> lk(g_app.clipMu);
        r.set("seq", mj::Value::makeNumber(static_cast<double>(g_app.clipSeq)));
        mj::Value clip = mj::Value::makeObject();
        clip.set("hasText", mj::Value::makeBool(g_app.clipHasText));
        clip.set("seq", mj::Value::makeNumber(static_cast<double>(g_app.clipSeq)));
        // 文本可能很大：sync 只带长度与前缀摘要，完整内容由 clipboard.changed 事件推送
        clip.set("length", mj::Value::makeNumber(static_cast<double>(g_app.clipText.size())));
        clip.set("preview", mj::Value::makeString(g_app.clipText.substr(0, 80)));
        r.set("clipboard", clip);
        resp.set("result", r);
        return resp;
    }

    if (method == "config.get") {
        AppConfig cfg;
        configLoad(cfg);
        mj::Value r = mj::Value::makeObject();
        r.set("voiceURI", mj::Value::makeString(cfg.voiceURI));
        r.set("rate", mj::Value::makeNumber(cfg.rate));
        resp.set("result", r);
        return resp;
    }

    if (method == "config.set") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        AppConfig cfg;
        configLoad(cfg);
        cfg.voiceURI = p->getString("voiceURI", cfg.voiceURI);
        double rate = p->getNumber("rate", cfg.rate);
        if (rate >= 0.5 && rate <= 2.0) cfg.rate = rate;   // 合理范围钳制
        bool ok = configSave(cfg);
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(ok));
        resp.set("result", r);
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
