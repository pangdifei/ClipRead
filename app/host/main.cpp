// ClipRead 正式宿主 — 入口（Stage 1；Stage 2 单文件桌面模式）
// 用法：
//   clipread_host                             单文件桌面模式（内嵌 web 资源，无参数）
//   clipread_host <webRoot> <outDir>          正常运行（启动 Edge App Mode 会话）
//   clipread_host <webRoot> <outDir> --selftest   部分1 安全自检（验收 #1–#4、#13）
//   clipread_host <webRoot> <outDir> --part2test  部分2 自动化（路径/参数/身份/清理/Job 实验）
//   clipread_host <webRoot> <outDir> --gestures   部分2 真实手势集成测试（testMode 采集事件）
#include "server.hpp"
#include "rpc.hpp"
#include "config.hpp"
#include "clipboard.hpp"
#include "edge.hpp"
#include "minjson.hpp"

#include <winsock2.h>
#include <windows.h>
#include <tlhelp32.h>

#include <string>
#include <vector>
#include <utility>
#include <set>
#include <fstream>
#include <cstdio>

static std::string g_outDir;

static BOOL WINAPI consoleCtrl(DWORD type) {
    (void)type;
    serverStop();       // 解除 accept / 主循环阻塞
    return TRUE;
}

// ---------- 小工具 ----------

static std::string u8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, s.data(), n, nullptr, nullptr);
    s.pop_back();
    return s;
}

static std::string regStr(const wchar_t* name) {
    wchar_t buf[256] = L"";
    DWORD sz = sizeof(buf);
    if (RegGetValueW(HKEY_LOCAL_MACHINE,
                     L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
                     name, RRF_RT_REG_SZ, nullptr, buf, &sz) != ERROR_SUCCESS)
        return "";
    return u8(buf);
}

static std::string osInfo() {
    return regStr(L"ProductName") + " " + regStr(L"DisplayVersion") +
           " build " + regStr(L"CurrentBuildNumber");
}

static mj::Value jparse(const std::string& s) {
    mj::Value v;
    std::string e;
    if (!mj::parse(s, v, e)) return mj::Value::makeObject();
    return v;
}

static int jarr(const mj::Value& v, const char* k) {
    const mj::Value* a = v.find(k);
    return (a && a->type == mj::Value::Arr) ? static_cast<int>(a->arr.size()) : -1;
}

static bool jbool(const mj::Value& v, const char* k, bool d = false) {
    const mj::Value* a = v.find(k);
    return (a && a->type == mj::Value::Bool) ? a->boolean : d;
}

static double jnum(const mj::Value& v, const char* k, double d = 0) {
    const mj::Value* a = v.find(k);
    return (a && a->type == mj::Value::Number) ? a->number : d;
}

// ---------- msedge 进程快照（用户自有 Edge 保护 / 残留复核） ----------

struct EdgePidSnap {
    DWORD pid = 0;
    FILETIME create{};
};

static std::vector<EdgePidSnap> snapshotMsedge() {
    std::vector<EdgePidSnap> out;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return out;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, L"msedge.exe") != 0) continue;
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
            if (!h) continue;
            FILETIME c{}, e{}, k{}, u{};
            if (GetProcessTimes(h, &c, &e, &k, &u))
                out.push_back(EdgePidSnap{pe.th32ProcessID, c});
            CloseHandle(h);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return out;
}

static bool aliveSameCreate(const EdgePidSnap& s) {
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, s.pid);
    if (!h) return false;
    FILETIME c{}, e{}, k{}, u{};
    bool ok = GetProcessTimes(h, &c, &e, &k, &u) && CompareFileTime(&c, &s.create) == 0;
    CloseHandle(h);
    return ok;
}

// ============================================================================
// 部分 2 自动化测试
// ============================================================================
static int runPart2Test(const std::string& outDir) {
    struct T { std::string name; bool ok; std::string detail; };
    std::vector<T> ts;
    std::vector<DWORD> roots;
    auto add = [&](const std::string& n, bool ok, const std::string& d) {
        ts.push_back(T{n, ok, d});
        std::printf("PART2 %s %s -- %s\n", ok ? "PASS" : "FAIL", n.c_str(), d.c_str());
        std::fflush(stdout);
    };

    // 报告写出（所有退出路径共用）
    auto finish = [&](int exitCode) -> int {
        int pass = 0;
        for (auto& t : ts) if (t.ok) ++pass;
        bool allOk = (pass == static_cast<int>(ts.size()));
        if (allOk && exitCode != 0) exitCode = 0;
        if (!allOk) exitCode = 5;   // 任何断言失败 → 非零退出
        mj::Value rep = mj::Value::makeObject();
        rep.set("stage", mj::Value::makeString("1-part2"));
        rep.set("overall", mj::Value::makeString(allOk ? "PASS" : "FAIL"));
        rep.set("pass", mj::Value::makeNumber(pass));
        rep.set("total", mj::Value::makeNumber(static_cast<double>(ts.size())));
        mj::Value env = mj::Value::makeObject();
        {
            std::wstring perr2;
            std::wstring p2 = edgeFindPath(perr2);
            env.set("edgePath", mj::Value::makeString(p2.empty() ? u8(perr2) : u8(p2)));
        }
        env.set("edgeVersion", mj::Value::makeString(edgeVersion()));
        env.set("os", mj::Value::makeString(osInfo()));
        rep.set("env", env);
        rep.set("diag", jparse(edgeDiagnosticsJson()));
        mj::Value ra = mj::Value::makeArray();
        for (DWORD r : roots) ra.push(mj::Value::makeNumber(static_cast<double>(r)));
        rep.set("roots", ra);
        mj::Value ta = mj::Value::makeArray();
        for (auto& t : ts) {
            mj::Value o = mj::Value::makeObject();
            o.set("name", mj::Value::makeString(t.name));
            o.set("ok", mj::Value::makeBool(t.ok));
            o.set("detail", mj::Value::makeString(t.detail));
            ta.push(o);
        }
        rep.set("tests", ta);
        {
            std::ofstream f(outDir + "/part2-report.json",
                            std::ios::binary | std::ios::trunc);
            if (f) f << mj::dump(rep);
        }
        std::printf("PART2 OVERALL: %s (%d/%d)\n", allOk ? "PASS" : "FAIL",
                    pass, static_cast<int>(ts.size()));
        std::fflush(stdout);
        return exitCode;
    };

    // --- P0: 路径探测 ---
    std::wstring perr;
    std::wstring epath = edgeFindPath(perr);
    add("edge: path probe (x64/x86/App Paths)", !epath.empty(),
        epath.empty() ? u8(perr) : u8(epath));
    if (epath.empty()) return finish(5);

    std::vector<EdgePidSnap> pre = snapshotMsedge();

    // --- P0: 启动 #1 + 参数断言 ---
    std::string url = g_app.origin + "/#token=" + g_app.token;
    std::wstring err;
    bool ok = edgeLaunch(url, err);
    add("edge: launch #1 (app mode, isolated profile)", ok, ok ? u8(epath) : u8(err));
    if (!ok) return finish(5);
    roots.push_back(edgeRootPid());

    std::string args = edgeLaunchArgsSanitized();
    add("args: --app + --user-data-dir present",
        args.find("--app=") != std::string::npos &&
        args.find("--user-data-dir=") != std::string::npos, args);
    add("args: no --autoplay-policy (P0-4)",
        args.find("--autoplay-policy") == std::string::npos, args);
    add("args: no remote debugging / CDP",
        args.find("--remote-debugging") == std::string::npos, args);
    add("args: session token not recorded",
        g_app.token.empty() || args.find(g_app.token) == std::string::npos, args);

    // --- 身份记录 ---
    Sleep(3500);
    add("identity: root handle alive after launch",
        edgeRootAlive(), "pid=" + std::to_string(roots.back()));
    add("identity: root pid + createTime recorded",
        !edgeRootCreateTimeIso().empty(), edgeRootCreateTimeIso());
    std::string childrenJson = edgeChildrenJson();
    mj::Value cj = jparse(childrenJson);
    int nchild = jarr(cj, "children");
    add("identity: children recorded (pid + createTime)", nchild >= 1,
        "children=" + std::to_string(nchild) + " " + childrenJson);

    // --- 清理（全链路身份核验） ---
    std::string clean = edgeCleanupAll();
    mj::Value cv = jparse(clean);
    add("cleanup: root terminated after verification", jbool(cv, "rootDead"), clean);
    int nk = jarr(cv, "killed"), nsk = jarr(cv, "skipped");
    add("cleanup: targets killed with pid+createTime check", nk >= 1,
        "killed=" + std::to_string(nk));
    add("cleanup: no unverified skips (identity all confirmed)", nsk == 0,
        "skipped=" + std::to_string(nsk) + " " + clean);
    add("cleanup: residual == 0", jnum(cv, "residual") == 0, clean);

    // --- Job Object 实验（补充手段实测） ---
    std::string clean2;
    edgeSetJobEnabled(true);    ok = edgeLaunch(url, err);
    add("job-exp: launch #2 with job enabled", ok, ok ? "" : u8(err));
    if (ok) {
        roots.push_back(edgeRootPid());
        Sleep(3500);
        int memCount = 0;
        std::string mems = edgeJobMembersJson(memCount);
        add("job-exp: job attached, members >= 2", memCount >= 2,
            "members=" + std::to_string(memCount) + " " + mems);
        // 先锚定子进程身份（pid+createTime 记录 + 父链 pins），
        // 使随后的清理能核验并接管 job 未杀净的漏网者
        std::string anchored = edgeChildrenJson();
        (void)anchored;   // 身份锚定副作用即目的
        std::string jd;
        int alive = edgeJobCloseKill(jd);
        add("job-exp: KILL_ON_JOB_CLOSE terminates all members", alive == 0,
            "stillAlive=" + std::to_string(alive) + " " + jd);
        clean2 = edgeCleanupAll();
        mj::Value c2 = jparse(clean2);
        add("job-exp: root exited after job close", jbool(c2, "rootDead"), clean2);
        add("job-exp: residual == 0", jnum(c2, "residual") == 0, clean2);
    }

    // --- 用户自有 Edge 保护 ---
    // 语义（与 PS 复核一致）：违规 = 预先存在的进程被"我们"杀掉（出现在
    // killed/skipped 记录）。用户 Edge 自行回收（utility/GPU churn）不算违规。
    auto collectTouched = [](const std::string& s, std::set<DWORD>& out) {
        size_t pos = 0;
        while ((pos = s.find("pid ", pos)) != std::string::npos) {
            size_t i = pos + 4;
            DWORD v = 0;
            bool any = false;
            while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
                v = v * 10 + static_cast<DWORD>(s[i] - '0');
                ++i; any = true;
            }
            if (any) out.insert(v);
            pos = i;
        }
    };
    std::set<DWORD> touched;
    collectTouched(clean, touched);
    if (!clean2.empty()) collectTouched(clean2, touched);

    std::string missing, violations;
    int missingN = 0, vN = 0;
    for (const auto& p : pre) {
        if (aliveSameCreate(p)) continue;
        if (!missing.empty()) missing += ",";
        missing += std::to_string(p.pid);
        ++missingN;
        if (touched.count(p.pid)) {
            if (!violations.empty()) violations += ",";
            violations += std::to_string(p.pid);
            ++vN;
        }
    }
    add("preserve: no pre-existing Edge killed by us", vN == 0,
        "pre=" + std::to_string(pre.size()) +
        " missing=[" + missing + "] touchedByUs=[" + violations + "]" +
        (missingN > vN ? " (external churn, untouched by us)" : ""));

    return finish(0);
}

// ============================================================================
// 集成测试模式（--gestures 部分2 手势 / --readertest 部分4 阅读与语音 /
//               --cliptest 部分3 剪贴板输入）
// ============================================================================
enum class TestKind { Gestures, Reader, Clipboard };

static int runIntegration(const std::string& outDir, TestKind kind) {
    g_app.testMode = true;   // 开放 test.event 采集（仅此模式）
    clipboardStart();
    SetConsoleCtrlHandler(consoleCtrl, TRUE);

    std::wstring err;
    std::string url = g_app.origin + "/#token=" + g_app.token;
    if (!edgeLaunch(url, err)) {
        std::printf("edge launch failed: %s\n", u8(err).c_str());
        serverStop();
        return 2;
    }
    std::printf("EDGE_LAUNCH pid=%lu args=%s\n",
                edgeRootPid(), edgeLaunchArgsSanitized().c_str());
    if (kind == TestKind::Gestures) {
        std::printf("Gesture test window is open. Click in the Edge window:\n");
        std::printf("  A = cold-start first click        (expect onstart)\n");
        std::printf("  B = replace task while speaking   (old stops, new onstart)\n");
        std::printf("  C = cancel + 100ms delayed submit (expect onstart)\n");
        std::printf("  D1 = click while network OFF      (expect onerror)\n");
        std::printf("  D2 = click after network restored (expect onstart)\n");
    } else if (kind == TestKind::Clipboard) {
        std::printf("Clipboard input window is open; the test auto-starts (button also clickable):\n");
        std::printf("  C1 A/B/C storm / C2 transient lock / C3 persistent read failure\n");
        std::printf("  C4 empty / C5 external clear / C6 non-text / C7 recovery\n");
        std::printf("  C8 refresh: sync must not restore reading text\n");
    } else {
        std::printf("Reader integration window is open; the test auto-starts (button also clickable):\n");
        std::printf("  S1 cold-start first click / S2 clipboard replace / S3 pause-resume)\n");
        std::printf("  S4 play-50ms-stop / S5 play x5 / S6 long text / S7 blackhole + recover\n");
        std::printf("  S8 rate+voice params\n");
    }
    std::printf("Events -> %s\\gesture-events.jsonl\n", outDir.c_str());
    std::printf("Press Ctrl+C when all scenarios are done.\n");
    std::fflush(stdout);

    while (serverRunning()) Sleep(500);

    std::string clean = edgeCleanupAll();
    int lines = 0;
    {
        std::ifstream f(outDir + "/gesture-events.jsonl");
        std::string l;
        while (std::getline(f, l)) if (!l.empty()) ++lines;
    }
    std::printf("INTEGRATION DONE: %d events collected\n", lines);
    std::printf("cleanup: %s\n", clean.c_str());
    std::fflush(stdout);
    clipboardStop();
    serverStop();
    WSACleanup();
    return 0;
}

// ============================================================================
// 产品模式
// ============================================================================

// bug#1：启动最终失败时保持控制台可见（错误信息不能一闪而过）。
// 控制台输入可用 → 等 Enter；被重定向/无控制台 → 留 15s 阅读时间。
static void waitConsoleBeforeExit() {
    std::fflush(stdout);
    HANDLE hin = GetStdHandle(STD_INPUT_HANDLE);
    DWORD mode = 0;
    if (hin && hin != INVALID_HANDLE_VALUE && GetConsoleMode(hin, &mode)) {
        char line[16] = "";
        DWORD r = 0;
        ReadConsoleA(hin, line, sizeof(line) - 1, &r, nullptr);
    } else {
        Sleep(15000);
    }
}

// bug#1：带核验的启动 + 最多 3 次重试。
// 旧实现凭 CreateProcess 成功即认为已启动；profile 被占用时新 root 会 handoff 给
// 既有实例并在 ~1s 内退出，主循环随即结束 → 控制台闪退。现两阶段核验：
//   阶段 1（0–3s）  ：根进程持续存活 —— handoff / 秒退在此暴露
//   阶段 2（3–10s） ：引导页 GET / 真正到达 —— "SERVER listening 但零 GET"变体在此暴露
// profile 忙检测与备选目录在 edgeLaunch 内完成；每次失败写 host.log（LAUNCH_FAIL+原因）。
static bool launchVerified(const std::string& url, std::string& why) {
    const int kAttempts = 3;
    for (int i = 1; i <= kAttempts; ++i) {
        const std::string tag = "attempt " + std::to_string(i) + "/" +
                                std::to_string(kAttempts);
        std::wstring err;
        const long fetch0 = serverPageFetchCount();
        if (!edgeLaunch(url, err)) {
            why = tag + ": edgeLaunch failed: " + u8(err);
            serverLog("LAUNCH_FAIL " + why);
            continue;
        }
        const unsigned long pid = edgeRootPid();
        serverLog("LAUNCH_TRY " + tag + " pid=" + std::to_string(pid) +
                  " profile=" + edgeProfileDir() +
                  " args=" + edgeLaunchArgsSanitized());

        // 阶段 1：根进程必须持续存活 3s（handoff/秒退 ~1s 内即可见）
        bool rootOk = false;
        for (int k = 0; k < 6; ++k) {
            Sleep(500);
            if (!edgeRootAlive()) break;
            rootOk = (k == 5);
        }
        if (!rootOk) {
            why = tag + ": root exited within 3s (profile handoff or crash)";
            serverLog("LAUNCH_FAIL " + why);
            edgeCleanupAll();
            continue;
        }

        // 阶段 2：等待引导页取达（页面真正加载 = 端到端可用）
        bool fetched = false;
        for (int k = 0; k < 14 && edgeRootAlive(); ++k) {
            Sleep(500);
            if (serverPageFetchCount() > fetch0) { fetched = true; break; }
        }
        if (fetched && edgeRootAlive()) {
            serverLog("LAUNCH_OK " + tag + " pid=" + std::to_string(pid) +
                      " profile=" + edgeProfileDir());
            return true;
        }
        why = tag + ": " + std::string(edgeRootAlive()
                ? "root alive but bootstrap page not fetched within 10s"
                : "root exited before page fetch");
        serverLog("LAUNCH_FAIL " + why);
        edgeCleanupAll();
    }
    return false;
}

static int runProduct(const std::string& outDir, AppConfig& cfg) {
    (void)outDir;   // 事件/日志路径经 g_app.outDir 传递
    clipboardStart();
    SetConsoleCtrlHandler(consoleCtrl, TRUE);

    std::string url = g_app.origin + "/#token=" + g_app.token;
    std::string why;
    if (!launchVerified(url, why)) {
        serverLog("LAUNCH_FATAL " + why);
        serverLog("diagnostics " + edgeDiagnosticsJson());
        std::printf("ClipRead could not start Microsoft Edge (messages above).\n"
                    "Log: %s\\host.log\n"
                    "Press Enter to close this window.\n",
                    g_app.outDir.c_str());
        waitConsoleBeforeExit();
        clipboardStop();
        configSave(cfg);
        serverStop();
        WSACleanup();
        return 2;
    }
    std::printf("ClipRead ready on %s (close the window or Ctrl+C to exit)\n",
                g_app.origin.c_str());
    std::fflush(stdout);

    const ULONGLONG t0 = GetTickCount64();
    while (serverRunning() && edgeRootAlive()) Sleep(500);
    const ULONGLONG livedSec = (GetTickCount64() - t0) / 1000;
    // 退出原因入日志（<10s 标记 early：便于回溯"启动后立刻退出"类问题）
    serverLog(std::string("EXIT reason=") +
              (serverRunning() ? "edge-window-closed" : "server-stopped") +
              " afterSec=" + std::to_string(livedSec) +
              (livedSec < 10 ? " early=true" : ""));

    std::string clean = edgeCleanupAll();
    serverLog("CLEANUP " + clean);

    clipboardStop();
    configSave(cfg);
    serverStop();
    WSACleanup();
    return 0;
}

// ============================================================================
// 单文件桌面模式的默认输出目录：%LOCALAPPDATA%\ClipRead\run（日志/事件，非内容数据）
static std::string defaultOutDir() {
    wchar_t local[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", local, MAX_PATH);
    std::wstring base = (n > 0 && n < MAX_PATH) ? std::wstring(local) : std::wstring(L".");
    CreateDirectoryW((base + L"\\ClipRead").c_str(), nullptr);
    std::wstring dir = base + L"\\ClipRead\\run";
    CreateDirectoryW(dir.c_str(), nullptr);
    return u8(dir);
}

int main(int argc, char** argv) {
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleTitleW(L"ClipRead - close this window or Ctrl+C to exit");

    std::string webRoot;
    std::string mode;
    if (argc == 1) {
        // 单文件桌面版：web 资源编译期内嵌（webRoot 为空 → 服务器只读内嵌资源）
        webRoot = "";
        g_outDir = defaultOutDir();
        std::printf("ClipRead (single-file) starting...\n");   // 立即刷缓冲：双击即见输出
        std::fflush(stdout);
    } else if (argc >= 3) {
        webRoot = argv[1];
        g_outDir = argv[2];
        if (argc > 3) mode = argv[3];
    } else {
        std::printf("usage: clipread_host                             (single-file mode)\n"
                    "       clipread_host <webRoot> <outDir>\n"
                    "                       [--selftest | --part2test | --gestures | --readertest | --cliptest]\n");
        return 1;
    }

    CreateDirectoryA(g_outDir.c_str(), nullptr);
    g_app.webRoot = webRoot;
    g_app.outDir = g_outDir;

    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        std::printf("WSAStartup failed\n");
        return 1;
    }

    // 配置（仅语音偏好与窗口位置，无内容数据）
    AppConfig cfg;
    if (!configLoad(cfg)) {
        std::printf("config: existing file invalid, using defaults\n");
    }

    // 启动本地服务（随机 loopback 端口；token 服务端生成）
    std::string err;
    if (!serverStart(webRoot, err)) {
        std::printf("server start failed: %s\n", err.c_str());
        WSACleanup();
        return 1;
    }

    if (mode == "--selftest") {
        bool ok = serverSelftest(g_outDir);
        serverStop();
        WSACleanup();
        return ok ? 0 : 4;
    }
    if (mode == "--part2test") {
        int rc = runPart2Test(g_outDir);
        serverStop();
        WSACleanup();
        return rc;
    }
    if (mode == "--gestures") {
        return runIntegration(g_outDir, TestKind::Gestures);    // 内部完成 WSACleanup
    }
    if (mode == "--readertest") {
        return runIntegration(g_outDir, TestKind::Reader);      // 内部完成 WSACleanup
    }
    if (mode == "--cliptest") {
        return runIntegration(g_outDir, TestKind::Clipboard);   // 内部完成 WSACleanup
    }

    return runProduct(g_outDir, cfg);   // 内部完成 WSACleanup
}
