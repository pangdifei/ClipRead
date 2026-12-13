cmake_minimum_required(VERSION 3.20)
project(ClipReadStage01Host LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Stage 0.1 Native Host 原型：仅使用 Win32/WinSock，无第三方依赖
add_executable(stage01_host main.cpp)

target_compile_definitions(stage01_host PRIVATE
    UNICODE _UNICODE
    NOMINMAX
    WIN32_LEAN_AND_MEAN
)

target_link_libraries(stage01_host PRIVATE
    ws2_32 user32 gdi32 shell32
)

# 源码含中文注释，强制 UTF-8 编译
if(MSVC)
    target_compile_options(stage01_host PRIVATE /utf-8 /W4)
endif()
