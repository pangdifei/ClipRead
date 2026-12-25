#include "cleanup.hpp"

#include "minjson.hpp"
#include "edge.hpp"
#include "server.hpp"

#include <windows.h>

#include <string>
#include <vector>

namespace {

// 执行门禁：外部竞争保护（TC-UNI-12）未通过前恒为 false（§6.3.1 / §10.2-7）
const bool kExecutionEnabled = false;

std::string u8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, s.data(), n, nullptr, nullptr);
    s.pop_back();
    return s;
}

std::wstring clipRoot() {
    wchar_t buf[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
    std::wstring base = (n > 0 && n < MAX_PATH) ? std::wstring(buf) : L"";
    if (base.empty()) {
        n = GetEnvironmentVariableW(L"APPDATA", buf, MAX_PATH);
        base = (n > 0 && n < MAX_PATH) ? std::wstring(buf) : L"";
    }
    if (base.empty()) return L"";
    return base + L"\\ClipRead\\";
}

bool isReparse(const std::wstring& path) {
    DWORD a = GetFileAttributesW(path.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}

bool dirExists(const std::wstring& path) {
    DWORD a = GetFileAttributesW(path.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

// 递归统计字节数；遇重解析点即跳过（不作为清理逃逸面，也不跟随统计）
unsigned long long dirBytes(const std::wstring& dir, int depth = 0) {
    if (depth > 32) return 0;
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW((dir + L"\\*").c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return 0;
    unsigned long long total = 0;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        std::wstring child = dir + L"\\" + fd.cFileName;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) continue;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            total += dirBytes(child, depth + 1);
        } else {
            total += (static_cast<unsigned long long>(fd.nFileSizeHigh) << 32) |
                     fd.nFileSizeLow;
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return total;
}

} // namespace

void cleanupLogLegacyProfiles() {
    std::wstring root = clipRoot();
    if (root.empty()) return;
    const wchar_t* legacy[] = { L"EdgeProfile2", L"EdgeProfile3" };
    for (const wchar_t* name : legacy) {
        std::wstring p = root + name;
        if (dirExists(p))
            serverLog("LEGACY_PROFILE_FOUND path=" + u8(p) +
                      " action=none (never auto-delete; separate cleanup only)");
    }
}

std::string cleanupInspectJson() {
    mj::Value out = mj::Value::makeObject();
    std::wstring root = clipRoot();
    if (root.empty()) {
        out.set("ok", mj::Value::makeBool(false));
        out.set("reason", mj::Value::makeString("localappdata-unresolved"));
        return mj::dump(out);
    }

    std::vector<std::wstring> targets;
    targets.push_back(root + L"EdgeProfile");
    targets.push_back(root + L"EdgeProfile2");
    targets.push_back(root + L"EdgeProfile3");

    mj::Value arr = mj::Value::makeArray();
    for (size_t i = 0; i < targets.size(); ++i) {
        const std::wstring& p = targets[i];
        mj::Value o = mj::Value::makeObject();
        bool exists = dirExists(p);
        o.set("path", mj::Value::makeString(u8(p)));
        o.set("exists", mj::Value::makeBool(exists));
        o.set("legacy", mj::Value::makeBool(i > 0));
        o.set("reparse", mj::Value::makeBool(isReparse(p)));
        o.set("bytes", mj::Value::makeNumber(
                  exists ? static_cast<double>(dirBytes(p)) : 0.0));
        arr.push(o);
    }

    out.set("ok", mj::Value::makeBool(true));
    out.set("paths", arr);
    out.set("inUse", mj::Value::makeBool(edgeProfileInUse()));
    out.set("executionEnabled", mj::Value::makeBool(kExecutionEnabled));
    out.set("gate", mj::Value::makeString(
              kExecutionEnabled ? "enabled" : "external-competition-unverified"));
    return mj::dump(out);
}

std::string cleanupExecuteJson() {
    mj::Value out = mj::Value::makeObject();
    out.set("ok", mj::Value::makeBool(false));
    out.set("reason", mj::Value::makeString("gate-blocked"));
    out.set("detail", mj::Value::makeString(
              "cleanup execution disabled until TC-UNI-12 external-competition "
              "protection is verified"));
    out.set("deleted", mj::Value::makeNumber(0));
    serverLog("CLEANUP_EXECUTE blocked=external-competition-unverified deleted=0");
    return mj::dump(out);
}
