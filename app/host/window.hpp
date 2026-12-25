// ClipRead — 窗口管理（Stage 1 部分 2 实现）
// 裁定：接受 Edge 原生标题栏；不做样式注入/钩子。
#pragma once
#include <string>
#include <vector>

// 查找进程（或其任一线程所属）的候选顶层窗口：
// 可见、有标题、类名为 Chromium 的 Chrome_WidgetWin_1；返回 0 表示未找到。
unsigned long long windowFindForProcess(unsigned long pid);

// 枚举某进程全部顶层窗口（优雅退出时发送 WM_CLOSE 用）
std::vector<unsigned long long> windowListForProcess(unsigned long pid);

// 恢复（最小化时）并置前；同时产出两项可分离的证据：
//   focusRequested     = 是否已发出置前请求（调用即 true，与结果无关）
//   foregroundAcquired = 实际 GetForegroundWindow() 是否已归属该窗口
bool windowActivate(unsigned long long hwnd,
                    bool& focusRequested,
                    bool& foregroundAcquired,
                    std::string& detail);

// best-effort 任务栏闪烁（不保证用户一定看到）
void windowFlash(unsigned long long hwnd);
