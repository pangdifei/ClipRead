// ClipRead — 窗口管理（Stage 1 部分 2 实现）
// 裁定：接受 Edge 原生标题栏；不做样式注入/钩子。
#pragma once

// 白名单 window.* RPC 的实现（rpc.cpp 部分 2 挂接）
// 见 rpc.cpp：window.getState / minimize / restore / setAlwaysOnTop / setBounds / close
