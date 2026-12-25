#include "edge.hpp"
#include "minjson.hpp"
#include "rpc.hpp"
#include "server.hpp"
#include "config.hpp"

#include <windows.h>
#include <tlhelp32.h>

#include <string>
#include <vector>
#include <set>
#include <utility>
#include <cstdio>
#include <cwctype>

#pragma comment(lib, "version.lib")

// ============================================================================
// 内部状态
// ============================================================================
namespace {

struct ProcRec {
    HANDLE   h = nullptr;
    DWORD    pid = 0;
    FILETIME create{};
    std::wstring exe;
    bool     isRoot = false;
};

std::vector<ProcRec>    g_recs;        // 已钉住的进程（句柄 + pid + createTime）
std::set<DWORD>         g_pins;        // 身份锚：root + 全部已记录 pid（父链判定用）
std::set<DWORD>         g_blacklist;   // 已判定不杀的 pid（避免重复尝试）
std::wstring            g_edgePath;
std::wstring            g_profileDir;
std::string             g_argsSan;
HANDLE                  g_root = nullptr;
DWORD                   g_rootPid = 0;
FILETIME                g_rootCreate{};
HANDLE                  g_job = nullptr;
bool                    g_jobEnabled = true;   // 补充手段；--part2test 实测后定案

// ---------- 小工具 ----------

std::string utf8FromW(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, s.data(), n, nullptr, nullptr);
    s.pop_back();   // 去结尾 NUL
    return s;
}

std::wstring widenAscii(const std::string& s) {
    return std::wstring(s.begin(), s.end());   // URL/路径参数仅 ASCII
}

bool fileExistsW(const std::wstring& p) {
    DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

// bug#1：profile 忙检测。Chromium 运行期间独占持有 <profile>\lockfile，
// 以无共享方式打开返回 ERROR_SHARING_VIOLATION = 有 Edge 正在使用该 profile。
// 文件不存在或可正常打开 = 空闲（Chromium 退出后残留文件不被持有）。
// 与实验 stage22r 的实测结论一致（lockfile 独占打开在 Edge 运行时失败）。
bool profileDirBusy(const std::wstring& dir) {
    HANDLE h = CreateFileW((dir + L"\\lockfile").c_str(), GENERIC_READ, 0,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE)
        return GetLastError() == ERROR_SHARING_VIOLATION;
    CloseHandle(h);
    return false;
}

std::wstring lowerW(std::wstring s) {
    for (auto& c : s) c = static_cast<wchar_t>(towlower(c));
    return s;
}

// 引号感知的词法拆分（F8 校验用；参数值内可含空格，如窗口尺寸无空格、路径有空格）
std::vector<std::wstring> splitCmd(const std::wstring& cmd) {
    std::vector<std::wstring> out;
    std::wstring cur;
    bool inQuote = false;
    for (wchar_t c : cmd) {
        if (c == L'"') { inQuote = !inQuote; continue; }
        if (!inQuote && iswspace(c)) {
            if (!cur.empty()) { out.push_back(cur); cur.clear(); }
            continue;
        }
        cur.push_back(c);
    }
    if (!cur.empty()) out.push_back(cur);
    return out;
}

struct CmdValidation {
    bool ok = false;
    std::wstring violation;
};

// F8：进程创建前的最终命令行契约校验（A 类必需 / B-C 白名单 / E 类黑名单）
CmdValidation validateLaunchCmd(const std::wstring& cmd, const std::wstring& udd) {
    CmdValidation v;
    std::vector<std::wstring> toks = splitCmd(cmd);
    if (toks.empty()) { v.violation = L"empty command line"; return v; }
    // toks[0] = Edge 可执行文件（不参与参数校验）

    bool haveUdd = false, haveProfile = false, haveDisableExt = false;
    for (size_t i = 1; i < toks.size(); ++i) {
        const std::wstring& t = toks[i];
        std::wstring lt = lowerW(t);
        if (lt.rfind(L"--user-data-dir=", 0) == 0) {
            std::wstring val = t.substr(wcslen(L"--user-data-dir="));
            // 规范化比较：去尾部分隔符后要求与专用 UDD 完全相等
            while (!val.empty() && (val.back() == L'\\' || val.back() == L'/')) val.pop_back();
            std::wstring want = udd;
            while (!want.empty() && (want.back() == L'\\' || want.back() == L'/')) want.pop_back();
            if (_wcsicmp(val.c_str(), want.c_str()) != 0) {
                v.violation = L"--user-data-dir is not the dedicated UDD";
                return v;
            }
            haveUdd = true;
            continue;
        }
        if (lt == L"--profile-directory=default") { haveProfile = true; continue; }
        if (lt == L"--disable-extensions") { haveDisableExt = true; continue; }
        if (lt.rfind(L"--app=", 0) == 0) continue;                 // B 类
        if (lt == L"--no-first-run") continue;                     // B 类
        if (lt == L"--no-default-browser-check") continue;          // B 类
        if (lt.rfind(L"--window-size=", 0) == 0) continue;          // C 类白名单
        if (lt.rfind(L"--window-position=", 0) == 0) continue;      // C 类白名单

        // E 类黑名单（前缀/子串）
        if (lt.rfind(L"--remote-debugging", 0) == 0 ||
            lt == L"--disable-web-security" ||
            lt == L"--autoplay-policy" ||
            lt.rfind(L"--autoplay-policy=", 0) == 0) {
            v.violation = L"forbidden launch flag: " + t;
            return v;
        }
        if (lt.rfind(L"--disable-features=", 0) == 0) {
            std::wstring val = lt.substr(wcslen(L"--disable-features="));
            if (val.find(L"speech") != std::wstring::npos ||
                val.find(L"audio") != std::wstring::npos ||
                val.find(L"websocket") != std::wstring::npos ||
                val.find(L"web-speech") != std::wstring::npos) {
                v.violation = L"forbidden feature disable: " + t;
                return v;
            }
            v.violation = L"unexpected --disable-features not in whitelist";
            return v;
        }
        v.violation = L"flag not in A/B/C whitelist: " + t;
        return v;
    }
    if (!haveUdd) { v.violation = L"missing --user-data-dir"; return v; }
    if (!haveProfile) { v.violation = L"missing --profile-directory=Default"; return v; }
    if (!haveDisableExt) { v.violation = L"missing --disable-extensions"; return v; }
    v.ok = true;
    return v;
}

// 记录用参数：剥离 URL fragment（会话令牌绝不进入日志/报告）
std::string sanitizeArgs(const std::wstring& cmd) {
    std::string u8 = utf8FromW(cmd);
    size_t h = u8.find('#');
    if (h == std::string::npos) return u8;
    size_t q = u8.find('"', h);
    return u8.substr(0, h) + "#<fragment-stripped>" +
           (q == std::string::npos ? "" : u8.substr(q));
}

std::wstring envW(const wchar_t* name) {    wchar_t buf[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(name, buf, MAX_PATH);
    return (n > 0 && n < MAX_PATH) ? std::wstring(buf) : L"";
}

std::string ftIso(const FILETIME& ft) {
    FILETIME local{};
    if (!FileTimeToLocalFileTime(&ft, &local)) return "";
    SYSTEMTIME st{};
    if (!FileTimeToSystemTime(&local, &st)) return "";
    char b[40];
    std::snprintf(b, sizeof(b), "%04u-%02u-%02uT%02u:%02u:%02u",
                  st.wYear, st.wMonth, st.wDay,
                  st.wHour, st.wMinute, st.wSecond);
    return b;
}

// 快照中查 pid 的父进程号；找不到返回 0
DWORD parentOf(DWORD pid) {
    DWORD parent = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == pid) { parent = pe.th32ParentProcessID; break; }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return parent;
}

bool rootAlive() {
    return g_root != nullptr && WaitForSingleObject(g_root, 0) == WAIT_TIMEOUT;
}

// 经句柄取 exe 全路径
std::wstring exeOf(HANDLE h) {
    wchar_t buf[MAX_PATH] = L"";
    DWORD sz = MAX_PATH;
    if (!QueryFullProcessImageNameW(h, 0, buf, &sz)) return L"";
    return buf;
}

// 快照式后代收集（每轮重新验证身份）
// 身份三条件（Stage 1 P1-1 全链路核验）：
//   1) OpenProcess 成功并钉住句柄（pid 自此不可被复用替换）
//   2) 钉住后重新快照核验父进程 ∈ g_pins（父链锚定到我们记录的进程）
//   3) 经句柄读取 exe == 我们的 Edge 路径
// 任一不满足 → 记入 skipped（宁可不杀）
void collectDescendants(std::vector<std::string>& skipped) {
    for (int pass = 0; pass < 8; ++pass) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return;
        bool changed = false;
        std::vector<DWORD> cands;
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(snap, &pe)) {
            do {
                if (pe.th32ProcessID == 0) continue;
                if (!g_pins.count(pe.th32ParentProcessID)) continue;
                if (g_pins.count(pe.th32ProcessID)) continue;
                if (g_blacklist.count(pe.th32ProcessID)) continue;
                cands.push_back(pe.th32ProcessID);
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);

        for (DWORD pid : cands) {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                                   FALSE, pid);
            if (!h) {
                skipped.push_back("pid " + std::to_string(pid) + ": OpenProcess failed (died or access)");
                g_blacklist.insert(pid);
                continue;
            }
            // 钉住后重新核验父链（防 snapshot→OpenProcess 间隙的 PID 复用）
            DWORD par = parentOf(pid);
            if (!g_pins.count(par)) {
                skipped.push_back("pid " + std::to_string(pid) +
                                  ": parent re-verify failed (parent=" + std::to_string(par) + ")");
                CloseHandle(h);
                g_blacklist.insert(pid);
                continue;
            }
            std::wstring exe = exeOf(h);
            if (exe.empty() || _wcsicmp(exe.c_str(), g_edgePath.c_str()) != 0) {
                skipped.push_back("pid " + std::to_string(pid) + ": exe mismatch");
                CloseHandle(h);
                g_blacklist.insert(pid);
                continue;
            }
            FILETIME c{}, e{}, k{}, u{};
            GetProcessTimes(h, &c, &e, &k, &u);
            g_recs.push_back(ProcRec{h, pid, c, exe, false});
            g_pins.insert(pid);
            changed = true;
        }
        if (!changed) break;
    }
}

// 单目标核验 + 杀；全部核验不过 → skipped（宁可不杀）
void killVerified(ProcRec& r, std::vector<std::string>& killed,
                  std::vector<std::string>& skipped) {
    const std::string tag = "pid " + std::to_string(r.pid) + (r.isRoot ? " (root)" : "");

    if (WaitForSingleObject(r.h, 0) != WAIT_TIMEOUT) {
        killed.push_back(tag + ": already exited");
        return;
    }
    // 核验 1：PID+CreateTime 双重核验（经钉住的句柄）
    FILETIME c{}, e{}, k{}, u{};
    if (!GetProcessTimes(r.h, &c, &e, &k, &u)) {
        skipped.push_back(tag + ": GetProcessTimes failed");
        return;
    }
    if (CompareFileTime(&c, &r.create) != 0) {
        skipped.push_back(tag + ": createTime mismatch (identity unconfirmed)");
        return;
    }
    // 核验 2：exe 路径经句柄复核
    std::wstring exe = exeOf(r.h);
    if (exe.empty() || _wcsicmp(exe.c_str(), g_edgePath.c_str()) != 0) {
        skipped.push_back(tag + ": exe mismatch at kill time");
        return;
    }
    // 核验 3（非根）：父链仍锚定
    if (!r.isRoot) {
        DWORD par = parentOf(r.pid);
        if (!g_pins.count(par)) {
            skipped.push_back(tag + ": parent chain broken at kill time");
            return;
        }
    }
    if (!TerminateProcess(r.h, 0)) {
        DWORD gle = GetLastError();
        // 进程恰在退出中/已退出 → 不算身份存疑，记为已退出
        if (gle == ERROR_ACCESS_DENIED && WaitForSingleObject(r.h, 0) != WAIT_TIMEOUT) {
            killed.push_back(tag + ": already exiting/exited");
            return;
        }
        skipped.push_back(tag + ": TerminateProcess gle=" + std::to_string(gle));
        return;
    }
    killed.push_back(tag);
}

} // namespace

// ============================================================================
// 路径探测 / 版本
// ============================================================================
std::wstring edgeFindPath(std::wstring& err) {
    std::vector<std::wstring> cand;
    std::wstring pf86 = envW(L"ProgramFiles(x86)");
    std::wstring pf   = envW(L"ProgramFiles");
    if (!pf86.empty()) cand.push_back(pf86 + L"\\Microsoft\\Edge\\Application\\msedge.exe");
    if (!pf.empty())   cand.push_back(pf   + L"\\Microsoft\\Edge\\Application\\msedge.exe");

    // App Paths 注册表（HKLM/HKCU × 64/32 位视图）
    static const wchar_t* kAppPaths =
        L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe";
    const HKEY roots[] = { HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER };
    const REGSAM views[] = { KEY_WOW64_64KEY, KEY_WOW64_32KEY };
    for (HKEY r : roots) {
        for (REGSAM v : views) {
            HKEY k = nullptr;
            if (RegOpenKeyExW(r, kAppPaths, 0, KEY_QUERY_VALUE | v, &k) == ERROR_SUCCESS) {
                wchar_t buf[MAX_PATH] = L"";
                DWORD sz = sizeof(buf), t = 0;
                if (RegQueryValueExW(k, nullptr, nullptr, &t,
                                     reinterpret_cast<LPBYTE>(buf), &sz) == ERROR_SUCCESS &&
                    t == REG_SZ && buf[0] != L'\0') {
                    cand.push_back(buf);
                }
                RegCloseKey(k);
            }
        }
    }
    // 硬编码兜底（与 stage01 相同的默认安装位置）
    cand.push_back(L"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
    cand.push_back(L"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe");

    for (const auto& c : cand) {
        if (fileExistsW(c)) { err.clear(); return c; }
    }
    err = L"Microsoft Edge not found. Probed: %ProgramFiles(x86)%, %ProgramFiles%, "
          L"HKLM/HKCU App Paths (64/32-bit views), and default install locations. "
          L"Install Microsoft Edge; ClipRead will not use an unverified path.";
    return L"";
}

std::string edgeVersion() {
    std::wstring path = g_edgePath;
    if (path.empty()) {
        std::wstring err;
        path = edgeFindPath(err);   // 未 launch 前也可取版本（测试环境记录）
        if (path.empty()) return "";
    }
    DWORD sz = GetFileVersionInfoSizeW(path.c_str(), nullptr);
    if (!sz) return "";
    std::vector<char> buf(sz);
    if (!GetFileVersionInfoW(path.c_str(), 0, sz, buf.data())) return "";
    VS_FIXEDFILEINFO* ffi = nullptr;
    UINT len = 0;
    if (!VerQueryValueW(buf.data(), L"\\", reinterpret_cast<LPVOID*>(&ffi), &len) || !ffi)
        return "";
    char b[40];
    std::snprintf(b, sizeof(b), "%u.%u.%u.%u",
                  HIWORD(ffi->dwFileVersionMS), LOWORD(ffi->dwFileVersionMS),
                  HIWORD(ffi->dwFileVersionLS), LOWORD(ffi->dwFileVersionLS));
    return b;
}

// ============================================================================
// Job Object 开关（补充清理手段）
// ============================================================================
void edgeSetJobEnabled(bool enable) { g_jobEnabled = enable; }
bool edgeJobEnabled()               { return g_jobEnabled; }

// ============================================================================
// 启动
// ============================================================================
bool edgeLaunch(const std::string& url, std::wstring& err) {
    if (g_edgePath.empty()) {
        g_edgePath = edgeFindPath(err);
        if (g_edgePath.empty()) return false;
    }

    AppConfig cfg;
    configLoad(cfg);

    std::wstring local = envW(L"LOCALAPPDATA");
    if (local.empty()) local = envW(L"APPDATA");
    if (local.empty()) { err = L"LOCALAPPDATA/APPDATA not set"; return false; }
    std::wstring clipDir = local + L"\\ClipRead";
    CreateDirectoryW(clipDir.c_str(), nullptr);

    // 专用 UDD 唯一且固定（UDD-1/UDD-3）：不再回退 EdgeProfile2/3。
    // 占用即 fail-closed（FR-016.2 / UDD-4）；异常终止由 main 的 SI-6 恢复流程处理，
    // 绝不通过换目录来「绕开」占用。
    std::wstring chosen = clipDir + L"\\EdgeProfile";
    CreateDirectoryW(chosen.c_str(), nullptr);
    if (profileDirBusy(chosen)) {
        serverLog("PROFILE_BUSY " + utf8FromW(chosen));
        err = L"dedicated profile is in use: " + chosen +
              L" -- close the other ClipRead window (or residual Edge) and retry";
        return false;
    }
    g_profileDir = chosen;

    std::wstring wurl = widenAscii(url);
    std::wstring cmd = L"\"" + g_edgePath + L"\"";
    cmd += L" --app=\"" + wurl + L"\"";
    cmd += L" --user-data-dir=\"" + g_profileDir + L"\"";
    cmd += L" --profile-directory=Default";                       // A 类必需
    cmd += L" --disable-extensions";                              // A 类必需
    cmd += L" --no-first-run --no-default-browser-check";
    cmd += L" --window-size=" + std::to_wstring(cfg.winWidth) + L"," +
           std::to_wstring(cfg.winHeight);
    cmd += L" --window-position=" + std::to_wstring(cfg.winLeft) + L"," +
           std::to_wstring(cfg.winTop);

    g_argsSan = sanitizeArgs(cmd);

    // F8：最终命令行契约校验（进程创建前，整行一次性判定）
    {
        CmdValidation cv = validateLaunchCmd(cmd, g_profileDir);
        if (!cv.ok) {
            serverLog("PARAM_CONTRACT violation=" + utf8FromW(cv.violation) +
                      " args=" + g_argsSan);
            err = L"launch parameter contract violated: " + cv.violation;
            return false;
        }
    }

    // Job 先建（严格 fail-closed：绑定失败不允许降级运行）
    if (g_jobEnabled) {
        g_job = CreateJobObjectW(nullptr, nullptr);
        if (!g_job) {
            DWORD gle = GetLastError();
            serverLog("LAUNCH_FATAL reason=job-create-failed gle=" + std::to_string(gle));
            err = L"CreateJobObjectW failed gle=" + std::to_wstring(gle);
            return false;
        }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION ji{};
        ji.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(g_job, JobObjectExtendedLimitInformation,
                                     &ji, sizeof(ji))) {
            DWORD gle = GetLastError();
            CloseHandle(g_job);
            g_job = nullptr;
            serverLog("LAUNCH_FATAL reason=job-set-info-failed gle=" + std::to_string(gle));
            err = L"SetInformationJobObject failed gle=" + std::to_wstring(gle);
            return false;
        }
    }

    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    // CREATE_SUSPENDED：先挂 Job，再恢复运行（无竞态窗口）
    if (!CreateProcessW(nullptr, buf.data(), nullptr, nullptr, FALSE,
                        CREATE_SUSPENDED, nullptr, nullptr, &si, &pi)) {
        DWORD gle = GetLastError();
        serverLog("LAUNCH_FATAL reason=create-process-failed gle=" + std::to_string(gle));
        if (g_job) { CloseHandle(g_job); g_job = nullptr; }
        err = L"CreateProcessW failed gle=" + std::to_wstring(gle);
        return false;
    }

    if (g_jobEnabled && g_job) {
        if (!AssignProcessToJobObject(g_job, pi.hProcess)) {
            DWORD gle = GetLastError();
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(g_job);
            g_job = nullptr;
            serverLog("LAUNCH_FATAL reason=job-bind-failed gle=" + std::to_string(gle));
            err = L"AssignProcessToJobObject failed gle=" + std::to_wstring(gle);
            return false;
        }
    }

    if (ResumeThread(pi.hThread) == static_cast<DWORD>(-1)) {
        DWORD gle = GetLastError();
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        if (g_job) { CloseHandle(g_job); g_job = nullptr; }
        serverLog("LAUNCH_FATAL reason=resume-thread-failed gle=" + std::to_string(gle));
        err = L"ResumeThread failed gle=" + std::to_wstring(gle);
        return false;
    }
    CloseHandle(pi.hThread);

    FILETIME c{}, e{}, k{}, u{};
    if (!GetProcessTimes(pi.hProcess, &c, &e, &k, &u)) {
        err = L"GetProcessTimes failed gle=" + std::to_wstring(GetLastError());
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        if (g_job) { CloseHandle(g_job); g_job = nullptr; }
        return false;
    }

    // 身份记录（句柄优先：常开句柄，不只记 PID）
    g_root = pi.hProcess;
    g_rootPid = pi.dwProcessId;
    g_rootCreate = c;
    g_recs.push_back(ProcRec{pi.hProcess, pi.dwProcessId, c, g_edgePath, true});
    g_pins.insert(pi.dwProcessId);
    g_blacklist.clear();
    g_app.edgePid = pi.dwProcessId;
    return true;
}

std::string edgeLaunchArgsSanitized() { return g_argsSan; }
std::string edgeProfileDir()          { return utf8FromW(g_profileDir); }

std::wstring edgeProfilePathW() {
    std::wstring local = envW(L"LOCALAPPDATA");
    if (local.empty()) local = envW(L"APPDATA");
    if (local.empty()) return L"";
    return local + L"\\ClipRead\\EdgeProfile";
}

std::string edgeProfilePath() { return utf8FromW(edgeProfilePathW()); }

bool edgeProfileInUse() {
    std::wstring p = edgeProfilePathW();
    return !p.empty() && profileDirBusy(p);
}
bool        edgeRootAlive()           { return rootAlive(); }
unsigned long edgeRootPid()           { return g_rootPid; }
std::string edgeRootCreateTimeIso()   { return ftIso(g_rootCreate); }

// ============================================================================
// 子进程枚举（身份记录）
// ============================================================================
std::string edgeChildrenJson() {
    std::vector<std::string> skipped;
    collectDescendants(skipped);
    mj::Value arr = mj::Value::makeArray();
    for (const auto& r : g_recs) {
        if (r.isRoot) continue;
        mj::Value o = mj::Value::makeObject();
        o.set("pid", mj::Value::makeNumber(static_cast<double>(r.pid)));
        o.set("createTime", mj::Value::makeString(ftIso(r.create)));
        o.set("exe", mj::Value::makeString(utf8FromW(r.exe)));
        arr.push(o);
    }
    mj::Value root = mj::Value::makeObject();
    root.set("pid", mj::Value::makeNumber(static_cast<double>(g_rootPid)));
    root.set("createTime", mj::Value::makeString(ftIso(g_rootCreate)));
    root.set("handleAlive", mj::Value::makeBool(rootAlive()));
    mj::Value out = mj::Value::makeObject();
    out.set("root", root);
    out.set("children", arr);
    out.set("skipped", [&] {
        mj::Value s = mj::Value::makeArray();
        for (const auto& t : skipped) s.push(mj::Value::makeString(t));
        return s;
    }());
    return mj::dump(out);
}

// ============================================================================
// 身份核验后的清理
// ============================================================================
std::string edgeCleanupAll() {
    std::vector<std::string> killed, skipped;

    // 阶段 1：后代多轮收集+杀（根存活期间新派生的也能覆盖）
    for (int pass = 0; pass < 4; ++pass) {
        size_t before = g_recs.size();
        collectDescendants(skipped);
        for (size_t i = before; i < g_recs.size(); ++i)
            killVerified(g_recs[i], killed, skipped);
        if (!rootAlive()) break;
        if (g_recs.size() == before) break;
        Sleep(200);
    }

    // 阶段 2：根进程（句柄 + CreateTime 核验）
    for (auto& r : g_recs) {
        if (r.isRoot) { killVerified(r, killed, skipped); break; }
    }
    bool rootDead = rootAlive()
        ? (WaitForSingleObject(g_root, 5000) == WAIT_OBJECT_0)
        : true;

    // 阶段 3：根死后清扫漏网者（根句柄仍钉住 → rootPid 不可复用，父链判定有效）
    if (!rootAlive()) {
        size_t before = g_recs.size();
        collectDescendants(skipped);
        for (size_t i = before; i < g_recs.size(); ++i)
            killVerified(g_recs[i], killed, skipped);
        if (g_recs.size() > before) Sleep(500);
    }

    // 残留检查（句柄关闭前）
    int residual = 0;
    {
        std::vector<std::string> dummy;
        size_t before = g_recs.size();
        collectDescendants(dummy);
        residual = static_cast<int>(g_recs.size() - before);
        for (size_t i = before; i < g_recs.size(); ++i) {
            // 残留者不补杀（已在阶段 3 循环外），仅计数——下轮清理或 PS 复核
            skipped.push_back("residual pid " + std::to_string(g_recs[i].pid));
        }
    }

    // 阶段 4：Job 补充兜底（关句柄 = 终止 job 内残留）
    if (g_job) {
        CloseHandle(g_job);
        g_job = nullptr;
        Sleep(300);
    }

    // 关闭全部句柄，重置状态
    for (auto& r : g_recs) if (r.h) CloseHandle(r.h);
    g_recs.clear();
    g_pins.clear();
    g_blacklist.clear();
    g_root = nullptr;
    g_rootPid = 0;

    mj::Value out = mj::Value::makeObject();
    mj::Value ka = mj::Value::makeArray();
    for (const auto& t : killed) ka.push(mj::Value::makeString(t));
    mj::Value sk = mj::Value::makeArray();
    for (const auto& t : skipped) sk.push(mj::Value::makeString(t));
    out.set("killed", ka);
    out.set("skipped", sk);
    out.set("rootDead", mj::Value::makeBool(rootDead));
    out.set("residual", mj::Value::makeNumber(residual));
    return mj::dump(out);
}

// ============================================================================
// Job Object 实验（测试专用）
// ============================================================================
namespace {
bool readJobMembers(std::vector<std::pair<DWORD, FILETIME>>& out) {
    out.clear();
    if (!g_job) return false;
    const DWORD maxPids = 512;
    DWORD sz = sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
               sizeof(ULONG_PTR) * (maxPids - 1);
    std::vector<char> buf(sz);
    DWORD ret = 0;
    if (!QueryInformationJobObject(g_job, JobObjectBasicProcessIdList,
                                   buf.data(), sz, &ret))
        return false;
    auto* pl = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(buf.data());
    for (DWORD i = 0; i < pl->NumberOfAssignedProcesses; ++i) {
        DWORD pid = static_cast<DWORD>(pl->ProcessIdList[i]);
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!h) continue;
        FILETIME c{}, e{}, k{}, u{};
        if (GetProcessTimes(h, &c, &e, &k, &u)) out.push_back({pid, c});
        CloseHandle(h);
    }
    return true;
}
} // namespace

std::string edgeJobMembersJson(int& count) {
    std::vector<std::pair<DWORD, FILETIME>> mem;
    bool ok = readJobMembers(mem);
    count = static_cast<int>(mem.size());
    mj::Value arr = mj::Value::makeArray();
    for (const auto& m : mem) {
        mj::Value o = mj::Value::makeObject();
        o.set("pid", mj::Value::makeNumber(static_cast<double>(m.first)));
        o.set("createTime", mj::Value::makeString(ftIso(m.second)));
        arr.push(o);
    }
    mj::Value out = mj::Value::makeObject();
    out.set("queryOk", mj::Value::makeBool(ok));
    out.set("jobActive", mj::Value::makeBool(g_job != nullptr));
    out.set("members", arr);
    return mj::dump(out);
}

int edgeJobCloseKill(std::string& detail) {
    if (!g_job) { detail = "job not active"; return -1; }
    std::vector<std::pair<DWORD, FILETIME>> mem;
    if (!readJobMembers(mem)) {
        detail = "QueryInformationJobObject failed gle=" + std::to_string(GetLastError());
        CloseHandle(g_job);
        g_job = nullptr;
        return -1;
    }
    // 关闭 job 句柄 → JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 终止成员
    CloseHandle(g_job);
    g_job = nullptr;

    // 判活必须看退出码：我们持有句柄时，已终止进程的 pid 仍可 OpenProcess 且
    // CreateTime 匹配（对象未销毁）——仅凭这两项会把死进程误判为存活。
    auto running = [](DWORD pid, const FILETIME& create) -> bool {
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!h) return false;
        FILETIME c{}, e{}, k{}, u{};
        bool same = GetProcessTimes(h, &c, &e, &k, &u) &&
                    CompareFileTime(&c, &create) == 0;
        bool act = false;
        if (same) {
            DWORD code = 0;
            if (GetExitCodeProcess(h, &code)) act = (code == STILL_ACTIVE);
        }
        CloseHandle(h);
        return same && act;
    };

    // 轮询最多 10s（进程退出可能有 shutdown 滞后）
    int alive = -1;
    mj::Value arr = mj::Value::makeArray();
    for (int round = 0; round < 20; ++round) {
        alive = 0;
        for (const auto& m : mem) if (running(m.first, m.second)) ++alive;
        if (alive == 0) break;
        Sleep(500);
    }
    for (const auto& m : mem) {
        mj::Value o = mj::Value::makeObject();
        o.set("pid", mj::Value::makeNumber(static_cast<double>(m.first)));
        o.set("createTime", mj::Value::makeString(ftIso(m.second)));
        o.set("stillAlive", mj::Value::makeBool(running(m.first, m.second)));
        arr.push(o);
    }
    mj::Value out = mj::Value::makeObject();
    out.set("members", arr);
    out.set("stillAliveCount", mj::Value::makeNumber(alive));
    out.set("waitedMs", mj::Value::makeNumber(alive == 0 ? -1 : 10000));
    detail = mj::dump(out);
    return alive;
}

// ============================================================================
// 诊断
// ============================================================================
std::string edgeDiagnosticsJson() {
    mj::Value out = mj::Value::makeObject();
    out.set("edgePath", mj::Value::makeString(utf8FromW(g_edgePath)));
    out.set("edgeVersion", mj::Value::makeString(edgeVersion()));
    out.set("profileDir", mj::Value::makeString(utf8FromW(g_profileDir)));
    out.set("rootPid", mj::Value::makeNumber(static_cast<double>(g_rootPid)));
    out.set("rootCreateTime", mj::Value::makeString(ftIso(g_rootCreate)));
    out.set("rootHandleAlive", mj::Value::makeBool(rootAlive()));
    out.set("jobEnabled", mj::Value::makeBool(g_jobEnabled));
    out.set("jobActive", mj::Value::makeBool(g_job != nullptr));
    out.set("launchArgs", mj::Value::makeString(g_argsSan));
    return mj::dump(out);
}
