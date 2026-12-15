# ClipRead 正式产品宿主（Stage 1）
# C++17 / MSVC x64，与 stage01 基线同工具链；stage0/ 与 stage01/ 冻结不参与本构建。
cmake_minimum_required(VERSION 3.16)
project(clipread_app LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# 静态 CRT（/MT）：单文件交付 exe 不依赖目标机器的 VC 运行库
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_executable(clipread_host
    host/main.cpp
    host/server.cpp
    host/rpc.cpp
    host/lease.cpp
    host/config.cpp
    host/clipboard.cpp
    host/edge.cpp
    host/window.cpp
)

target_include_directories(clipread_host PRIVATE host)

# ---- 单文件桌面版：app/web 静态资源编译期内嵌 ----
# web_embed.hpp 由 scripts/embed-web.ps1 从 app/web 生成；CMake 在 web 文件
# 变更时自动重新生成，保证内嵌资源与磁盘源始终同步。committed header 是
# 无 PowerShell 环境的回退。
set(WEB_EMBED_SCRIPT ${CMAKE_CURRENT_SOURCE_DIR}/../scripts/embed-web.ps1)
set(WEB_EMBED_HPP    ${CMAKE_CURRENT_SOURCE_DIR}/host/web_embed.hpp)
find_program(POWERSHELL_EXE NAMES powershell pwsh)
if(POWERSHELL_EXE)
    add_custom_command(
        OUTPUT ${WEB_EMBED_HPP}
        COMMAND ${POWERSHELL_EXE} -NoProfile -ExecutionPolicy Bypass
                -File ${WEB_EMBED_SCRIPT} -OutFile ${WEB_EMBED_HPP}
        DEPENDS ${WEB_EMBED_SCRIPT}
                ${CMAKE_CURRENT_SOURCE_DIR}/web/index.html
                ${CMAKE_CURRENT_SOURCE_DIR}/web/css/app.css
                ${CMAKE_CURRENT_SOURCE_DIR}/web/js/rpc.js
                ${CMAKE_CURRENT_SOURCE_DIR}/web/js/reader.js
                ${CMAKE_CURRENT_SOURCE_DIR}/web/js/app.js
        COMMENT "Regenerating host/web_embed.hpp from app/web"
        VERBATIM
    )
    add_custom_target(embed_web DEPENDS ${WEB_EMBED_HPP})
    add_dependencies(clipread_host embed_web)
endif()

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
