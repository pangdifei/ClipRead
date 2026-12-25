// ClipRead GUI Launcher —— 部署结构：仓库根 ClipRead.exe + bin/clipread_host.exe
//
// 职责边界（部署改造阶段；不触碰 Stage 1 冻结代码）：
//   - 只负责启动主程序：CreateProcessW + CREATE_NO_WINDOW。主程序保持
//     Console 子系统不变，但启动时不创建控制台窗口（printf 仍写入无窗口
//     控制台，host.log 由宿主自行写文件，均不受影响）。
//   - 不接管正常退出：关闭 ClipRead Edge 窗口 → 宿主自行检测并完整清理
//     （runProduct: while (serverRunning() && edgeRootAlive()) →
//     edgeCleanupAll/configSave/serverStop）。
//   - 启动失败不静默：MessageBox 提示原因与日志路径。仅在已确认 LAUNCH_FATAL
//     且宿主卡在无窗口控制台的 ReadConsole 等待时，才兜底 TerminateProcess。
//   - 路径一律基于自身模块目录（GetModuleFileNameW），不依赖当前工作目录。
//
// 启动结果判定（读宿主自己写的 host.log，只读启动后追加的字节）：
//   - LAUNCH_OK   = launchVerified 成功（Edge 根进程存活 + 引导页取达）→ 成功
//   - LAUNCH_FATAL = 3 次尝试全部失败的终态（LAUNCH_FAIL 是单次尝试失败、
//                    可被后续重试覆盖，不能当终态）→ 失败
//   - 进程早退    = 失败（带 exit code）
//   - 45s 超时且进程仍存活 = 不打扰宿主，视为成功（launchVerified 最坏
//                    3 次 × ~13s ≈ 40s < 45s）
// （WIN32_LEAN_AND_MEAN / NOMINMAX 由 CMake target_compile_definitions 提供）
#include <windows.h>

#include <string>
#include <vector>

static std::wstring moduleDir() {
    wchar_t buf[MAX_PATH] = L"";
    DWORD n = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return L"";
    std::wstring p(buf);
    size_t pos = p.find_last_of(L"\\/");
    return pos == std::wstring::npos ? L"" : p.substr(0, pos);
}

static std::wstring envW(const wchar_t* name) {
    wchar_t buf[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(name, buf, MAX_PATH);
    return (n > 0 && n < MAX_PATH) ? std::wstring(buf) : L"";
}

static std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return L"";
    int w = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    if (w <= 0) return L"";
    std::wstring out((size_t)w, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &out[0], w);
    return out;
}

// 取包含 marker 的整行（失败时展示给用户）
static std::string lineWith(const std::string& blob, const char* marker) {
    size_t p = blob.find(marker);
    if (p == std::string::npos) return "";
    size_t b = blob.rfind('\n', p);
    b = (b == std::string::npos) ? 0 : b + 1;
    size_t e = blob.find('\n', p);
    if (e == std::string::npos) e = blob.size();
    return blob.substr(b, e - b);
}

// 读 host.log 自 offset 起的新增内容（宿主 CRT 流默认共享读写，可并行打开）
static std::string readLogFrom(const std::wstring& path, ULONGLONG offset) {
    std::string out;
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) return out;
    LARGE_INTEGER li;
    li.QuadPart = (LONGLONG)offset;
    if (SetFilePointerEx(h, li, nullptr, FILE_BEGIN)) {
        char buf[4096];
        DWORD rd = 0;
        while (ReadFile(h, buf, sizeof(buf), &rd, nullptr) && rd > 0)
            out.append(buf, rd);
    }
    CloseHandle(h);
    return out;
}

static void appendLauncherLog(const std::wstring& path, const std::string& line) {
    HANDLE h = CreateFileW(path.c_str(), FILE_APPEND_DATA,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                           OPEN_ALWAYS, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) return;
    std::string s = line + "\n";
    DWORD wr = 0;
    WriteFile(h, s.data(), (DWORD)s.size(), &wr, nullptr);
    CloseHandle(h);
}

int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {
    const std::wstring selfDir = moduleDir();
    const std::wstring binDir  = selfDir + L"\\bin";
    const std::wstring hostExe = binDir + L"\\clipread_host.exe";
    // 与宿主 defaultOutDir()（main.cpp:478，单文件模式无参启动）保持一致
    const std::wstring logPath = envW(L"LOCALAPPDATA") + L"\\ClipRead\\run\\host.log";

    // 1) 定位主程序（基于自身目录，绝不依赖 CWD）
    if (GetFileAttributesW(hostExe.c_str()) == INVALID_FILE_ATTRIBUTES) {
        std::wstring msg = L"找不到主程序：\n" + hostExe +
                           L"\n\n请确认 bin\\clipread_host.exe 与 ClipRead.exe 位于同一目录下。";
        MessageBoxW(nullptr, msg.c_str(), L"ClipRead", MB_OK | MB_ICONERROR);
        return 1;
    }

    // 2) 记录启动前日志长度 —— 之后只读宿主追加的字节
    ULONGLONG off = 0;
    WIN32_FILE_ATTRIBUTE_DATA fad;
    ZeroMemory(&fad, sizeof(fad));
    if (GetFileAttributesExW(logPath.c_str(), GetFileExInfoStandard, &fad))
        off = ((ULONGLONG)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;

    // 3) CreateProcessW + CREATE_NO_WINDOW：宿主保持 Console 子系统，
    //    但不创建控制台窗口
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    std::wstring cmdL = L"\"" + hostExe + L"\"";
    std::vector<wchar_t> cmd(cmdL.begin(), cmdL.end());
    cmd.push_back(L'\0');
    if (!CreateProcessW(hostExe.c_str(), cmd.data(), nullptr, nullptr, FALSE,
                        CREATE_NO_WINDOW, nullptr, binDir.c_str(), &si, &pi)) {
        DWORD e = GetLastError();
        std::wstring msg = L"无法启动主程序（CreateProcess 错误 " +
                           std::to_wstring(e) + L"）：\n" + hostExe;
        MessageBoxW(nullptr, msg.c_str(), L"ClipRead", MB_OK | MB_ICONERROR);
        return 1;
    }
    CloseHandle(pi.hThread);

    // 4) 等待启动结果（最长 45s，覆盖 launchVerified 最坏 3 次重试）
    enum { kSuccess, kFailed, kTimeout } result = kTimeout;
    std::string failDetail;
    std::string blob;
    const ULONGLONG t0 = GetTickCount64();
    while (GetTickCount64() - t0 < 45000) {
        if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) {
            blob += readLogFrom(logPath, off);
            DWORD code = 0;
            GetExitCodeProcess(pi.hProcess, &code);
            // 二次启动：宿主已把激活请求交给既有实例并退出（exit 0）→ 视为成功，
            // 不得弹「启动失败」框（D-1/Q-4：用户看到的是原窗口 + 页面内轻提示）
            if (blob.find("handoff_received") != std::string::npos) {
                result = kSuccess;
                break;
            }
            std::string line = lineWith(blob, "LAUNCH_FATAL");
            failDetail = !line.empty()
                             ? line
                             : "宿主进程已退出 (exit code " + std::to_string(code) + ")";
            result = kFailed;
            break;
        }
        std::string add = readLogFrom(logPath, off);
        if (!add.empty()) {
            off += add.size();
            blob += add;
        }
        if (blob.find("LAUNCH_FATAL") != std::string::npos) {
            failDetail = lineWith(blob, "LAUNCH_FATAL");
            result = kFailed;
            break;
        }
        if (blob.find("LAUNCH_OK") != std::string::npos) {
            result = kSuccess;
            break;
        }
        Sleep(200);
    }

    if (result == kSuccess) {
        CloseHandle(pi.hProcess);   // 宿主独立运行；退出由关 Edge 窗口触发
        return 0;
    }
    if (result == kTimeout) {
        // 进程仍存活但未见 LAUNCH_OK：不打扰宿主（可能日志路径异常/极慢机器）
        CloseHandle(pi.hProcess);
        return 0;
    }

    // 5) 失败：先给宿主自退机会（无控制台时 waitConsoleBeforeExit 只 Sleep 15s）；
    //    若 16s 后仍存活，说明卡在无窗口控制台的 ReadConsole 等待 → 兜底终止。
    //    该 TerminateProcess 只发生在"已确认 LAUNCH_FATAL/早退"的失败分支。
    if (failDetail.empty()) failDetail = "45s 内未见 LAUNCH_OK（详见日志）";
    std::wstring msg = L"ClipRead 启动失败：\n\n" + utf8ToWide(failDetail) +
                       L"\n\n日志: " + logPath;
    if (WaitForSingleObject(pi.hProcess, 16000) == WAIT_TIMEOUT) {
        TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 3000);
        msg += L"\n（主程序已终止）";
    }
    appendLauncherLog(logPath, "[launcher] startup failed: " + failDetail);
    CloseHandle(pi.hProcess);
    MessageBoxW(nullptr, msg.c_str(), L"ClipRead", MB_OK | MB_ICONERROR);
    return 2;
}
