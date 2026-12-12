cmake_minimum_required(VERSION 3.20)
project(Stage0WebView2Host LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# WebView2 SDK 路径（由 stage0/sdk/extract 解压得到）
set(WEBVIEW2_SDK_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../sdk/extract/build/native"
    CACHE PATH "WebView2 SDK native dir")

if(NOT EXISTS "${WEBVIEW2_SDK_DIR}/include/WebView2.h")
    message(FATAL_ERROR "WebView2 SDK not found at: ${WEBVIEW2_SDK_DIR}")
endif()

add_executable(stage0_host WIN32 main.cpp)

target_include_directories(stage0_host PRIVATE "${WEBVIEW2_SDK_DIR}/include")
target_link_directories(stage0_host PRIVATE "${WEBVIEW2_SDK_DIR}/x64")
target_link_libraries(stage0_host PRIVATE WebView2LoaderStatic user32 gdi32 ole32 shell32 shlwapi)

# 静态加载 WebView2Loader，避免运行时依赖 DLL
target_compile_definitions(stage0_host PRIVATE
    UNICODE _UNICODE
    WEBVIEW2_LOADER_STATIC=1
)

# 源码为 UTF-8（含中文日志），强制按 UTF-8 编译，避免代码页 936 解析错乱
if(MSVC)
    target_compile_options(stage0_host PRIVATE /utf-8)
endif()
