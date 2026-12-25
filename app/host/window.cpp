#include "window.hpp"

#include <windows.h>

#include <set>

namespace {

const wchar_t* kChromiumWindowClass = L"Chrome_WidgetWin_1";

bool isCandidate(HWND hwnd) {
    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;
    if (GetWindowTextLengthW(hwnd) <= 0) return false;
    if (GetWindow(hwnd, GW_OWNER) != nullptr) return false;   // 跳过 tooltip/子窗口
    wchar_t cls[128] = L"";
    if (GetClassNameW(hwnd, cls, 128) <= 0) return false;
    return wcscmp(cls, kChromiumWindowClass) == 0;
}

struct EnumCtx {
    DWORD pid = 0;
    std::vector<HWND> out;
};

BOOL CALLBACK enumProc(HWND hwnd, LPARAM lp) {
    auto* ctx = reinterpret_cast<EnumCtx*>(lp);
    DWORD wpid = 0;
    GetWindowThreadProcessId(hwnd, &wpid);
    if (wpid != ctx->pid) return TRUE;
    if (!isCandidate(hwnd)) return TRUE;
    ctx->out.push_back(hwnd);
    return TRUE;   // 收集全部，调用方取第一个
}

std::vector<HWND> collect(HWND hwnd, DWORD pid) {
    EnumCtx ctx;
    ctx.pid = pid;
    if (hwnd) {
        DWORD wpid = 0;
        GetWindowThreadProcessId(hwnd, &wpid);
        if (wpid == pid && isCandidate(hwnd)) ctx.out.push_back(hwnd);
    }
    EnumWindows(enumProc, reinterpret_cast<LPARAM>(&ctx));
    return ctx.out;
}

} // namespace

std::vector<unsigned long long> windowListForProcess(unsigned long pid) {
    std::vector<unsigned long long> out;
    for (HWND h : collect(nullptr, static_cast<DWORD>(pid)))
        out.push_back(reinterpret_cast<unsigned long long>(h));
    return out;
}

unsigned long long windowFindForProcess(unsigned long pid) {
    std::vector<HWND> ws = collect(nullptr, static_cast<DWORD>(pid));
    return ws.empty() ? 0ULL : reinterpret_cast<unsigned long long>(ws.front());
}

bool windowActivate(unsigned long long hwndULL,
                    bool& focusRequested,
                    bool& foregroundAcquired,
                    std::string& detail) {
    focusRequested = false;
    foregroundAcquired = false;
    detail.clear();

    HWND hwnd = reinterpret_cast<HWND>(hwndULL);
    if (!IsWindow(hwnd)) {
        detail = "window-gone";
        return false;
    }
    if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);

    // 置前请求（调用事实）与结果（前台归属）严格分离记录
    focusRequested = true;
    SetForegroundWindow(hwnd);

    HWND fg = GetForegroundWindow();
    foregroundAcquired = (fg == hwnd);
    if (!foregroundAcquired) {
        // 常见原因：Windows 前台激活规则限制（前台窗口属于其他应用）
        detail = "foreground-denied-by-foreground-lock";
        return false;
    }
    detail = "foreground-acquired";
    return true;
}

void windowFlash(unsigned long long hwndULL) {
    HWND hwnd = reinterpret_cast<HWND>(hwndULL);
    if (!hwnd || !IsWindow(hwnd)) return;
    FLASHWINFO fi{};
    fi.cbSize = sizeof(fi);
    fi.hwnd = hwnd;
    fi.dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG;
    fi.uCount = 3;
    fi.dwTimeout = 0;
    FlashWindowEx(&fi);
}
