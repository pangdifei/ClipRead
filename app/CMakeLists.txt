# ClipRead 正式产品宿主（Stage 1）
# C++17 / MSVC x64，与 stage01 基线同工具链；stage0/ 与 stage01/ 冻结不参与本构建。
cmake_minimum_required(VERSION 3.16)
project(clipread_app LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_executable(clipread_host
    host/main.cpp
    host/server.cpp
    host/rpc.cpp
    host/config.cpp
    host/clipboard.cpp
    host/edge.cpp
    host/window.cpp
)

target_include_directories(clipread_host PRIVATE host)

if(MSVC)
    target_compile_options(clipread_host PRIVATE /utf-8 /W4 /WX-)
    target_compile_definitions(clipread_host PRIVATE
        WIN32_LEAN_AND_MEAN
        NOMINMAX
        _CRT_SECURE_NO_WARNINGS
    )
endif()

target_link_libraries(clipread_host PRIVATE
    ws2_32
    user32
    gdi32
    shell32
    advapi32
)
