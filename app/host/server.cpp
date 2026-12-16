#include "server.hpp"
#include "rpc.hpp"
#include "lease.hpp"
#include "utf8.hpp"
// 内嵌资源用 \ooo（固定 3 位八进制）转义非 ASCII 字节；其后紧跟的十进制
// 数字属正常内容字节，MSVC C4125 提示无害——按标准 3 位即终止，字节精确。
#pragma warning(push)
#pragma warning(disable: 4125)
#include "web_embed.hpp"   // 单文件桌面版：内嵌 app/web 静态资源（磁盘缺失时回退）
#pragma warning(pop)

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <string>
#include <vector>
#include <map>
#include <set>
#include <mutex>
#include <thread>
#include <atomic>
#include <fstream>
#include <sstream>
#include <algorithm>
#include <random>
#include <cstring>

#pragma comment(lib, "ws2_32.lib")

// ============================================================================
// 常量
// ============================================================================
static const size_t kMaxFrameBytes = 64 * 1024;    // WS 单帧上限
static const size_t kMaxHttpBody   = 1024 * 1024;  // HTTP body 上限
static const size_t kMaxHttpHeader = 16 * 1024;
static const int    kMaxConnections = 8;           // 并发连接上限（Stage 1 新增）

// ============================================================================
// 日志（绝不记录 query / 令牌）
// ============================================================================
static std::mutex g_logMu;
static std::string g_outDirForLog;

static std::string nowStamp() {
    SYSTEMTIME st;
    GetLocalTime(&st);
    char buf[40];
    std::snprintf(buf, sizeof(buf), "%02d:%02d:%02d.%03d",
                  st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    return buf;
}

static void logLine(const std::string& msg) {
    std::string line = "[" + nowStamp() + "] " + msg;
    {
        std::lock_guard<std::mutex> lk(g_logMu);
        std::printf("%s\n", line.c_str());
        std::fflush(stdout);
        if (!g_outDirForLog.empty()) {
            std::ofstream f(g_outDirForLog + "/host.log", std::ios::app);
            if (f) f << line << "\n";
        }
    }
}

// 引导页取达计数（bug#1 启动核验：Edge 是否真正加载了页面）
static std::atomic<long> g_pageFetches{0};

void serverLog(const std::string& msg) { logLine(msg); }
long serverPageFetchCount() { return g_pageFetches.load(); }

// ============================================================================
// 随机 / 令牌
// ============================================================================
static std::string randomHex(size_t bytes) {
    std::random_device rd;
    std::string out;
    char buf[3];
    for (size_t i = 0; i < bytes; ++i) {
        std::snprintf(buf, sizeof(buf), "%02x", rd() & 0xFF);
        out += buf;
    }
    return out;
}

// 定长比较（Stage 1：避免短路时序差异；先比长度）
static bool tokenEqual(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < a.size(); ++i)
        diff |= static_cast<unsigned char>(a[i] ^ b[i]);
    return diff == 0;
}

// 按 & 分割、键全等匹配（Stage 1：取代子串 find）
static bool queryParam(const std::string& query, const std::string& key, std::string& out) {
    size_t pos = 0;
    while (pos <= query.size()) {
        size_t amp = query.find('&', pos);
        std::string pair = query.substr(pos, amp == std::string::npos ? std::string::npos : amp - pos);
        size_t eq = pair.find('=');
        if (eq != std::string::npos && pair.compare(0, eq, key) == 0) {
            out = pair.substr(eq + 1);
            return true;
        }
        if (amp == std::string::npos) break;
        pos = amp + 1;
    }
    return false;
}

// ============================================================================
// SHA1 / Base64（WebSocket 握手）
// ============================================================================
static uint32_t rol(uint32_t v, int b) { return (v << b) | (v >> (32 - b)); }

static std::string sha1(const std::string& data) {
    uint32_t h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE,
             h3 = 0x10325476, h4 = 0xC3D2E1F0;
    std::string msg = data;
    uint64_t bitLen = static_cast<uint64_t>(msg.size()) * 8;
    msg += static_cast<char>(0x80);
    while (msg.size() % 64 != 56) msg += '\0';
    for (int i = 7; i >= 0; --i) msg += static_cast<char>((bitLen >> (i * 8)) & 0xFF);

    for (size_t off = 0; off < msg.size(); off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; ++i)
            w[i] = (static_cast<unsigned char>(msg[off + i * 4]) << 24) |
                   (static_cast<unsigned char>(msg[off + i * 4 + 1]) << 16) |
                   (static_cast<unsigned char>(msg[off + i * 4 + 2]) << 8) |
                   (static_cast<unsigned char>(msg[off + i * 4 + 3]));
        for (int i = 16; i < 80; ++i)
            w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t a = h0, b = h1, c = h2, d = h3, e = h4;
        for (int i = 0; i < 80; ++i) {
            uint32_t f, k;
            if (i < 20)      { f = (b & c) | ((~b) & d);         k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d;                    k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d);  k = 0x8F1BBCDC; }
            else             { f = b ^ c ^ d;                    k = 0xCA62C1D6; }
            uint32_t tmp = rol(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rol(b, 30); b = a; a = tmp;
        }
        h0 += a; h1 += b; h2 += c; h3 += d; h4 += e;
    }
    std::string out(20, '\0');
    uint32_t hs[5] = {h0, h1, h2, h3, h4};
    for (int i = 0; i < 5; ++i)
        for (int j = 0; j < 4; ++j)
            out[i * 4 + j] = static_cast<char>((hs[i] >> (24 - j * 8)) & 0xFF);
    return out;
}

static std::string base64(const std::string& in) {
    static const char* tbl =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    int val = 0, valb = -6;
    for (unsigned char c : in) {
        val = (val << 8) + c;
        valb += 8;
        while (valb >= 0) {
            out += tbl[(val >> valb) & 0x3F];
            valb -= 6;
        }
    }
    if (valb > -6) out += tbl[((val << 8) >> (valb + 8)) & 0x3F];
    while (out.size() % 4) out += '=';
    return out;
}

// ============================================================================
// 全局服务状态
// ============================================================================
struct ServerState {
    SOCKET       listenFd = INVALID_SOCKET;
    int          port = 0;
    std::string  webRoot;
    std::atomic<int> connCount{0};                 // 并发连接（含 HTTP 短连接）
    std::mutex   clientsMu;                        // WS 连接表
    std::vector<SOCKET> wsClients;
    std::mutex   sendMu;                           // 全局发送互斥（防并发写同一 socket）
    std::atomic<bool> running{false};
};
static ServerState g_srv;

// ============================================================================
// WS 帧
// ============================================================================
static bool sendAll(SOCKET s, const char* data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        int n = send(s, data + sent, static_cast<int>(len - sent), 0);
        if (n <= 0) return false;
        sent += n;
    }
    return true;
}

static bool recvAll(SOCKET s, char* data, size_t len) {
    size_t got = 0;
    while (got < len) {
        int n = recv(s, data + got, static_cast<int>(len - got), 0);
        if (n <= 0) return false;
        got += n;
    }
    return true;
}

// 所有出站帧必须经 sendMu 串行化：wsLoop 的响应/关闭帧与 serverBroadcast
// 的事件帧可能同时写同一 socket，交错会拼出坏帧，浏览器随即关闭连接。
// 约定：帧体在锁外构造，sendMu 内只做一次性 sendAll（整帧原子写出）。
// 锁序：绝不嵌套 clientsMu 与 sendMu（broadcast 先快照连接表再发送）。
static bool wsSend(SOCKET s, int opcode, const std::string& payload) {
    std::string frame;
    frame += static_cast<char>(0x80 | (opcode & 0x0F));
    size_t n = payload.size();
    if (n < 126) {
        frame += static_cast<char>(n);
    } else if (n <= 0xFFFF) {
        frame += static_cast<char>(126);
        frame += static_cast<char>((n >> 8) & 0xFF);
        frame += static_cast<char>(n & 0xFF);
    } else {
        frame += static_cast<char>(127);
        for (int i = 7; i >= 0; --i)
            frame += static_cast<char>((static_cast<uint64_t>(n) >> (i * 8)) & 0xFF);
    }
    frame += payload;
    std::lock_guard<std::mutex> lk(g_srv.sendMu);
    return sendAll(s, frame.data(), frame.size());
}

// 服务端接收（Stage 1 加固）：
//   - FIN 必须为 1、拒绝 continuation 分片（opcode 0）
//   - 控制帧 payload 必须 ≤125
//   - 客户端帧必须掩码
//   - 超 64KB → 1009；协议违规 → 1002
// 返回 false = 连接关闭（oversize 标记 1009）
static bool wsRecv(SOCKET s, std::string& payload, int& opcode, bool& oversize) {
    oversize = false;
    unsigned char hdr[2];
    if (!recvAll(s, reinterpret_cast<char*>(hdr), 2)) return false;
    bool fin = (hdr[0] & 0x80) != 0;
    opcode = hdr[0] & 0x0F;
    bool masked = (hdr[1] & 0x80) != 0;
    uint64_t len = hdr[1] & 0x7F;
    if (len == 126) {
        unsigned char ext[2];
        if (!recvAll(s, reinterpret_cast<char*>(ext), 2)) return false;
        len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
    } else if (len == 127) {
        unsigned char ext[8];
        if (!recvAll(s, reinterpret_cast<char*>(ext), 8)) return false;
        len = 0;
        for (int i = 0; i < 8; ++i) len = (len << 8) | ext[i];
    }
    // 协议校验
    if (!fin || opcode == 0 || (opcode >= 8 && len > 125)) {
        wsSend(s, 0x8, std::string("\x03\xea", 2));   // 1002 protocol error
        return false;
    }
    if (!masked) {                                      // RFC 6455：客户端帧必须掩码
        wsSend(s, 0x8, std::string("\x03\xea", 2));
        return false;
    }
    if (len > kMaxFrameBytes) {                         // 超限 → 1009
        wsSend(s, 0x8, std::string("\x03\xf1", 2));
        oversize = true;
        return false;
    }
    unsigned char mask[4];
    if (!recvAll(s, reinterpret_cast<char*>(mask), 4)) return false;
    payload.resize(static_cast<size_t>(len));
    if (len && !recvAll(s, payload.data(), static_cast<size_t>(len))) return false;
    for (size_t i = 0; i < payload.size(); ++i)
        payload[i] = static_cast<char>(payload[i] ^ mask[i % 4]);
    return true;
}

// ============================================================================
// 连接注册 / 事件广播
// ============================================================================
static void wsRegister(SOCKET s) {
    std::lock_guard<std::mutex> lk(g_srv.clientsMu);
    g_srv.wsClients.push_back(s);
}

static void wsUnregister(SOCKET s) {
    {
        std::lock_guard<std::mutex> lk(g_srv.clientsMu);
        g_srv.wsClients.erase(
            std::remove(g_srv.wsClients.begin(), g_srv.wsClients.end(), s),
            g_srv.wsClients.end());
    }
    // Stage 2.3 §6.2：持有者断连即撤销 Lease（epoch++，reason:"disconnected"）。
    // 必须在 clientsMu **之外**调用——lease 内部会广播（clientsMu→sendMu 单向锁序），
    // 先移出连接表再撤销，死连接也不会进入本次广播名单。
    leaseOnDisconnect(static_cast<long long>(s));
    // Stage 2.3 F6：断连即解除 pageId 绑定——connId 取 SOCKET 值，Windows 会复用
    // 句柄；不清除则新连接可能继承旧 pageId（clip.read 误判"已绑定"，T31 断言）
    {
        std::lock_guard<std::mutex> li(g_app.importMu);
        g_app.connPageId.erase(static_cast<long long>(s));
    }
}

void serverBroadcast(const std::string& event, long long seq, const mj::Value& data) {
    mj::Value m = mj::Value::makeObject();
    m.set("event", mj::Value::makeString(event));
    m.set("seq", mj::Value::makeNumber(static_cast<double>(seq)));
    m.set("data", data);
    std::string out = mj::dump(m);
    // 只快照连接表（clientsMu 内不发数据），逐条发送由 wsSend 内部的 sendMu
    // 保证同一 socket 上的帧不交错；两把锁永不嵌套。
    std::vector<SOCKET> clients;
    {
        std::lock_guard<std::mutex> lc(g_srv.clientsMu);
        clients = g_srv.wsClients;
    }
    for (SOCKET c : clients) wsSend(c, 1, out);
}

bool serverSendTo(long long connId, const std::string& event, long long seq,
                  const mj::Value& data) {
    SOCKET target = static_cast<SOCKET>(connId);
    {
        std::lock_guard<std::mutex> lc(g_srv.clientsMu);
        bool alive = false;
        for (SOCKET c : g_srv.wsClients) if (c == target) { alive = true; break; }
        if (!alive) return false;   // 已断线：pendingDelivery 留待 sync 对账补发
    }
    mj::Value m = mj::Value::makeObject();
    m.set("event", mj::Value::makeString(event));
    m.set("seq", mj::Value::makeNumber(static_cast<double>(seq)));
    m.set("data", data);
    return wsSend(target, 1, mj::dump(m));
}

// ============================================================================
// HTTP 响应（Stage 1：全部带 CSP + Referrer-Policy + nosniff + no-store）
// ============================================================================
static std::string makeCSP(const std::string& nonce) {
    std::string s = "default-src 'none'; script-src 'self'";
    if (!nonce.empty()) s += " 'nonce-" + nonce + "'";
    s += "; style-src 'self'";
    if (!nonce.empty()) s += " 'nonce-" + nonce + "'";   // 内联 <style> 需 nonce（非 unsafe-inline）
    s += "; connect-src ws://127.0.0.1:" + std::to_string(g_srv.port) +
         " http://127.0.0.1:" + std::to_string(g_srv.port);
    s += "; img-src 'self'; font-src 'self'";
    s += "; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    return s;
}

static bool sendHttpResponse(SOCKET s, int code, const char* status,
                             const std::string& body, const char* ctype,
                             const std::string& nonce = "") {
    std::ostringstream os;
    os << "HTTP/1.1 " << code << " " << status << "\r\n"
       << "Content-Type: " << ctype << "\r\n"
       << "Content-Length: " << body.size() << "\r\n"
       << "Content-Security-Policy: " << makeCSP(nonce) << "\r\n"
       << "Referrer-Policy: no-referrer\r\n"
       << "X-Content-Type-Options: nosniff\r\n"
       << "Cache-Control: no-store\r\n"
       << "Connection: close\r\n\r\n"
       << body;
    std::string raw = os.str();
    return sendAll(s, raw.data(), raw.size());
}

// ============================================================================
// 静态资源白名单（防遍历；产品页面文件）
// ============================================================================
static const char* kStaticFiles[] = {
    "css/app.css",
    "js/rpc.js",
    "js/reader.js",
    "js/app.js",
    "js/import.js",     // Stage 2.3 §4.2：页面侧导入协议状态机（app.js 与测试页共用）
    "js/normalize.js",  // Stage 2+ §6.1：净化纯函数层（四入口统一入口依赖）
};

static bool isStaticFile(const std::string& rel) {
    for (const char* f : kStaticFiles)
        if (rel == f) return true;
    return false;
}

static std::string readFileText(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return "";
    std::ostringstream os;
    os << f.rdbuf();
    return os.str();
}

// 读取 web 资源：开发模式（webRoot 指向磁盘目录）文件优先，改动即时生效；
// 单文件桌面模式（webRoot 为空）或磁盘文件缺失时回退到编译期内嵌资源。
static std::string loadWebFile(const std::string& rel) {
    if (!g_srv.webRoot.empty()) {
        std::string disk = readFileText(g_srv.webRoot + "/" + rel);
        if (!disk.empty()) return disk;
    }
    std::string embedded;
    if (webembed::find(rel, embedded)) return embedded;
    return "";
}

// ============================================================================
// WS 消息循环
// ============================================================================
static void wsLoop(SOCKET s) {
    wsRegister(s);
    for (;;) {
        std::string payload;
        int opcode = 0;
        bool oversize = false;
        if (!wsRecv(s, payload, opcode, oversize)) {
            logLine(oversize ? "WS_CLOSED code=1009 (frame too large)"
                             : "WS_CLOSED (eof/protocol)");
            break;
        }
        if (opcode == 8) {
            // 回显 close code（前 2 字节）
            wsSend(s, 0x8, payload.substr(0, payload.size() >= 2 ? 2 : 0));
            logLine("WS_CLOSED by peer");
            break;
        }
        if (opcode == 9) { wsSend(s, 0xA, payload); continue; }   // ping → pong
        if (opcode == 10) continue;                               // pong
        // opcode == 1（文本，FIN=1，非分片已由 wsRecv 保证）

        mj::Value req;
        std::string err;
        if (!mj::parse(payload, req, err)) {
            // 解析失败（含深度超限 "max depth exceeded"）→ 错误响应，连接保持
            mj::Value e = mj::Value::makeObject();
            e.set("code", mj::Value::makeNumber(-32700));
            e.set("message", mj::Value::makeString("parse error: " + err));
            mj::Value r = mj::Value::makeObject();
            r.set("id", mj::Value::makeNull());
            r.set("error", e);
            std::string out = mj::dump(r);
            if (!wsSend(s, 1, out)) break;
            continue;
        }
        bool wantClose = false;
        mj::Value respVal = rpcDispatch(req, wantClose, static_cast<long long>(s));
        std::string out = mj::dump(respVal);
        // 超限截断必须保持 UTF-8 完整：半个汉字 → 浏览器 1007 关闭（重连循环）
        if (out.size() > kMaxFrameBytes) out = utf8SafeTruncate(out, kMaxFrameBytes);
        if (!wsSend(s, 1, out)) break;
        if (wantClose) {
            wsSend(s, 0x8, std::string("\x03\xe8", 2));   // 1000 normal
            break;
        }
    }
    wsUnregister(s);
    closesocket(s);
}

// ============================================================================
// HTTP 路由
// ============================================================================
static std::string lower(std::string s);

// 返回 true = 连接已被接管（WS 模式，socket 由 wsLoop 关闭）
static bool handleHttp(SOCKET s, const std::string& method, const std::string& target,
                       const std::map<std::string, std::string>& headers,
                       const std::string& body) {
    (void)body;
    std::string path = target;
    std::string query;
    size_t q = path.find('?');
    if (q != std::string::npos) {
        query = path.substr(q + 1);
        path = path.substr(0, q);
    }
    // 日志只记路径（query 含 token，绝不记录）
    logLine("HTTP " + method + " " + path);

    // ---- WebSocket 升级 ----
    auto itU = headers.find("upgrade");
    if (method == "GET" && path == "/ws" &&
        itU != headers.end() && lower(itU->second).find("websocket") != std::string::npos) {
        std::string gotToken;
        if (!queryParam(query, "token", gotToken) || !tokenEqual(gotToken, g_app.token)) {
            logLine("WS_REJECT bad-token");
            sendHttpResponse(s, 403, "Forbidden", "bad token", "text/plain");
            return false;
        }
        auto itO = headers.find("origin");
        std::string origin = itO != headers.end() ? lower(itO->second) : "";
        if (origin != g_app.origin) {
            logLine("WS_REJECT bad-origin");
            sendHttpResponse(s, 403, "Forbidden", "bad origin", "text/plain");
            return false;
        }
        auto itK = headers.find("sec-websocket-key");
        auto itV = headers.find("sec-websocket-version");
        if (itK == headers.end() || itV == headers.end() ||
            itV->second.find("13") == std::string::npos) {
            sendHttpResponse(s, 400, "Bad Request", "bad websocket handshake", "text/plain");
            return false;
        }
        std::string accept = base64(sha1(itK->second + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
        std::string resp =
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: " + accept + "\r\n"
            "Referrer-Policy: no-referrer\r\n\r\n";
        if (!sendAll(s, resp.data(), resp.size())) return true;
        logLine("WS_CONNECTED");
        wsLoop(s);          // 接管连接（内部关闭 socket）
        return true;        // 不再外层 closesocket（wsLoop 已关）
    }

    // ---- 引导页（无 token：fragment 不随请求到达，页面本身无敏感逻辑） ----
    if (method == "GET" && path == "/") {
        g_pageFetches.fetch_add(1);   // bug#1 启动核验：页面确实被取达
        std::string html = loadWebFile("index.html");
        if (html.empty()) {
            sendHttpResponse(s, 404, "Not Found", "not found", "text/plain");
            return false;
        }
        std::string nonce = randomHex(16);
        const std::string ph = "__CLIPREAD_NONCE__";
        size_t pos;
        while ((pos = html.find(ph)) != std::string::npos)
            html.replace(pos, ph.size(), nonce);
        sendHttpResponse(s, 200, "OK", html, "text/html; charset=utf-8", nonce);
        return false;
    }

    // ---- 静态资源（要求有效 token） ----
    if (method == "GET") {
        std::string rel = path.size() > 1 ? path.substr(1) : "";
        if (isStaticFile(rel)) {
            std::string gotToken;
            bool ok = queryParam(query, "token", gotToken) &&
                      tokenEqual(gotToken, g_app.token);
            if (!ok) {
                logLine("HTTP_REJECT bad/missing token path=" + path);
                sendHttpResponse(s, 403, "Forbidden", "forbidden", "text/plain");
                return false;
            }
            std::string content = loadWebFile(rel);
            if (content.empty()) {
                sendHttpResponse(s, 404, "Not Found", "not found", "text/plain");
                return false;
            }
            const char* ctype = (rel.size() > 3 && rel.compare(rel.size() - 3, 3, ".js") == 0)
                                    ? "application/javascript; charset=utf-8"
                                    : "text/css; charset=utf-8";
            sendHttpResponse(s, 200, "OK", content, ctype);
            return false;
        }
        sendHttpResponse(s, 404, "Not Found", "not found", "text/plain");
        return false;
    }
    sendHttpResponse(s, 405, "Method Not Allowed", "method not allowed", "text/plain");
    return false;
}

static std::string lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return s;
}

// ============================================================================
// 客户端线程 / accept 循环
// ============================================================================
static void clientThread(SOCKET s) {
    struct ConnGuard {
        std::atomic<int>* c;
        ~ConnGuard() { if (c) --(*c); }
    } guard{&g_srv.connCount};

    std::string buf;
    size_t hdrEnd = std::string::npos;
    char tmp[4096];
    while (buf.size() < kMaxHttpHeader) {
        int n = recv(s, tmp, sizeof(tmp), 0);
        if (n <= 0) { closesocket(s); return; }
        buf.append(tmp, n);
        hdrEnd = buf.find("\r\n\r\n");
        if (hdrEnd != std::string::npos) break;
    }
    if (hdrEnd == std::string::npos) {
        sendHttpResponse(s, 400, "Bad Request", "headers too large", "text/plain");
        closesocket(s);
        return;
    }
    std::string head = buf.substr(0, hdrEnd);
    std::string rest = buf.substr(hdrEnd + 4);

    std::istringstream is(head);
    std::string requestLine;
    std::getline(is, requestLine);
    if (!requestLine.empty() && requestLine.back() == '\r') requestLine.pop_back();
    std::istringstream rl(requestLine);
    std::string method, target, version;
    rl >> method >> target >> version;
    if (method.empty() || target.empty()) {
        sendHttpResponse(s, 400, "Bad Request", "bad request line", "text/plain");
        closesocket(s);
        return;
    }

    std::map<std::string, std::string> headers;
    std::string line;
    while (std::getline(is, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        size_t c = line.find(':');
        if (c == std::string::npos) continue;
        std::string k = lower(line.substr(0, c));
        std::string v = line.substr(c + 1);
        while (!v.empty() && v.front() == ' ') v.erase(v.begin());
        headers[k] = v;
    }

    std::string body = rest;
    auto itCL = headers.find("content-length");
    if (itCL != headers.end()) {
        size_t need = static_cast<size_t>(std::strtoull(itCL->second.c_str(), nullptr, 10));
        if (need > kMaxHttpBody) {
            sendHttpResponse(s, 413, "Payload Too Large", "too large", "text/plain");
            closesocket(s);
            return;
        }
        bool truncated = false;
        while (body.size() < need) {
            int n = recv(s, tmp, sizeof(tmp), 0);
            if (n <= 0) { truncated = true; break; }
            body.append(tmp, n);
        }
        if (truncated) {                      // Stage 1：不完整 body 直接拒绝（不 NUL 填充）
            sendHttpResponse(s, 400, "Bad Request", "incomplete body", "text/plain");
            closesocket(s);
            return;
        }
        body.resize(need);
    }

    bool taken = handleHttp(s, method, target, headers, body);
    if (!taken) closesocket(s);
}

static void acceptLoop(SOCKET listenFd) {
    while (g_srv.running) {
        sockaddr_in cli{};
        int clilen = sizeof(cli);
        SOCKET c = accept(listenFd, reinterpret_cast<sockaddr*>(&cli), &clilen);
        if (c == INVALID_SOCKET) {
            if (!g_srv.running) break;
            continue;
        }
        // 仅 loopback（双保险：bind 已限制）
        if (cli.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
            closesocket(c);
            continue;
        }
        // 并发连接上限
        int cur = g_srv.connCount.fetch_add(1);
        if (cur >= kMaxConnections) {
            g_srv.connCount.fetch_sub(1);
            closesocket(c);
            continue;
        }
        std::thread(clientThread, c).detach();
    }
}

// ============================================================================
// 启动 / 停止
// ============================================================================
bool serverStart(const std::string& webRoot, std::string& err) {
    g_outDirForLog = g_app.outDir;
    g_srv.webRoot = webRoot;

    // 会话令牌（256 位随机 hex）——所有静态资源与 WS 握手的认证凭据
    g_app.token = randomHex(32);
    if (g_app.token.size() != 64) {
        err = "token generation failed";
        return false;
    }

    SOCKET listenFd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listenFd == INVALID_SOCKET) { err = "socket failed"; return false; }
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);   // 仅 127.0.0.1
    addr.sin_port = 0;                               // 随机端口
    if (bind(listenFd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        err = "bind failed gle=" + std::to_string(WSAGetLastError());
        return false;
    }
    int alen = sizeof(addr);
    getsockname(listenFd, reinterpret_cast<sockaddr*>(&addr), &alen);
    g_srv.port = ntohs(addr.sin_port);
    if (listen(listenFd, 8) != 0) { err = "listen failed"; return false; }

    g_app.port = g_srv.port;
    g_app.origin = "http://127.0.0.1:" + std::to_string(g_srv.port);

    g_srv.listenFd = listenFd;
    g_srv.running = true;
    std::thread(acceptLoop, listenFd).detach();
    logLine("SERVER listening on " + g_app.origin);
    return true;
}

void serverStop() {
    g_srv.running = false;
    // Stage 2.3：等待 testMode 延迟投递线程（clip.read eventDelayMs），
    // 避免进程退出时线程仍在 Sleep/发送（仅测试模式可能有）。
    importJoinDelayed();
    if (g_srv.listenFd != INVALID_SOCKET) {
        closesocket(g_srv.listenFd);
        g_srv.listenFd = INVALID_SOCKET;
    }
}

int serverPort() { return g_srv.port; }

bool serverRunning() { return g_srv.running; }

// ============================================================================
// 安全自检（诊断能力；对应验收 #1–#4）
// ============================================================================
namespace {

struct TestRec {
    std::string name;
    bool ok = false;
    std::string detail;
};
static std::vector<TestRec> g_tests;

static void addT(const std::string& name, bool ok, const std::string& detail) {
    g_tests.push_back({name, ok, detail});
    logLine(std::string("SELFTEST ") + (ok ? "PASS " : "FAIL ") + name + " — " + detail);
}

// 原始 HTTP 探针（取状态行 + 关键头）
static std::string rawHttp(const std::string& host, int port, const std::string& req,
                           int timeoutMs, std::string* fullResp = nullptr) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return "(socket failed)";
    DWORD tv = timeoutMs;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<char*>(&tv), sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<char*>(&tv), sizeof(tv));
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(static_cast<u_short>(port));
    inet_pton(AF_INET, host.c_str(), &a.sin_addr);
    if (connect(s, reinterpret_cast<sockaddr*>(&a), sizeof(a)) != 0) {
        int gle = WSAGetLastError();
        closesocket(s);
        return "(connect failed gle=" + std::to_string(gle) + ")";
    }
    if (!req.empty()) sendAll(s, req.data(), req.size());
    std::string resp;
    char buf[4096];
    for (;;) {
        int n = recv(s, buf, sizeof(buf), 0);
        if (n <= 0) break;
        resp.append(buf, n);
        if (resp.size() > 256 * 1024) break;
    }
    closesocket(s);
    if (fullResp) *fullResp = resp;
    size_t eol = resp.find("\r\n");
    return eol == std::string::npos ? resp : resp.substr(0, eol);
}

// 最小 WS 客户端（selftest 用：握手 + 掩码发帧 + 收帧）
struct WsClient {
    SOCKET s = INVALID_SOCKET;

    bool connectWs(int port, const std::string& token, const std::string& origin,
                   std::string& statusLine) {
        s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (s == INVALID_SOCKET) return false;
        DWORD tv = 5000;
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<char*>(&tv), sizeof(tv));
        setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<char*>(&tv), sizeof(tv));
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons(static_cast<u_short>(port));
        inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
        if (connect(s, reinterpret_cast<sockaddr*>(&a), sizeof(a)) != 0) {
            closesocket(s); s = INVALID_SOCKET; return false;
        }
        std::string req =
            "GET /ws?token=" + token + " HTTP/1.1\r\n"
            "Host: 127.0.0.1\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Origin: " + origin + "\r\n"
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n";
        sendAll(s, req.data(), req.size());
        std::string resp;
        char buf[2048];
        int n = recv(s, buf, sizeof(buf), 0);
        if (n > 0) resp.assign(buf, n);
        size_t eol = resp.find("\r\n");
        statusLine = eol == std::string::npos ? resp : resp.substr(0, eol);
        return statusLine.find("101") != std::string::npos;
    }

    // 客户端发送必须掩码
    bool sendText(const std::string& payload) {
        std::string frame;
        frame += static_cast<char>(0x81);                 // FIN + text
        size_t n = payload.size();
        if (n < 126) frame += static_cast<char>(0x80 | n);
        else if (n <= 0xFFFF) {
            frame += static_cast<char>(0x80 | 126);
            frame += static_cast<char>((n >> 8) & 0xFF);
            frame += static_cast<char>(n & 0xFF);
        } else {
            frame += static_cast<char>(0x80 | 127);
            for (int i = 7; i >= 0; --i)
                frame += static_cast<char>((static_cast<uint64_t>(n) >> (i * 8)) & 0xFF);
        }
        unsigned char mask[4] = {0x11, 0x22, 0x33, 0x44};
        frame.append(reinterpret_cast<char*>(mask), 4);
        for (size_t i = 0; i < n; ++i)
            frame += static_cast<char>(payload[i] ^ mask[i % 4]);
        return sendAll(s, frame.data(), frame.size());
    }

    // 发送超大原始帧（构造 >64KB，绕过 sendText 的正常路径）
    bool sendRawOversize() {
        size_t n = 100 * 1024;
        std::string frame;
        frame += static_cast<char>(0x81);
        frame += static_cast<char>(0x80 | 127);
        uint64_t nn = n;
        for (int i = 7; i >= 0; --i)
            frame += static_cast<char>((nn >> (i * 8)) & 0xFF);
        unsigned char mask[4] = {0x11, 0x22, 0x33, 0x44};
        frame.append(reinterpret_cast<char*>(mask), 4);
        std::string payload(n, 'x');
        for (size_t i = 0; i < n; ++i)
            frame += static_cast<char>(payload[i] ^ mask[i % 4]);
        return sendAll(s, frame.data(), frame.size());
    }

    // 收一个服务端帧（服务端帧不掩码）
    bool recvFrame(std::string& payload, int& opcode, int& closeCode) {
        closeCode = -1;
        unsigned char hdr[2];
        if (!recvAll(s, reinterpret_cast<char*>(hdr), 2)) return false;
        opcode = hdr[0] & 0x0F;
        uint64_t len = hdr[1] & 0x7F;
        if (len == 126) {
            unsigned char ext[2];
            if (!recvAll(s, reinterpret_cast<char*>(ext), 2)) return false;
            len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
        } else if (len == 127) {
            unsigned char ext[8];
            if (!recvAll(s, reinterpret_cast<char*>(ext), 8)) return false;
            len = 0;
            for (int i = 0; i < 8; ++i) len = (len << 8) | ext[i];
        }
        payload.resize(static_cast<size_t>(len));
        if (len && !recvAll(s, payload.data(), static_cast<size_t>(len))) return false;
        if (opcode == 8 && payload.size() >= 2)
            closeCode = (static_cast<unsigned char>(payload[0]) << 8) |
                        static_cast<unsigned char>(payload[1]);
        return true;
    }

    // 发送后等待一个文本响应（跳过 ping/pong）
    bool selftestRpcCall(const std::string& reqJson, std::string& respJson, int timeoutMs = 5000) {
        if (!sendText(reqJson)) return false;
        DWORD tv = timeoutMs;
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<char*>(&tv), sizeof(tv));
        for (int i = 0; i < 8; ++i) {
            std::string p; int op, cc;
            if (!recvFrame(p, op, cc)) return false;
            if (op == 1) { respJson = p; return true; }
            if (op == 8) return false;
        }
        return false;
    }

    void close() {
        if (s != INVALID_SOCKET) { closesocket(s); s = INVALID_SOCKET; }
    }
};

std::string makeDeepJson(int depth) {
    // 文档总深度 = 2（{id,method,params 包装）+ depth（params 内嵌套数组）
    // 即 depth=62 → 总深度 64（应通过）；depth=63 → 总深度 65（应拒绝）
    std::string s = R"({"id":1,"method":"ping","params":)";
    for (int i = 0; i < depth; ++i) s += '[';
    for (int i = 0; i < depth; ++i) s += ']';
    s += "}";
    return s;
}

} // namespace

bool serverSelftest(const std::string& outDir) {
    g_tests.clear();
    const std::string& T = g_app.token;
    const std::string& O = g_app.origin;
    int P = g_srv.port;

    // --- 验收 #1：HTTP 认证与安全头 ---
    {
        std::string full;
        std::string st = rawHttp("127.0.0.1", P,
            "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000, &full);
        bool ok200 = st.find("200") != std::string::npos;
        bool csp   = full.find("Content-Security-Policy:") != std::string::npos &&
                     full.find("connect-src ws://127.0.0.1:") != std::string::npos;
        bool ref   = full.find("Referrer-Policy: no-referrer") != std::string::npos;
        bool nonce = full.find("'nonce-") != std::string::npos;
        addT("http: GET / 200 + CSP(nonce) + no-referrer", ok200 && csp && ref && nonce,
             st + " csp=" + std::string(csp ? "y" : "n") +
             " ref=" + std::string(ref ? "y" : "n") +
             " nonce=" + std::string(nonce ? "y" : "n"));
    }
    {
        std::string st = rawHttp("127.0.0.1", P,
            "GET /js/app.js HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000);
        addT("http: static without token -> 403", st.find("403") != std::string::npos, st);
    }
    {
        std::string st = rawHttp("127.0.0.1", P,
            "GET /js/app.js?token=00000000000000000000000000000000"
            "00000000000000000000000000000000 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000);
        addT("http: static wrong token -> 403", st.find("403") != std::string::npos, st);
    }
    {
        std::string st = rawHttp("127.0.0.1", P,
            "GET /js/app.js?token=" + T + " HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000);
        addT("http: static valid token -> 200", st.find("200") != std::string::npos, st);
    }
    {
        // 参数精确解析：xtoken= 不能冒充 token=
        std::string st = rawHttp("127.0.0.1", P,
            "GET /js/app.js?xtoken=" + T + " HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000);
        addT("http: param key exact match (xtoken rejected)", st.find("403") != std::string::npos, st);
    }

    // --- 令牌本体与空令牌（防空令牌恒等通过的回归缺口） ---
    {
        bool hex = (T.size() == 64);
        for (char c : T) {
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) { hex = false; break; }
        }
        addT("token: 64-hex non-empty (server-generated)", hex,
             "len=" + std::to_string(T.size()));
    }
    {
        std::string st = rawHttp("127.0.0.1", P,
            "GET /js/app.js?token= HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 3000);
        addT("http: EMPTY token -> 403", st.find("403") != std::string::npos, st);
    }
    {
        WsClient c;
        std::string st;
        bool ok = c.connectWs(P, "", O, st);
        addT("ws: EMPTY token handshake -> rejected", !ok && st.find("403") != std::string::npos, st);
        c.close();
    }

    // --- 验收 #2/#4：WS 握手与帧 ---
    {
        WsClient c;
        std::string st;
        bool ok = c.connectWs(P, "deadbeef", O, st);
        addT("ws: bad token handshake -> rejected", !ok && st.find("403") != std::string::npos, st);
        c.close();
    }
    {
        WsClient c;
        std::string st;
        bool ok = c.connectWs(P, T, "http://evil.example", st);
        addT("ws: bad origin handshake -> rejected", !ok && st.find("403") != std::string::npos, st);
        c.close();
    }
    {
        WsClient c;
        std::string st;
        bool ok = c.connectWs(P, T, O, st);
        addT("ws: valid handshake -> 101", ok, st);
        if (ok) {
            // 验收 #4：>64KB 帧 → 1009
            c.sendRawOversize();
            std::string p; int op, cc;
            bool got = c.recvFrame(p, op, cc);
            addT("ws: oversize frame -> close 1009", got && op == 8 && cc == 1009,
                 "opcode=" + std::to_string(op) + " closeCode=" + std::to_string(cc));
            c.close();
        }
    }

    // --- 验收 #3：JSON 深度限制（64KB 内、解析层） ---
    {
        WsClient c;
        std::string st;
        if (c.connectWs(P, T, O, st)) {
            // 文档总深度 = 1（根对象）+ d（params 嵌套数组）；
            // 解析器在 entry depth >= 64 时拒绝 → d=64（总 65）拒绝、d=63（总 64）通过
            std::string resp;
            bool got = c.selftestRpcCall(makeDeepJson(64), resp);
            bool parseErr = got && resp.find("parse error") != std::string::npos &&
                            resp.find("max depth exceeded") != std::string::npos;
            addT("json: total depth 65 -> parse error (no crash)", parseErr,
                 got ? resp.substr(0, 160) : "no response");
            // 连接仍活 → ping 正常
            std::string pong;
            bool alive = c.selftestRpcCall(R"({"id":2,"method":"ping"})", pong) &&
                         pong.find("\"pong\":true") != std::string::npos;
            addT("json: connection alive after depth-65 reject", alive,
                 pong.substr(0, 120));
            // 总深度 64（根对象 + 63 数组）→ 正常
            std::string ok64;
            bool got64 = c.selftestRpcCall(makeDeepJson(63), ok64);
            bool pong64 = got64 && ok64.find("\"pong\":true") != std::string::npos;
            addT("json: total depth 64 accepted", pong64,
                 ok64.substr(0, 120));
            // 白名单拒绝
            std::string rej;
            bool gotR = c.selftestRpcCall(R"({"id":9,"method":"evil.exec"})", rej);
            addT("rpc: non-whitelisted method -> -32601",
                 gotR && rej.find("-32601") != std::string::npos, rej.substr(0, 160));
            c.close();
        } else {
            addT("json: depth tests", false, "ws connect failed: " + st);
        }
    }

    // --- 验收 #2：LAN 不监听 ---
    {
        std::string lanIp = "0.0.0.0";
        SOCKET u = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
        if (u != INVALID_SOCKET) {
            sockaddr_in dst{};
            dst.sin_family = AF_INET;
            dst.sin_port = htons(53);
            inet_pton(AF_INET, "8.8.8.8", &dst.sin_addr);
            if (connect(u, reinterpret_cast<sockaddr*>(&dst), sizeof(dst)) == 0) {
                sockaddr_in local{};
                int len = sizeof(local);
                if (getsockname(u, reinterpret_cast<sockaddr*>(&local), &len) == 0) {
                    char ip[64];
                    inet_ntop(AF_INET, &local.sin_addr, ip, sizeof(ip));
                    lanIp = ip;
                }
            }
            closesocket(u);
        }
        if (lanIp != "0.0.0.0" && lanIp != "127.0.0.1") {
            std::string st = rawHttp(lanIp, P, "", 1500);
            addT("net: not listening on LAN", st.find("connect failed") != std::string::npos,
                 "connect " + lanIp + ":" + std::to_string(P) + " -> " + st);
        } else {
            addT("net: not listening on LAN", false, "LAN IP unavailable");
        }
    }

    // --- 汇总 ---
    int pass = 0;
    for (auto& t : g_tests) if (t.ok) ++pass;
    bool allOk = (pass == static_cast<int>(g_tests.size()));

    mj::Value root = mj::Value::makeObject();
    root.set("stage", mj::Value::makeString("1-selftest"));
    root.set("overall", mj::Value::makeString(allOk ? "PASS" : "FAIL"));
    root.set("pass", mj::Value::makeNumber(pass));
    root.set("total", mj::Value::makeNumber(static_cast<double>(g_tests.size())));
    mj::Value arr = mj::Value::makeArray();
    for (auto& t : g_tests) {
        mj::Value o = mj::Value::makeObject();
        o.set("name", mj::Value::makeString(t.name));
        o.set("ok", mj::Value::makeBool(t.ok));
        o.set("detail", mj::Value::makeString(t.detail));
        arr.push(o);
    }
    root.set("tests", arr);
    std::string out = mj::dump(root);
    {
        std::ofstream f(outDir + "/selftest-report.json", std::ios::binary | std::ios::trunc);
        if (f) f << out;
    }
    std::printf("SELFTEST OVERALL: %s (%d/%d)\n", allOk ? "PASS" : "FAIL",
                pass, static_cast<int>(g_tests.size()));
    std::fflush(stdout);
    return allOk;
}
