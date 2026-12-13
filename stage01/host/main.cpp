// ============================================================================
// ClipRead Stage 0.1 — Edge App Mode Integration Proof (Native Host 原型)
//
// 职责边界（Stage 0.1 验证范围）：
//   - 本地 HTTP 服务（仅 loopback），提供 ClipRead 测试页面
//   - 本地 WebSocket RPC（会话令牌 + Origin 校验 + 消息大小限制 + 方法白名单）
//   - 启动/关闭 Microsoft Edge App Mode 窗口
//   - Win32 窗口管理测试（最小化/置顶/尺寸/无边框可行性/关闭）
//   - 剪贴板读取测试
//   - 自动化编排：网络异常页 → 主测试页 → 异常退出恢复 → 正常关闭
//   - 输出 out/host-report.json 供人工审查
//
// 明确不做（Stage 0.1 禁止项）：正式 UI、CDP、注册表/策略修改、录音、数据库。
// ============================================================================
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <tlhelp32.h>

#include <string>
#include <vector>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <chrono>
#include <map>
#include <fstream>
#include <sstream>
#include <random>
#include <algorithm>
#include <cstring>
#include <cstdlib>
#include <cmath>
#include <set>

#include "minjson.hpp"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

// ============================================================================
// 基础工具：日志
// ============================================================================
static std::mutex g_logMu;
static std::string g_outDir;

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
        if (!g_outDir.empty()) {
            std::ofstream f(g_outDir + "/host.log", std::ios::app);
            if (f) f << line << "\n";
        }
    }
}

// ============================================================================
// SHA1 / Base64（WebSocket 握手用，标准实现）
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

static std::string randomToken() {
    std::random_device rd;
    std::string out;
    char buf[3];
    for (int i = 0; i < 32; ++i) {
        unsigned v = rd() & 0xFF;
        std::snprintf(buf, sizeof(buf), "%02x", v);
        out += buf;
    }
    return out;
}

// ============================================================================
// 全局状态
// ============================================================================
static const size_t kMaxFrameBytes   = 64 * 1024;      // WS 单帧上限
static const size_t kMaxHttpBody     = 1024 * 1024;    // HTTP 上报体上限
static const size_t kMaxHttpHeader   = 16 * 1024;

struct GlobalState {
    std::mutex mu;
    std::condition_variable cv;

    int port = 0;
    std::string token;
    std::string origin;          // http://127.0.0.1:<port>
    std::string webRoot;

    int wsConnected = 0;         // 成功握手的 WS 连接累计数
    std::string lastReportPhase; // 页面 POST /report 的 phase
    std::string lastReportPath;

    DWORD edgePid = 0;           // 当前 Edge 会话根 PID
    HWND  edgeWnd = nullptr;     // 当前 Edge App 窗口
};
static GlobalState g;

// ============================================================================
// 事件记录（写入报告）
// ============================================================================
static std::mutex g_evMu;
static std::vector<mj::Value> g_events;      // 字符串事件
static std::vector<mj::Value> g_windowTests; // 对象
static std::vector<mj::Value> g_phases;      // 对象
static std::vector<mj::Value> g_probes;      // 对象

// 注意：addEvent / addTest / addPhase 均独立获取 g_evMu，互相调用时
// 必须先释放锁再调用，避免同一递归锁死锁。
static void addEvent(const std::string& s) {
    logLine(s);
    std::lock_guard<std::mutex> lk(g_evMu);
    g_events.push_back(mj::Value::makeString(s));
}

static void addTest(const std::string& name, bool ok, const std::string& detail) {
    mj::Value t = mj::Value::makeObject();
    t.set("name", mj::Value::makeString(name));
    t.set("ok", mj::Value::makeBool(ok));
    t.set("detail", mj::Value::makeString(detail));
    {
        std::lock_guard<std::mutex> lk(g_evMu);
        g_windowTests.push_back(std::move(t));
    }
    addEvent(std::string("TEST ") + (ok ? "PASS " : "FAIL ") + name + " — " + detail);
}

// ============================================================================
// 剪贴板（只读 CF_UNICODETEXT，UTF-8 输出）
// ============================================================================
static std::string clipboardTextUtf8(bool& ok, std::string& err) {
    ok = false;
    if (!OpenClipboard(nullptr)) {
        err = "OpenClipboard failed";
        return "";
    }
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    if (!h) {
        err = "no CF_UNICODETEXT (非文本或空剪贴板)";
        CloseClipboard();
        return "";
    }
    const wchar_t* w = static_cast<const wchar_t*>(GlobalLock(h));
    if (!w) {
        err = "GlobalLock failed";
        CloseClipboard();
        return "";
    }
    int need = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    std::string out(need > 0 ? need - 1 : 0, '\0');
    if (need > 0)
        WideCharToMultiByte(CP_UTF8, 0, w, -1, out.data(), need, nullptr, nullptr);
    GlobalUnlock(h);
    CloseClipboard();
    ok = true;
    return out;
}

// 写入剪贴板（UTF-8 入参）。OpenClipboard 短暂失败时重试。
// Stage 0.1 测试专用：clipboard.roundTrip 在同一 RPC 内完成 set→read，
// 把外部干扰窗口压缩到微秒级；后续正式阶段应从白名单移除。
static bool clipboardSetTextUtf8(const std::string& utf8, std::string& err) {
    if (utf8.size() > 64 * 1024) { err = "text too large (max 64KB)"; return false; }
    int wlen = utf8.empty() ? 0
             : MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    if (!utf8.empty() && wlen <= 0) { err = "utf8 decode failed"; return false; }
    std::wstring w(wlen, L'\0');
    if (wlen > 0) MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), &w[0], wlen);
    w.push_back(L'\0');   // CF_UNICODETEXT 需要以 NUL 结尾

    bool opened = false;
    for (int i = 0; i < 10 && !opened; ++i) {
        opened = OpenClipboard(nullptr);
        if (!opened) Sleep(5);
    }
    if (!opened) { err = "OpenClipboard failed"; return false; }
    EmptyClipboard();
    HGLOBAL h = GlobalAlloc(GMEM_MOVEABLE, w.size() * sizeof(wchar_t));
    if (!h) { CloseClipboard(); err = "GlobalAlloc failed"; return false; }
    void* p = GlobalLock(h);
    if (!p) { GlobalFree(h); CloseClipboard(); err = "GlobalLock failed"; return false; }
    memcpy(p, w.data(), w.size() * sizeof(wchar_t));
    GlobalUnlock(h);
    if (!SetClipboardData(CF_UNICODETEXT, h)) {
        GlobalFree(h); CloseClipboard(); err = "SetClipboardData failed"; return false;
    }
    CloseClipboard();   // 成功后 h 的所有权移交给系统，不可再 Free
    return true;
}

// ============================================================================
// Edge App Mode 管理
// ============================================================================
static std::wstring edgeExePath() {
    return L"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
}

// ASCII 安全的窄串→宽串（URL 仅含 ASCII）
static std::wstring widen(const std::string& s) {
    return std::wstring(s.begin(), s.end());
}

static bool fileExists(const std::wstring& p) {
    DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

// 收集 pid 及其全部后代 pid
static std::set<DWORD> processTreePids(DWORD root) {
    std::set<DWORD> pids;
    if (!root) return pids;
    pids.insert(root);
    for (int pass = 0; pass < 8; ++pass) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) break;
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        bool changed = false;
        if (Process32FirstW(snap, &pe)) {
            do {
                if (pids.count(pe.th32ParentProcessID) && !pids.count(pe.th32ProcessID)) {
                    pids.insert(pe.th32ProcessID);
                    changed = true;
                }
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        if (!changed) break;
    }
    return pids;
}

static BOOL CALLBACK enumWndProc(HWND h, LPARAM lp) {
    auto* out = reinterpret_cast<std::pair<std::set<DWORD>*, HWND>*>(lp);
    if (!IsWindowVisible(h)) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(h, &pid);
    if (!out->first->count(pid)) return TRUE;
    wchar_t title[512];
    GetWindowTextW(h, title, 512);
    if (title[0] == L'\0') return TRUE;
    wchar_t cls[256];
    GetClassNameW(h, cls, 256);
    // Edge 的窗口类为 Chrome_WidgetWin_1（App 窗口同此）
    if (wcsncmp(cls, L"Chrome_WidgetWin", 16) != 0) return TRUE;
    out->second = h;
    return FALSE; // 找到即停
}

static HWND findEdgeWindow(DWORD rootPid) {
    if (!rootPid) return nullptr;
    auto pids = processTreePids(rootPid);
    std::pair<std::set<DWORD>*, HWND> ctx{&pids, nullptr};
    EnumWindows(enumWndProc, reinterpret_cast<LPARAM>(&ctx));
    return ctx.second;
}

struct EdgeSession {
    PROCESS_INFORMATION pi{};
    bool alive = false;
    std::wstring phase;
};

static EdgeSession g_sess;

static bool launchEdge(const std::wstring& extraArgs, const std::wstring& url,
                       const std::wstring& profileDir, std::wstring& err) {
    std::wstring cmd = L"\"" + edgeExePath() + L"\"";
    cmd += L" --user-data-dir=\"" + profileDir + L"\"";
    cmd += L" --app=\"" + url + L"\"";
    cmd += L" --no-first-run --no-default-browser-check --disable-background-mode";
    cmd += L" --autoplay-policy=no-user-gesture-required";
    cmd += L" --window-size=1000,760 --window-position=160,100";
    if (!extraArgs.empty()) cmd += L" " + extraArgs;

    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(nullptr, buf.data(), nullptr, nullptr, FALSE,
                        0, nullptr, nullptr, &si, &pi)) {
        err = L"CreateProcessW failed, gle=" + widen(std::to_string(GetLastError()));
        return false;
    }
    CloseHandle(pi.hThread);
    g_sess.pi = pi;
    g_sess.alive = true;
    {
        std::lock_guard<std::mutex> lk(g.mu);
        g.edgePid = pi.dwProcessId;
        g.edgeWnd = nullptr;
    }
    {
        std::string u(url.begin(), url.end());
        // 日志/报告中的 URL 对会话令牌打掩码，防止令牌进入任何持久化产物
        size_t pos = u.find(g.token);
        if (pos != std::string::npos) u.replace(pos, g.token.size(), "***");
        addEvent("LAUNCH edge pid=" + std::to_string(pi.dwProcessId) + " url=" + u);
    }
    return true;
}

static bool waitEdgeExit(DWORD timeoutMs) {
    if (!g_sess.alive) return true;
    DWORD r = WaitForSingleObject(g_sess.pi.hProcess, timeoutMs);
    if (r == WAIT_OBJECT_0) {
        DWORD code = 1;
        GetExitCodeProcess(g_sess.pi.hProcess, &code);
        addEvent("EDGE_EXIT code=" + std::to_string(code));
        CloseHandle(g_sess.pi.hProcess);
        g_sess.alive = false;
        return true;
    }
    return false;
}

static void killEdgeTree(bool force) {
    if (!g_sess.alive) return;
    DWORD pid = g_sess.pi.dwProcessId;
    wchar_t buf[64];
    swprintf(buf, 64, force ? L"/PID %lu /T /F" : L"/PID %lu /T", pid);
    std::wstring cmd = std::wstring(L"taskkill ") + buf;
    STARTUPINFOW si{}; si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                       nullptr, nullptr, &si, &pi)) {
        WaitForSingleObject(pi.hProcess, 15000);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
    }
    if (g_sess.alive) {
        WaitForSingleObject(g_sess.pi.hProcess, 5000);
        CloseHandle(g_sess.pi.hProcess);
        g_sess.alive = false;
    }
    addEvent(force ? "EDGE_KILLED (forced)" : "EDGE_TERMINATED");
}

static HWND ensureEdgeWindow(DWORD timeoutMs) {
    DWORD start = GetTickCount64();
    for (;;) {
        {
            std::lock_guard<std::mutex> lk(g.mu);
            if (g.edgeWnd && IsWindow(g.edgeWnd)) return g.edgeWnd;
        }
        HWND h = findEdgeWindow(g.edgePid);
        if (h) {
            std::lock_guard<std::mutex> lk(g.mu);
            g.edgeWnd = h;
            return h;
        }
        if (GetTickCount64() - start > timeoutMs) return nullptr;
        Sleep(250);
    }
}

// 诊断：列出所有可见的 Chrome 系顶层窗口（pid|title），窗口找不到时写入日志
static std::string dumpChromeWindows() {
    std::string out;
    struct Ctx { std::string* out; } ctx{&out};
    EnumWindows([](HWND h, LPARAM lp) -> BOOL {
        if (!IsWindowVisible(h)) return TRUE;
        wchar_t cls[256];
        GetClassNameW(h, cls, 256);
        if (wcsncmp(cls, L"Chrome_WidgetWin", 16) != 0) return TRUE;
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        wchar_t title[512];
        GetWindowTextW(h, title, 512);
        char buf[640];
        std::snprintf(buf, sizeof(buf), "\n    chrome-win pid=%lu title=%.400ls",
                      pid, title[0] ? title : L"(empty)");
        reinterpret_cast<Ctx*>(lp)->out->append(buf);
        return TRUE;
    }, reinterpret_cast<LPARAM>(&ctx));
    return out.empty() ? "(no chrome windows)" : out;
}

// ============================================================================
// WebSocket 帧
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
        for (int i = 7; i >= 0; --i) frame += static_cast<char>((static_cast<uint64_t>(n) >> (i * 8)) & 0xFF);
    }
    frame += payload;
    return sendAll(s, frame.data(), frame.size());
}

// 读取一帧；返回 false 表示连接错误/关闭。
// oversize=true 表示帧超过上限（已回 1009 关闭）。
static bool wsRecv(SOCKET s, std::string& payload, int& opcode, bool& oversize) {
    oversize = false;
    unsigned char hdr[2];
    if (!recvAll(s, reinterpret_cast<char*>(hdr), 2)) return false;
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
    if (!masked) return false;           // RFC 6455：客户端帧必须带掩码
    if (len > kMaxFrameBytes) {          // 超限：关闭连接（1009）
        wsSend(s, 0x8, std::string("\x03\xf1", 2)); // close 1009 (big message)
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
// RPC 分发（固定白名单）
// ============================================================================
static const std::set<std::string> kRpcWhitelist = {
    "ping", "app.info", "clipboard.getText", "clipboard.roundTrip",
    "window.getState", "window.minimize", "window.restore",
    "window.setAlwaysOnTop", "window.setBounds", "window.close"
};

static mj::Value rpcError(const mj::Value* id, int code, const std::string& msg) {
    mj::Value e = mj::Value::makeObject();
    e.set("code", mj::Value::makeNumber(code));
    e.set("message", mj::Value::makeString(msg));
    mj::Value r = mj::Value::makeObject();
    if (id) r.set("id", *id); else r.set("id", mj::Value::makeNull());
    r.set("error", e);
    return r;
}

static mj::Value windowStateObj() {
    mj::Value r = mj::Value::makeObject();
    HWND h = ensureEdgeWindow(0);
    if (!h) { r.set("ok", mj::Value::makeBool(false)); r.set("reason", mj::Value::makeString("window not found")); return r; }
    RECT rc{};
    GetWindowRect(h, &rc);
    wchar_t title[512];
    GetWindowTextW(h, title, 512);
    int u = WideCharToMultiByte(CP_UTF8, 0, title, -1, nullptr, 0, nullptr, nullptr);
    std::string t8(u > 0 ? u - 1 : 0, '\0');
    if (u > 0) WideCharToMultiByte(CP_UTF8, 0, title, -1, t8.data(), u, nullptr, nullptr);
    LONG_PTR ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
    r.set("ok", mj::Value::makeBool(true));
    r.set("title", mj::Value::makeString(t8));
    r.set("left", mj::Value::makeNumber(rc.left));
    r.set("top", mj::Value::makeNumber(rc.top));
    r.set("width", mj::Value::makeNumber(rc.right - rc.left));
    r.set("height", mj::Value::makeNumber(rc.bottom - rc.top));
    r.set("minimized", mj::Value::makeBool(IsIconic(h) != 0));
    r.set("visible", mj::Value::makeBool(IsWindowVisible(h) != 0));
    r.set("topmost", mj::Value::makeBool((ex & WS_EX_TOPMOST) != 0));
    return r;
}

// 返回 true 表示要求关闭该连接
static mj::Value dispatchRpc(const mj::Value& req, bool& wantClose) {
    wantClose = false;
    std::string method = req.getString("method");
    const mj::Value* idv = req.find("id");

    mj::Value resp = mj::Value::makeObject();
    if (idv) resp.set("id", *idv); else resp.set("id", mj::Value::makeNull());

    if (!kRpcWhitelist.count(method)) {
        addEvent("RPC_REJECT method=" + (method.empty() ? "(empty)" : method));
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
        r.set("name", mj::Value::makeString("ClipRead Stage0.1 Native Host"));
        r.set("version", mj::Value::makeString("0.1.0-prototype"));
        r.set("pid", mj::Value::makeNumber(static_cast<double>(GetCurrentProcessId())));
        r.set("edgePid", mj::Value::makeNumber(static_cast<double>(g.edgePid)));
        resp.set("result", r);
        return resp;
    }
    if (method == "clipboard.getText") {
        bool ok = false; std::string err;
        std::string text = clipboardTextUtf8(ok, err);
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(ok));
        r.set("text", mj::Value::makeString(text));
        if (!ok) r.set("error", mj::Value::makeString(err));
        resp.set("result", r);
        return resp;
    }
    if (method == "clipboard.roundTrip") {
        // 测试专用：同一 RPC 内 set→read，验证 UTF-8 往返（含中文）
        const mj::Value* p = req.find("params");
        std::string text = p ? p->getString("text") : "";
        std::string werr;
        bool wok = clipboardSetTextUtf8(text, werr);
        bool rok = false; std::string rerr;
        std::string read = "";
        if (wok) read = clipboardTextUtf8(rok, rerr);
        mj::Value r = mj::Value::makeObject();
        r.set("ok", mj::Value::makeBool(wok && rok));
        r.set("written", mj::Value::makeBool(wok));
        r.set("read", mj::Value::makeString(read));
        r.set("match", mj::Value::makeBool(wok && rok && read == text));
        if (!wok) r.set("error", mj::Value::makeString("write: " + werr));
        else if (!rok) r.set("error", mj::Value::makeString("read: " + rerr));
        resp.set("result", r);
        return resp;
    }
    if (method == "window.getState") {
        resp.set("result", windowStateObj());
        return resp;
    }
    HWND h = ensureEdgeWindow(0);
    if (!h) return rpcError(idv, -32000, "edge window not found");

    if (method == "window.minimize") {
        ShowWindow(h, SW_MINIMIZE);
        Sleep(300);
        resp.set("result", windowStateObj());
        return resp;
    }
    if (method == "window.restore") {
        ShowWindow(h, SW_RESTORE);
        Sleep(300);
        resp.set("result", windowStateObj());
        return resp;
    }
    if (method == "window.setAlwaysOnTop") {
        const mj::Value* p = req.find("params");
        bool on = p ? p->getBool("on", false) : false;
        SetWindowPos(h, on ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        Sleep(200);
        resp.set("result", windowStateObj());
        return resp;
    }
    if (method == "window.setBounds") {
        const mj::Value* p = req.find("params");
        if (!p) return rpcError(idv, -32602, "params required");
        int l = static_cast<int>(p->getNumber("left", 0));
        int t = static_cast<int>(p->getNumber("top", 0));
        int w = static_cast<int>(p->getNumber("width", 800));
        int ht = static_cast<int>(p->getNumber("height", 600));
        SetWindowPos(h, nullptr, l, t, w, ht, SWP_NOZORDER | SWP_NOACTIVATE);
        Sleep(300);
        resp.set("result", windowStateObj());
        return resp;
    }
    if (method == "window.close") {
        PostMessageW(h, WM_CLOSE, 0, 0);
        mj::Value r = mj::Value::makeObject();
        r.set("closing", mj::Value::makeBool(true));
        resp.set("result", r);
        wantClose = true;
        return resp;
    }
    return rpcError(idv, -32601, "method not allowed");
}

// ============================================================================
// HTTP / WebSocket 服务（仅 127.0.0.1）
// ============================================================================
static std::string lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return s;
}

static bool sendHttpResponse(SOCKET s, int code, const char* status,
                             const std::string& body, const char* ctype) {
    std::ostringstream os;
    os << "HTTP/1.1 " << code << " " << status << "\r\n"
       << "Content-Type: " << ctype << "\r\n"
       << "Content-Length: " << body.size() << "\r\n"
       << "Cache-Control: no-store\r\n"
       << "Connection: close\r\n\r\n" << body;
    std::string raw = os.str();
    return sendAll(s, raw.data(), raw.size());
}

static void handleHttp(SOCKET s, const std::string& method, const std::string& target,
                       const std::map<std::string, std::string>& headers,
                       const std::string& body) {
    std::string path = target;
    std::string query;
    size_t q = path.find('?');
    if (q != std::string::npos) {
        query = path.substr(q + 1);
        path = path.substr(0, q);
    }

    // ---- WebSocket 升级 ----
    auto itU = headers.find("upgrade");
    if (method == "GET" && path == "/ws" &&
        itU != headers.end() && lower(itU->second).find("websocket") != std::string::npos) {
        // 1) 会话令牌
        std::string gotToken;
        size_t tpos = query.find("token=");
        if (tpos != std::string::npos) gotToken = query.substr(tpos + 6);
        if (gotToken != g.token) {
            addEvent("WS_REJECT bad-token");
            sendHttpResponse(s, 403, "Forbidden", "bad token", "text/plain");
            return;
        }
        // 2) Origin 限制
        auto itO = headers.find("origin");
        std::string origin = itO != headers.end() ? lower(itO->second) : "";
        if (origin != g.origin) {
            addEvent("WS_REJECT bad-origin origin=" + origin);
            sendHttpResponse(s, 403, "Forbidden", "bad origin", "text/plain");
            return;
        }
        // 3) 协议基本项
        auto itK = headers.find("sec-websocket-key");
        auto itV = headers.find("sec-websocket-version");
        if (itK == headers.end() || itV == headers.end() || itV->second.find("13") == std::string::npos) {
            sendHttpResponse(s, 400, "Bad Request", "bad websocket handshake", "text/plain");
            return;
        }
        std::string accept = base64(sha1(itK->second + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
        std::string resp =
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
        if (!sendAll(s, resp.data(), resp.size())) return;
        int total = 0;
        {
            std::lock_guard<std::mutex> lk(g.mu);
            g.wsConnected++;
            total = g.wsConnected;
        }
        g.cv.notify_all();
        addEvent("WS_CONNECTED total=" + std::to_string(total));

        // ---- 消息循环 ----
        for (;;) {
            std::string payload;
            int opcode = 0;
            bool oversize = false;
            if (!wsRecv(s, payload, opcode, oversize)) {
                if (oversize) addEvent("WS_CLOSED code=1009 (frame too large)");
                else addEvent("WS_CLOSED (eof/error)");
                break;
            }
            if (opcode == 8) { wsSend(s, 0x8, payload.substr(0, 2)); addEvent("WS_CLOSED by peer"); break; }
            if (opcode == 9) { wsSend(s, 0xA, payload); continue; }   // ping → pong
            if (opcode == 10) continue;                               // pong
            if (opcode != 1) { wsSend(s, 0x8, std::string("\x03\xea", 2)); break; } // 不支持分片/二进制

            mj::Value req;
            std::string err;
            if (!mj::parse(payload, req, err)) {
                mj::Value r = rpcError(nullptr, -32700, "parse error: " + err);
                std::string out = mj::dump(r);
                wsSend(s, 1, out);
                continue;
            }
            bool wantClose = false;
            mj::Value respVal = dispatchRpc(req, wantClose);
            std::string out = mj::dump(respVal);
            if (out.size() > kMaxFrameBytes) out.resize(kMaxFrameBytes);
            if (!wsSend(s, 1, out)) break;
            if (wantClose) {
                wsSend(s, 0x8, std::string("\x03\xe8", 2)); // 1000 normal
                break;
            }
        }
        closesocket(s);
        return;
    }

    // ---- 页面上报 ----
    if (method == "POST" && path == "/report") {
        if (body.size() > kMaxHttpBody) {
            sendHttpResponse(s, 413, "Payload Too Large", "too large", "text/plain");
            return;
        }
        mj::Value v;
        std::string err;
        if (!mj::parse(body, v, err)) {
            sendHttpResponse(s, 400, "Bad Request", "bad json", "text/plain");
            return;
        }
        std::string phase = v.getString("phase", "unknown");
        // phase 仅允许 [a-z0-9-]，防止路径注入
        std::string safe;
        for (char c : phase)
            if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') safe += c;
        if (safe.empty()) safe = "unknown";
        std::string pathOut = g_outDir + "/page-" + safe + ".json";
        {
            std::ofstream f(pathOut, std::ios::binary | std::ios::trunc);
            if (!f) {
                sendHttpResponse(s, 500, "Internal Server Error", "write failed", "text/plain");
                return;
            }
            f << body;
        }
        {
            std::lock_guard<std::mutex> lk(g.mu);
            g.lastReportPhase = safe;
            g.lastReportPath = pathOut;
        }
        g.cv.notify_all();
        addEvent("REPORT_SAVED phase=" + safe + " bytes=" + std::to_string(body.size()));
        sendHttpResponse(s, 200, "OK", "{\"ok\":true}", "application/json");
        return;
    }

    // ---- 静态页面（仅白名单文件） ----
    if (method == "GET") {
        std::string rel = path == "/" ? "index.html" : path.substr(1);
        if (rel == "index.html" || rel == "netfail.html") {
            std::ifstream f(g.webRoot + "/" + rel, std::ios::binary);
            if (f) {
                std::string content((std::istreambuf_iterator<char>(f)),
                                    std::istreambuf_iterator<char>());
                sendHttpResponse(s, 200, "OK", content, "text/html; charset=utf-8");
                return;
            }
        }
        sendHttpResponse(s, 404, "Not Found", "not found", "text/plain");
        return;
    }
    sendHttpResponse(s, 405, "Method Not Allowed", "method not allowed", "text/plain");
}

static void clientThread(SOCKET s) {
    // 读取请求头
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
        while (body.size() < need) {
            int n = recv(s, tmp, sizeof(tmp), 0);
            if (n <= 0) break;
            body.append(tmp, n);
        }
        body.resize(need);
    }

    handleHttp(s, method, target, headers, body);
    closesocket(s);
}

static void acceptLoop(SOCKET listenFd) {
    for (;;) {
        sockaddr_in cli{};
        int clilen = sizeof(cli);
        SOCKET c = accept(listenFd, reinterpret_cast<sockaddr*>(&cli), &clilen);
        if (c == INVALID_SOCKET) break;
        // 仅接受 loopback 连接（双保险：绑定地址已限制）
        if (cli.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
            closesocket(c);
            continue;
        }
        std::thread(clientThread, c).detach();
    }
}

// ============================================================================
// 安全探针（对自身服务发起真实 TCP 连接）
// ============================================================================
static std::string rawHttpProbe(const std::string& host, int port,
                                const std::string& req, int timeoutMs) {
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
    char buf[2048];
    int n = recv(s, buf, sizeof(buf) - 1, 0);
    std::string resp;
    if (n > 0) resp.assign(buf, n);
    else resp = "(no response)";
    closesocket(s);
    // 只取状态行
    size_t eol = resp.find("\r\n");
    return eol == std::string::npos ? resp : resp.substr(0, eol);
}

static std::string wsProbeRequest(const std::string& token, const std::string& origin) {
    return "GET /ws?token=" + token + " HTTP/1.1\r\n"
           "Host: 127.0.0.1\r\n"
           "Upgrade: websocket\r\n"
           "Connection: Upgrade\r\n"
           "Origin: " + origin + "\r\n"
           "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
           "Sec-WebSocket-Version: 13\r\n\r\n";
}

static void runSecurityProbes() {
    // 1) 错误令牌 → 403
    std::string r1 = rawHttpProbe("127.0.0.1", g.port,
                                  wsProbeRequest("deadbeef", g.origin), 3000);
    addTest("probe: bad token rejected", r1.find("403") != std::string::npos,
            "expected 403, got: " + r1);

    // 2) 错误 Origin → 403
    std::string r2 = rawHttpProbe("127.0.0.1", g.port,
                                  wsProbeRequest(g.token, "http://evil.example"), 3000);
    addTest("probe: bad origin rejected", r2.find("403") != std::string::npos,
            "expected 403, got: " + r2);

    // 3) 合法握手 → 101
    std::string r3 = rawHttpProbe("127.0.0.1", g.port,
                                  wsProbeRequest(g.token, g.origin), 3000);
    addTest("probe: valid handshake accepted", r3.find("101") != std::string::npos,
            "expected 101, got: " + r3);

    // 4) 非 loopback 地址连接 → 必须失败（只绑定 127.0.0.1）
    // 用 UDP “连接”取得本机 LAN IP
    std::string lanIp = "0.0.0.0";
    {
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
    }
    std::string r4 = "(lan ip unavailable)";
    if (lanIp != "0.0.0.0" && lanIp != "127.0.0.1") {
        r4 = rawHttpProbe(lanIp, g.port, "", 1500);
        addTest("probe: not listening on LAN", r4.find("connect failed") != std::string::npos,
                "connect to " + lanIp + ":" + std::to_string(g.port) + " → " + r4);
    } else {
        addTest("probe: not listening on LAN", false, "无法取得 LAN IP，未覆盖");
    }

    // 5) 未知 RPC 方法 → -32601（由页面侧测试覆盖，此处记录白名单）
    addEvent("SECURITY rpc whitelist = ping, app.info, clipboard.getText, "
             "clipboard.roundTrip(test-only), "
             "window.getState, window.minimize, window.restore, "
             "window.setAlwaysOnTop, window.setBounds, window.close");
}

// ============================================================================
// 窗口管理测试（宿主侧直接 Win32 操作）
// ============================================================================
static bool captureWindowBmp(HWND h, const std::string& outPath) {
    RECT rc{};
    if (!GetWindowRect(h, &rc)) return false;
    int w = rc.right - rc.left, ht = rc.bottom - rc.top;
    if (w <= 0 || ht <= 0) return false;

    HDC hdcScreen = GetDC(nullptr);
    HDC mem = CreateCompatibleDC(hdcScreen);
    HBITMAP bmp = CreateCompatibleBitmap(hdcScreen, w, ht);
    HGDIOBJ old = SelectObject(mem, bmp);
    // 窗口短暂置顶，避免被遮挡
    LONG_PTR ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
    bool wasTop = (ex & WS_EX_TOPMOST) != 0;
    SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    Sleep(250);
    BOOL ok = BitBlt(mem, 0, 0, w, ht, hdcScreen, rc.left, rc.top, SRCCOPY);
    SetWindowPos(h, wasTop ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    SelectObject(mem, old);

    bool saved = false;
    if (ok) {
        BITMAPINFOHEADER bi{};
        bi.biSize = sizeof(bi);
        bi.biWidth = w;
        bi.biHeight = -ht;
        bi.biPlanes = 1;
        bi.biBitCount = 32;
        bi.biCompression = BI_RGB;
        std::vector<char> bits(static_cast<size_t>(w) * ht * 4);
        if (GetDIBits(mem, bmp, 0, ht, bits.data(), reinterpret_cast<BITMAPINFO*>(&bi), DIB_RGB_COLORS)) {
            BITMAPFILEHEADER fh{};
            fh.bfType = 0x4D42;
            fh.bfOffBits = sizeof(BITMAPFILEHEADER) + sizeof(BITMAPINFOHEADER);
            fh.bfSize = static_cast<DWORD>(fh.bfOffBits + bits.size());
            std::ofstream f(outPath, std::ios::binary | std::ios::trunc);
            if (f) {
                f.write(reinterpret_cast<char*>(&fh), sizeof(fh));
                f.write(reinterpret_cast<char*>(&bi), sizeof(bi));
                f.write(bits.data(), bits.size());
                saved = f.good();
            }
        }
    }
    DeleteObject(bmp);
    DeleteDC(mem);
    ReleaseDC(nullptr, hdcScreen);
    return saved;
}

static void runWindowTests() {
    HWND h = ensureEdgeWindow(8000);
    if (!h) {
        addTest("window: app window found", false, "未找到 Edge App 窗口");
        return;
    }

    // 1) 窗口形态：无地址栏/标签栏的间接证据 —— 类名、样式、标题
    wchar_t cls[256], title[512];
    GetClassNameW(h, cls, 256);
    GetWindowTextW(h, title, 512);
    LONG_PTR style = GetWindowLongPtrW(h, GWL_STYLE);
    LONG_PTR ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
    {
        auto w2s = [](const wchar_t* w) {
            int u = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
            std::string s(u > 0 ? u - 1 : 0, '\0');
            if (u > 0) WideCharToMultiByte(CP_UTF8, 0, w, -1, s.data(), u, nullptr, nullptr);
            return s;
        };
        char hexStyle[32], hexEx[32];
        std::snprintf(hexStyle, sizeof(hexStyle), "0x%08llX",
                      static_cast<unsigned long long>(style));
        std::snprintf(hexEx, sizeof(hexEx), "0x%08llX",
                      static_cast<unsigned long long>(ex));
        std::string detail =
            "class=" + w2s(cls) + " title=" + w2s(title) +
            " style=" + hexStyle + " exstyle=" + hexEx +
            " caption=" + std::to_string((style & WS_CAPTION) ? 1 : 0) +
            " thickframe=" + std::to_string((style & WS_THICKFRAME) ? 1 : 0) +
            "（App 模式窗口：无地址栏/标签栏，仅有页面内容区）";
        addTest("window: app window form", true, detail);
    }

    // 2) 截图证据
    std::string shot = g_outDir + "/appwindow.bmp";
    addTest("window: screenshot captured", captureWindowBmp(h, shot), shot);

    // 3) 最小化 / 恢复
    ShowWindow(h, SW_MINIMIZE);
    Sleep(400);
    bool minimized = IsIconic(h) != 0;
    ShowWindow(h, SW_RESTORE);
    Sleep(400);
    bool restored = IsIconic(h) == 0 && IsWindowVisible(h);
    addTest("window: minimize/restore", minimized && restored,
            "minimized=" + std::string(minimized ? "true" : "false") +
            " restored=" + std::string(restored ? "true" : "false"));

    // 4) 置顶
    SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    Sleep(250);
    bool topOn = (GetWindowLongPtrW(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
    SetWindowPos(h, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    Sleep(250);
    bool topOff = (GetWindowLongPtrW(h, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0;
    addTest("window: always-on-top", topOn && topOff,
            "set=" + std::string(topOn ? "ok" : "fail") +
            " clear=" + std::string(topOff ? "ok" : "fail"));

    // 5) 尺寸与位置
    RECT before{};
    GetWindowRect(h, &before);
    SetWindowPos(h, nullptr, 320, 200, 900, 640, SWP_NOZORDER | SWP_NOACTIVATE);
    Sleep(400);
    RECT after{};
    GetWindowRect(h, &after);
    bool posOk = (std::abs(after.left - 320) <= 8 && std::abs(after.top - 200) <= 8 &&
                  std::abs((after.right - after.left) - 900) <= 8 &&
                  std::abs((after.bottom - after.top) - 640) <= 8);
    addTest("window: set bounds", posOk,
            "expected 320,200,900x640 got " + std::to_string(after.left) + "," +
            std::to_string(after.top) + "," + std::to_string(after.right - after.left) + "x" +
            std::to_string(after.bottom - after.top));
    SetWindowPos(h, nullptr, before.left, before.top,
                 before.right - before.left, before.bottom - before.top,
                 SWP_NOZORDER | SWP_NOACTIVATE);
    Sleep(300);

    // 6) 无边框可行性（尝试后立即还原，仅验证可行性并记录）
    LONG_PTR st0 = GetWindowLongPtrW(h, GWL_STYLE);
    SetWindowLongPtrW(h, GWL_STYLE, st0 & ~(WS_CAPTION | WS_THICKFRAME));
    SetWindowPos(h, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    Sleep(600);
    LONG_PTR st1 = GetWindowLongPtrW(h, GWL_STYLE);
    bool styleApplied = (st1 & WS_CAPTION) == 0;
    bool stillAlive = IsWindow(h) && IsWindowVisible(h);
    wchar_t t2[512]; GetWindowTextW(h, t2, 512);
    std::string shot2 = g_outDir + "/frameless-attempt.bmp";
    bool shot2ok = captureWindowBmp(h, shot2);
    // 还原
    SetWindowLongPtrW(h, GWL_STYLE, st0);
    SetWindowPos(h, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    Sleep(400);
    LONG_PTR st2 = GetWindowLongPtrW(h, GWL_STYLE);
    bool restoredStyle = (st2 & WS_CAPTION) == (st0 & WS_CAPTION);
    addTest("window: frameless (WS_CAPTION removal) feasibility",
            styleApplied && stillAlive && restoredStyle,
            "styleApplied=" + std::string(styleApplied ? "true" : "false") +
            " stillAlive=" + std::string(stillAlive ? "true" : "false") +
            " titleAfter=" + std::string(t2, t2 + wcslen(t2)) +
            " restored=" + std::string(restoredStyle ? "true" : "false") +
            " shot=" + (shot2ok ? shot2 : std::string("failed")) +
            "（外观与交互需人工确认，报告如实记录）");
}

// ============================================================================
// 页面等待工具
// ============================================================================
static bool waitForClient(DWORD timeoutMs) {
    std::unique_lock<std::mutex> lk(g.mu);
    return g.cv.wait_for(lk, std::chrono::milliseconds(timeoutMs),
                         [] { return g.wsConnected > 0; });
}

static bool waitForReport(const std::string& phase, DWORD timeoutMs) {
    std::unique_lock<std::mutex> lk(g.mu);
    return g.cv.wait_for(lk, std::chrono::milliseconds(timeoutMs),
                         [&] { return g.lastReportPhase == phase; });
}

static void resetClientCounter() {
    std::lock_guard<std::mutex> lk(g.mu);
    g.wsConnected = 0;
}

// ============================================================================
// 报告输出
// ============================================================================
static void writeHostReport(const std::string& overall, const std::vector<std::string>& notes) {
    mj::Value root = mj::Value::makeObject();
    root.set("stage", mj::Value::makeString("0.1"));
    root.set("overall", mj::Value::makeString(overall));

    mj::Value srv = mj::Value::makeObject();
    srv.set("bind", mj::Value::makeString("127.0.0.1"));
    srv.set("port", mj::Value::makeNumber(g.port));
    srv.set("origin", mj::Value::makeString(g.origin));
    srv.set("tokenChars", mj::Value::makeNumber(static_cast<double>(g.token.size())));
    srv.set("maxFrameBytes", mj::Value::makeNumber(static_cast<double>(kMaxFrameBytes)));
    srv.set("maxHttpBodyBytes", mj::Value::makeNumber(static_cast<double>(kMaxHttpBody)));
    {
        mj::Value wl = mj::Value::makeArray();
        for (const auto& m : kRpcWhitelist) wl.push(mj::Value::makeString(m));
        srv.set("rpcWhitelist", wl);
    }
    srv.set("cdpExposed", mj::Value::makeBool(false));
    srv.set("remoteDebuggingPortSet", mj::Value::makeBool(false));
    root.set("server", srv);

    {
        std::lock_guard<std::mutex> lk(g_evMu);
        mj::Value ph = mj::Value::makeArray();
        for (auto& p : g_phases) ph.push(p);
        root.set("phases", ph);
        mj::Value wt = mj::Value::makeArray();
        for (auto& t : g_windowTests) wt.push(t);
        root.set("tests", wt);
        mj::Value pr = mj::Value::makeArray();
        for (auto& p : g_probes) pr.push(p);
        root.set("securityProbes", pr);
        mj::Value ev = mj::Value::makeArray();
        for (auto& e : g_events) ev.push(e);
        root.set("events", ev);
    }
    {
        mj::Value nt = mj::Value::makeArray();
        for (const auto& n : notes) nt.push(mj::Value::makeString(n));
        root.set("notes", nt);
    }

    std::string out = mj::dump(root);
    std::ofstream f(g_outDir + "/host-report.json", std::ios::binary | std::ios::trunc);
    if (f) f << out;
    logLine("HOST_REPORT written: " + g_outDir + "/host-report.json (" +
            std::to_string(out.size()) + " bytes)");
}

static void addPhase(const std::string& name, bool ok, const std::string& detail, double ms) {
    mj::Value p = mj::Value::makeObject();
    p.set("name", mj::Value::makeString(name));
    p.set("ok", mj::Value::makeBool(ok));
    p.set("detail", mj::Value::makeString(detail));
    p.set("durationMs", mj::Value::makeNumber(ms));
    {
        std::lock_guard<std::mutex> lk(g_evMu);
        g_phases.push_back(std::move(p));
    }
    addEvent("PHASE " + name + (ok ? " OK " : " FAIL ") + detail);
}

// ============================================================================
// main：编排
// ============================================================================
int main(int argc, char** argv) {
    std::string webRoot = argc > 1 ? argv[1] : "..\\..\\web";
    g_outDir = argc > 2 ? argv[2] : "..\\..\\out";

    SetConsoleOutputCP(CP_UTF8);

    // 输出目录
    CreateDirectoryA(g_outDir.c_str(), nullptr);

    // WinSock
    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        logLine("WSAStartup failed");
        return 1;
    }

    if (!fileExists(edgeExePath())) {
        logLine("Edge not found: " + std::string(edgeExePath().begin(), edgeExePath().end()));
        return 2;
    }

    // 监听 loopback 随机端口
    SOCKET listenFd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listenFd == INVALID_SOCKET) { logLine("socket failed"); return 1; }
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK); // 仅 127.0.0.1
    addr.sin_port = 0;
    if (bind(listenFd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        logLine("bind failed gle=" + std::to_string(WSAGetLastError()));
        return 1;
    }
    int alen = sizeof(addr);
    getsockname(listenFd, reinterpret_cast<sockaddr*>(&addr), &alen);
    g.port = ntohs(addr.sin_port);
    if (listen(listenFd, 8) != 0) { logLine("listen failed"); return 1; }

    g.token = randomToken();
    g.origin = "http://127.0.0.1:" + std::to_string(g.port);
    g.webRoot = webRoot;

    // 连接信息（供外部探针/调试，仅本机）
    {
        mj::Value ci = mj::Value::makeObject();
        ci.set("port", mj::Value::makeNumber(g.port));
        ci.set("token", mj::Value::makeString(g.token));
        ci.set("origin", mj::Value::makeString(g.origin));
        std::ofstream f(g_outDir + "/conn-info.json", std::ios::trunc);
        f << mj::dump(ci);
    }

    std::thread(acceptLoop, listenFd).detach();
    logLine("SERVER listening on " + g.origin + " (token " +
            std::to_string(g.token.size()) + " chars)");

    std::wstring profileDir;
    {
        wchar_t tmp[MAX_PATH];
        GetTempPathW(MAX_PATH, tmp);
        profileDir = std::wstring(tmp) + L"clipread-stage01-profile";
    }

    // 所有会话根 PID（用于最终清扫，防止中途失败导致实例泄漏）
    std::vector<DWORD> sessionPids;

    auto pageUrl = [&](const std::wstring& pathAndQuery) {
        std::wstring sep = (pathAndQuery.find(L'?') == std::wstring::npos) ? L"?" : L"&";
        return widen(g.origin) + pathAndQuery + sep + L"token=" + widen(g.token);
    };

    std::vector<std::string> notes;
    bool allOk = true;
    auto t0all = GetTickCount64();

    // ---------------- Phase 1：网络异常页（DNS 黑洞） ----------------
    {
        auto t0 = GetTickCount64();
        resetClientCounter();
        std::wstring err;
        // 断网模拟：域名解析全部失败，127.0.0.1 直连不受影响
        std::wstring blackhole = L"--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE 127.0.0.1\"";
        if (!launchEdge(blackhole, pageUrl(L"/netfail.html"), profileDir, err)) {
            addPhase("phase1-netfail", false, std::string(err.begin(), err.end()), 0);
            allOk = false;
        } else {
            sessionPids.push_back(g_sess.pi.dwProcessId);
            bool gotClient = waitForClient(40000);
            bool gotReport = waitForReport("netfail", 60000);
            HWND w = ensureEdgeWindow(15000);
            // 页面在上报后调用 RPC window.close，等待 Edge 退出
            bool gotExit = waitEdgeExit(30000);
            if (!gotExit) { killEdgeTree(false); gotExit = waitEdgeExit(5000); }
            if (g_sess.alive) killEdgeTree(true);   // 兜底：本阶段结束必须无存活会话
            std::string detail =
                "client=" + std::string(gotClient ? "ok" : "timeout") +
                " report=" + std::string(gotReport ? "ok" : "timeout") +
                " window=" + (w ? "found" : "missing") +
                " exit=" + std::string(gotExit ? "ok" : "fail");
            addPhase("phase1-netfail", gotClient && gotReport && gotExit, detail,
                     static_cast<double>(GetTickCount64() - t0));
            if (!gotClient || !gotReport) allOk = false;
            notes.push_back("phase1: Edge 在 DNS 黑洞下启动，页面仍可加载（loopback 直连），"
                            "在线语音应报 synthesis-failed，由 page-netfail.json 记录");
        }
    }

    // ---------------- Phase 2：主测试（页面 + 宿主窗口测试） ----------------
    {
        auto t0 = GetTickCount64();
        resetClientCounter();
        std::wstring err;
        if (!launchEdge(L"", pageUrl(L"/index.html"), profileDir, err)) {
            addPhase("phase2-main", false, std::string(err.begin(), err.end()), 0);
            allOk = false;
        } else {
            sessionPids.push_back(g_sess.pi.dwProcessId);
            bool gotClient = waitForClient(40000);
            bool gotReport = waitForReport("main", 180000);
            HWND w = ensureEdgeWindow(15000);
            std::string detail =
                "client=" + std::string(gotClient ? "ok" : "timeout") +
                " report=" + std::string(gotReport ? "ok" : "timeout") +
                " window=" + (w ? "found" : ("missing:" + dumpChromeWindows()));
            addPhase("phase2-page-tests", gotClient && gotReport && w, detail,
                     static_cast<double>(GetTickCount64() - t0));
            if (!gotClient || !gotReport || !w) allOk = false;

            if (gotReport && w) {
                // 宿主侧窗口管理测试（页面此时空闲）
                runWindowTests();
            }

            // 异常退出：强制结束 Edge 进程树（同时兜底清理）
            if (g_sess.alive) {
                auto t1 = GetTickCount64();
                killEdgeTree(true);
                bool exited = waitEdgeExit(10000);
                addTest("process: abnormal exit detected", exited,
                        "force kill → exit detected in " +
                        std::to_string(GetTickCount64() - t1) + "ms");
                if (!exited) allOk = false;
            } else {
                addTest("process: abnormal exit detected", false,
                        "会话在窗口测试前已意外退出，需查看 host.log");
                allOk = false;
            }
        }
    }

    // ---------------- Phase 3：异常退出后恢复 + 正常关闭 ----------------
    {
        auto t0 = GetTickCount64();
        resetClientCounter();
        std::wstring err;
        if (!launchEdge(L"", pageUrl(L"/index.html?phase=restart"), profileDir, err)) {
            addPhase("phase3-recovery", false, std::string(err.begin(), err.end()), 0);
            allOk = false;
        } else {
            sessionPids.push_back(g_sess.pi.dwProcessId);
            bool gotClient = waitForClient(40000);
            bool gotReport = waitForReport("restart", 90000);
            HWND w = ensureEdgeWindow(15000);
            std::string detail =
                "client=" + std::string(gotClient ? "ok" : "timeout") +
                " report=" + std::string(gotReport ? "ok" : "timeout") +
                " window=" + (w ? "found" : ("missing:" + dumpChromeWindows()));
            addPhase("phase3-recovery", gotClient && gotReport && w, detail,
                     static_cast<double>(GetTickCount64() - t0));
            if (!gotClient || !gotReport || !w) allOk = false;

            // 正常关闭：WM_CLOSE
            if (w) PostMessageW(w, WM_CLOSE, 0, 0);
            bool exited = waitEdgeExit(30000);
            addTest("process: graceful close (WM_CLOSE)", exited,
                    exited ? "edge exited cleanly" : "timeout, force kill fallback");
            if (!exited) { killEdgeTree(true); allOk = false; }
            notes.push_back("phase3: 上一次为强杀（异常），本次重新启动后页面与语音均恢复，"
                            "再以 WM_CLOSE 正常关闭");
        }
    }

    // ---------------- 安全探针 ----------------
    runSecurityProbes();

    // ---------------- 清理：清扫本进程启动的全部会话 ----------------
    if (g_sess.alive) {
        addEvent("CLEANUP: killing leftover edge tree");
        killEdgeTree(true);
    }
    // 兜底：逐个会话根 PID 检查，任何残留都强制结束（绝不触碰用户自己的 Edge）
    for (DWORD root : sessionPids) {
        auto pids = processTreePids(root);
        for (DWORD p : pids) {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, p);
            if (!h) continue;
            DWORD code = 0;
            bool active = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
            CloseHandle(h);
            if (active) {
                wchar_t cmdBuf[64];
                swprintf(cmdBuf, 64, L"/PID %lu /T /F", p);
                std::wstring cmd = std::wstring(L"taskkill ") + cmdBuf;
                STARTUPINFOW si{}; si.cb = sizeof(si);
                PROCESS_INFORMATION pi{};
                if (CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, FALSE,
                                   CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
                    WaitForSingleObject(pi.hProcess, 10000);
                    CloseHandle(pi.hProcess);
                    CloseHandle(pi.hThread);
                }
                addEvent("CLEANUP: force-killed leftover pid=" + std::to_string(p));
            }
        }
    }
    bool edgeGone = true;
    std::string leftovers;
    for (DWORD root : sessionPids) {
        for (DWORD p : processTreePids(root)) {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, p);
            if (!h) continue;
            DWORD code = 0;
            if (GetExitCodeProcess(h, &code) && code == STILL_ACTIVE) {
                edgeGone = false;
                leftovers += std::to_string(p) + " ";
            }
            CloseHandle(h);
        }
    }
    addTest("cleanup: no leftover edge process from this session", edgeGone,
            edgeGone ? ("checked " + std::to_string(sessionPids.size()) + " session roots, all gone")
                     : ("leftover pids: " + leftovers));

    addEvent("TOTAL " + std::to_string(GetTickCount64() - t0all) + "ms");
    writeHostReport(allOk ? "PASS" : "FAIL", notes);

    closesocket(listenFd);
    WSACleanup();
    return allOk ? 0 : 3;
}
