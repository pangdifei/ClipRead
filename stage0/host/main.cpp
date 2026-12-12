// ClipRead Stage 0 — 最小 WebView2 测试宿主
// 目的：验证 WebView2 中 speechSynthesis 是否能取得微软在线语音
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wrl.h>
#include <WebView2.h>
#include <string>
#include <fstream>
#include <sstream>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shlwapi.lib")

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Callback;

static HWND g_hwnd = nullptr;
static ComPtr<ICoreWebView2Controller> g_controller;
static ComPtr<ICoreWebView2> g_webview;
static std::wstring g_url = L"http://127.0.0.1:8899/index.html";
static std::wstring g_logPath;

static void Log(const std::wstring& msg) {
    if (g_logPath.empty()) return;
    std::wofstream f(g_logPath, std::ios::app);
    if (f) f << msg << std::endl;
}

static LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_SIZE:
        if (g_controller) {
            RECT rc;
            GetClientRect(h, &rc);
            g_controller->put_Bounds(rc);
        }
        return 0;
    case WM_DESTROY:
        if (g_controller) g_controller->Close();
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR pCmdLine, int nCmdShow) {
    // 命令行: <url> <logfile> [extraBrowserArgs]
    std::wstring url = g_url, logFile, extraArgs;
    {
        std::wstringstream ss(pCmdLine ? pCmdLine : L"");
        std::wstring a, b, c;
        std::getline(ss, a, L'\t');
        std::getline(ss, b, L'\t');
        std::getline(ss, c, L'\t');
        if (!a.empty()) url = a;
        if (!b.empty()) logFile = b;
        if (!c.empty()) extraArgs = c;
    }
    g_url = url;
    g_logPath = logFile;

    // WebView2 Runtime 检测
    LPWSTR version = nullptr;
    HRESULT hrVer = GetAvailableCoreWebView2BrowserVersionString(nullptr, &version);
    if (FAILED(hrVer) || !version) {
        Log(L"RUNTIME_MISSING hr=" + std::to_wstring(hrVer));
        MessageBoxW(nullptr,
            L"未检测到 Microsoft Edge WebView2 Runtime。\n"
            L"请安装 Evergreen Runtime 后重试。",
            L"ClipRead Stage0", MB_ICONERROR);
        return 2;
    }
    Log(std::wstring(L"WEBVIEW2_RUNTIME_VERSION=") + version);
    CoTaskMemFree(version);

    WNDCLASSW wc = {};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.lpszClassName = L"ClipReadStage0";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&wc);

    g_hwnd = CreateWindowExW(0, wc.lpszClassName, L"ClipRead Stage0 WebView2 Host",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1000, 760,
        nullptr, nullptr, hInst, nullptr);
    if (!g_hwnd) { Log(L"CreateWindowEx failed"); return 1; }
    ShowWindow(g_hwnd, nCmdShow);

    // 设置额外浏览器参数（如放开自动播放策略），仅用于对照实验
    ComPtr<ICoreWebView2EnvironmentOptions> options;
    // 通过环境变量传递 additional browser arguments，避免依赖 SDK 版本差异
    if (!extraArgs.empty()) {
        SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", extraArgs.c_str());
        Log(L"EXTRA_ARGS=" + extraArgs);
    } else {
        Log(L"EXTRA_ARGS=(none)");
    }

    Log(L"CREATING_ENV url=" + url);
    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(
        nullptr, nullptr, nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [&](HRESULT hres, ICoreWebView2Environment* env) -> HRESULT {
                if (FAILED(hres) || !env) {
                    Log(L"ENV_FAILED hr=" + std::to_wstring(hres));
                    return S_OK;
                }
                Log(L"ENV_OK");
                return env->CreateCoreWebView2Controller(g_hwnd,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [&](HRESULT hres2, ICoreWebView2Controller* ctl) -> HRESULT {
                            if (FAILED(hres2) || !ctl) {
                                Log(L"CONTROLLER_FAILED hr=" + std::to_wstring(hres2));
                                return S_OK;
                            }
                            g_controller = ctl;
                            g_controller->get_CoreWebView2(&g_webview);
                            RECT rc; GetClientRect(g_hwnd, &rc);
                            g_controller->put_Bounds(rc);
                            Log(L"CONTROLLER_OK");
                            g_webview->Navigate(g_url.c_str());
                            return S_OK;
                        }).Get());
            }).Get());

    if (FAILED(hr)) { Log(L"CreateCoreWebView2Environment failed"); return 1; }

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return 0;
}
