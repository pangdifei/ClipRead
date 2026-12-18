// ClipRead — 剪贴板输入层（Stage 1 部分 3 实现）
// 产品铁律（冻结）：
//   1. 剪贴板只读：ClipRead 从不向系统剪贴板写入任何数据。
//   2. 内存权威：页面内存中的当前文本才是阅读状态的权威数据。
//   3. 失败容错：外部清空、非文本、读取失败 → 均不动作、不清空阅读区。
#include "clipboard.hpp"
#include "rpc.hpp"
#include "server.hpp"
#include "minjson.hpp"
#include "utf8.hpp"
#include "config.hpp"

#include <windows.h>
#include <thread>
#include <atomic>
#include <mutex>
#include <condition_variable>

static const wchar_t* kClipWndClass = L"ClipReadClipListenerWnd";
static const size_t   kMaxBroadcastText = 256 * 1024; // 传输帧防御（正常不可达：
                                                        // 超配置上限的内容先被
                                                        // 拒绝，不组正文帧；
                                                        // 256KB 覆盖 50,000 字符
                                                        // × 4 字节 UTF-8 = 200KB）

static std::thread              g_clipThread;
static std::atomic<bool>        g_clipRunning{false};
static HWND                     g_clipHwnd = nullptr;
static DWORD                    g_clipThreadId = 0;
static std::mutex               g_initMu;
static std::condition_variable  g_initCv;
static bool                     g_initDone = false;
static bool                     g_initSuccess = false;

// ---------------------------------------------------------------------------
// 只读安全获取当前剪贴板纯文本
// ---------------------------------------------------------------------------
bool clipboardReadText(std::string& outText, size_t maxBytes) {
    outText.clear();

    // 冲突重试：其他应用写入时可能短暂占用剪贴板（最多尝试 5 次）
    bool opened = false;
    for (int i = 0; i < 5; ++i) {
        if (OpenClipboard(nullptr)) {
            opened = true;
            break;
        }
        Sleep(15);
    }
    if (!opened) return false;

    // 非纯文本格式（如图像、文件列表）：直接退出，不动作
    if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) {
        CloseClipboard();
        return false;
    }

    HANDLE hMem = GetClipboardData(CF_UNICODETEXT);
    if (!hMem) {
        CloseClipboard();
        return false;
    }

    const wchar_t* wstr = static_cast<const wchar_t*>(GlobalLock(hMem));
    if (!wstr) {
        CloseClipboard();
        return false;
    }

    size_t wlen = wcslen(wstr);
    if (wlen == 0) {
        GlobalUnlock(hMem);
        CloseClipboard();
        return false;   // 空内容不动作
    }

    int n = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, nullptr, 0, nullptr, nullptr);
    if (n > 1) {
        outText.resize(n);
        WideCharToMultiByte(CP_UTF8, 0, wstr, -1, outText.data(), n, nullptr, nullptr);
        outText.pop_back(); // 移除结尾 \0
    }

    GlobalUnlock(hMem);
    CloseClipboard();

    if (outText.size() > maxBytes) {
        outText.resize(maxBytes);
    }
    return !outText.empty();
}

// ---------------------------------------------------------------------------
// 剪贴板事件处理
// ---------------------------------------------------------------------------
static void handleClipboardUpdate(DWORD messageTime) {
    // Stage 2 autoImport gate（设计 §2.2，D3/D7）：先配置、后剪贴板。
    //   关闭 → 零剪贴板读取、零状态变更、零事件（隐私：不碰系统剪贴板）；
    //   文件级解析失败 → 单点 fail-closed（只收紧本路径；configLoad 返回
    //   语义与其调用方一律不变，D7 作用域限定）。
    // 配置现读在锁外做文件 I/O（与原上限判定同位）。
    // testMode 诊断：记录消息入队时间、处理时点、处理时系统剪贴板序列与配置状态；
    // 不记录正文/前缀，不改变生产路径。
    AppConfig limCfg;
    bool cfgOk = configLoad(limCfg);
    // 诊断时点：配置快照已取得、即将执行 autoImport gate。clipboard_seq 同点采集。
    DWORD processTick = 0;
    DWORD clipSeqAtProcess = 0;
    if (g_app.testMode) {
        processTick = GetTickCount();
        clipSeqAtProcess = GetClipboardSequenceNumber();
    }
    if (g_app.testMode) {
        serverLog(std::string("CLIP_MSG message_time=") + std::to_string(messageTime) +
                  " process_tick=" + std::to_string(processTick) +
                  " clipboard_seq_at_process=" + std::to_string(clipSeqAtProcess) +
                  " autoImport=" + (cfgOk ? (limCfg.autoImport ? "1" : "0") : "err"));
    }
    if (!cfgOk) {
        serverLog("CLIP_UPDATE config-error gate=fail-closed");
        if (g_app.testMode) serverLog("CLIP_RESULT result=config-error");
        return;
    }
    if (!limCfg.autoImport) {
        if (g_app.testMode) serverLog("CLIP_RESULT result=skip");
        return;   // 关：等效无监听（D3 语义 gate）
    }

    // autoImport 观测点（设计 §2.1.1）：gate 通过后、首次触碰剪贴板前计数；
    // 仅 testMode 写日志（产品模式零日志，验收 12）。
    if (g_app.testMode) {
        long long n = g_app.clipAutoReads.fetch_add(1) + 1;
        serverLog("CLIP_READ path=auto n=" + std::to_string(n));
    }

    std::string text;
    // 读取系统剪贴板（上限 1MB）
    if (!clipboardReadText(text, 1024 * 1024)) {
        // 读取失败、被占用、非纯文本或外部清空：
        // 铁律：不动作，不清空已有阅读状态，不触发错误
        if (g_app.testMode) serverLog("CLIP_RESULT result=read-fail autoImport=1");
        return;
    }

    long long seq = 0;
    std::string textToSend;
    bool isTruncated = false;
    size_t fullLen = text.size();
    std::string preview;
    bool tooLong = false;
    size_t chars = utf8Length(text);   // 码点数（超限判定与事件上报共用）
    // limCfg 已在 gate 处现读（含 maxInputChars 上限），此处复用

    bool duplicate = false;
    {
        std::lock_guard<std::mutex> lk(g_app.clipMu);
        // 如果与前次完全相同，避免风暴中的重复广播
        if (g_app.clipHasText && g_app.clipText == text) {
            duplicate = true;
        } else {
            g_app.clipText = text;
            g_app.clipHasText = true;
            // Stage 2.3：事件序号统一进全局单调空间（页面 lastEventSeq 对账依赖单一
            // 计数器）；clipSeq 仅作 sync 剪贴板预览序号，取值 ⊂ 全局事件序号。
            seq = nextEventSeq();
            g_app.clipSeq = seq;

            // 单次输入上限（2026-12 需求，自动导入路径；2026-12 UI 整理后为可配置值）：
            // 超限 → 只上报规模、不带正文；页面据此显示超限提示且不替换文本（绝不截断）。
            if (chars > static_cast<size_t>(limCfg.maxInputChars)) {
                tooLong = true;
                serverLog("CLIP_UPDATE too-long chars=" + std::to_string(chars) +
                          " limit=" + std::to_string(limCfg.maxInputChars) +
                          " seq=" + std::to_string(seq));
            } else {
                // 为 WS 广播安全准备数据（传输帧防御，见 kMaxBroadcastText）。
                // 截断必须保持 UTF-8 序列完整：半个汉字会让浏览器以 1007 关闭连接
                //（preview 同理——80 字节对中文几乎必然落在字符中间）。
                textToSend = utf8SafeTruncate(text, kMaxBroadcastText);
                isTruncated = (textToSend.size() != text.size());
                preview = utf8SafeTruncate(text, 80);
            }
        }
    }
    if (duplicate) {
        if (g_app.testMode) serverLog("CLIP_RESULT result=duplicate autoImport=1");
        return;
    }
    if (g_app.testMode) {
        serverLog(std::string("CLIP_RESULT result=") + (tooLong ? "tooLong" : "read") +
                  " autoImport=1 event_seq=" + std::to_string(seq));
    }

    // 推送事件 { event: "clipboard.changed", seq, data }
    mj::Value data = mj::Value::makeObject();
    if (tooLong) {
        data.set("tooLong", mj::Value::makeBool(true));
        data.set("chars", mj::Value::makeNumber(static_cast<double>(chars)));
        data.set("length", mj::Value::makeNumber(static_cast<double>(fullLen)));
    } else {
        data.set("text", mj::Value::makeString(textToSend));
        data.set("length", mj::Value::makeNumber(static_cast<double>(fullLen)));
        data.set("preview", mj::Value::makeString(preview));
        data.set("truncated", mj::Value::makeBool(isTruncated));
    }

    serverBroadcast("clipboard.changed", seq, data);
}

// ---------------------------------------------------------------------------
// 后台监听窗口与消息循环
// ---------------------------------------------------------------------------
static LRESULT CALLBACK ClipWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_CLIPBOARDUPDATE:
            handleClipboardUpdate(static_cast<DWORD>(GetMessageTime()));
            return 0;
        case WM_DESTROY:
            RemoveClipboardFormatListener(hwnd);
            PostQuitMessage(0);
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

static void clipWorker() {
    g_clipThreadId = GetCurrentThreadId();

    WNDCLASSEXW wx{};
    wx.cbSize = sizeof(wx);
    wx.lpfnWndProc = ClipWndProc;
    wx.hInstance = GetModuleHandleW(nullptr);
    wx.lpszClassName = kClipWndClass;
    RegisterClassExW(&wx);

    HWND hwnd = CreateWindowExW(0, kClipWndClass, L"ClipReadClipListener",
                                0, 0, 0, 0, 0,
                                HWND_MESSAGE, nullptr, wx.hInstance, nullptr);

    bool ok = false;
    if (hwnd) {
        if (AddClipboardFormatListener(hwnd)) {
            g_clipHwnd = hwnd;
            ok = true;
        } else {
            DestroyWindow(hwnd);
            hwnd = nullptr;
        }
    }

    {
        std::lock_guard<std::mutex> lk(g_initMu);
        g_initSuccess = ok;
        g_initDone = true;
        g_initCv.notify_all();
    }

    if (!ok) {
        UnregisterClassW(kClipWndClass, wx.hInstance);
        return;
    }

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    UnregisterClassW(kClipWndClass, wx.hInstance);
    g_clipHwnd = nullptr;
}

bool clipboardStart() {
    if (g_clipRunning) return true;

    {
        std::lock_guard<std::mutex> lk(g_initMu);
        g_initDone = false;
        g_initSuccess = false;
    }

    g_clipRunning = true;
    g_clipThread = std::thread(clipWorker);

    std::unique_lock<std::mutex> lk(g_initMu);
    g_initCv.wait(lk, [] { return g_initDone; });

    if (!g_initSuccess) {
        g_clipRunning = false;
        if (g_clipThread.joinable()) g_clipThread.join();
        return false;
    }

    return true;
}

void clipboardStop() {
    if (!g_clipRunning) return;
    g_clipRunning = false;

    if (g_clipHwnd) {
        PostMessageW(g_clipHwnd, WM_CLOSE, 0, 0);
    } else if (g_clipThreadId != 0) {
        PostThreadMessageW(g_clipThreadId, WM_QUIT, 0, 0);
    }

    if (g_clipThread.joinable()) {
        g_clipThread.join();
    }
    g_clipHwnd = nullptr;
    g_clipThreadId = 0;
}
