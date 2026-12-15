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

std::wstring envW(const wchar_t* name) {
    wchar_t buf[MAX_PATH] = L"";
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

    // bug#1：profile 忙检测 + 备选目录。已有 Edge 持有同一 profile 时，新进程会把
    // 导航 handoff 给既有实例、新 root 在 ~1s 内退出 → 旧实现误判"启动成功"，主循环
    // 随即结束（首启闪退）。备选 profile 的语音能力已实测与主 profile 完全一致
    // （stage22r probe4：全新 profile 324 语音含 321 在线，朗读 onstart→onend 成功）。
    static const wchar_t* kProfileNames[] = { L"EdgeProfile", L"EdgeProfile2",
                                              L"EdgeProfile3" };
    std::wstring chosen;
    for (const wchar_t* name : kProfileNames) {
        std::wstring cand = clipDir + L"\\" + name;
        if (!profileDirBusy(cand)) { chosen = cand; break; }
        serverLog(std::string("PROFILE_BUSY ") + utf8FromW(cand));
    }
    if (chosen.empty()) {
        err = L"all ClipRead profile dirs are in use (EdgeProfile/EdgeProfile2/"
              L"EdgeProfile3); close the other ClipRead window and retry";
        return false;
    }
    g_profileDir = chosen;

    std::wstring wurl = widenAscii(url);
    std::wstring cmd = L"\"" + g_edgePath + L"\"";
    cmd += L" --app=\"" + wurl + L"\"";
    cmd += L" --user-data-dir=\"" + g_profileDir + L"\"";
    cmd += L" --no-first-run --no-default-browser-check --disable-background-mode";
    cmd += L" --window-size=" + std::to_wstring(cfg.winWidth) + L"," +
           std::to_wstring(cfg.winHeight);
    cmd += L" --window-position=" + std::to_wstring(cfg.winLeft) + L"," +
           std::to_wstring(cfg.winTop);

    // 自证断言：产品启动参数绝不含特权/调试项（Stage 1 P0-4；正式产品不继承 autoplay）
    if (cmd.find(L"--autoplay-policy") != std::wstring::npos ||
        cmd.find(L"--remote-debugging") != std::wstring::npos ||
        cmd.find(L"--disable-web-security") != std::wstring::npos) {
        err = L"internal error: forbidden launch flag detected (aborting launch)";
        return false;
    }

    // 记录用参数：剥离 URL fragment（会话令牌绝不进入日志/报告）
    // 只截断 --app="...#fragment" 中的 fragment 段（到闭合引号），保留其后参数
    std::string u8 = utf8FromW(cmd);
    size_t h = u8.find('#');
    if (h != std::string::npos) {
        size_t q = u8.find('"', h);
        u8 = u8.substr(0, h) + "#<fragment-stripped>" +
             (q == std::string::npos ? "" : u8.substr(q));
    }
    g_argsSan = u8;

    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(nullptr, buf.data(), nullptr, nullptr, FALSE,
                        0, nullptr, nullptr, &si, &pi)) {
        err = L"CreateProcessW failed gle=" + std::to_wstring(GetLastError());
        return false;
    }
    CloseHandle(pi.hThread);

    FILETIME c{}, e{}, k{}, u{};
    if (!GetProcessTimes(pi.hProcess, &c, &e, &k, &u)) {
        err = L"GetProcessTimes failed gle=" + std::to_wstring(GetLastError());
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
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

    // Job 补充（失败仅降级为身份清理，不影响主路径）
    if (g_jobEnabled) {
        g_job = CreateJobObjectW(nullptr, nullptr);
        if (g_job) {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION ji{};
            ji.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            bool setOk = SetInformationJobObject(g_job, JobObjectExtendedLimitInformation,
                                                  &ji, sizeof(ji)) != 0;
            bool asgOk = setOk && AssignProcessToJobObject(g_job, pi.hProcess) != 0;
            if (!asgOk) {
                CloseHandle(g_job);
                g_job = nullptr;   // 附加失败 → 仅身份清理（仍是主手段）
            }
        }
    }
    return true;
}

std::string edgeLaunchArgsSanitized() { return g_argsSan; }
std::string edgeProfileDir()          { return utf8FromW(g_profileDir); }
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
