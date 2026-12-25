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
    host/cleanup.cpp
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

# ---- 部署拷贝：主程序"部署"到 bin/（仅位置变化，零代码改动）----
# 构建产物仍留在 app/build/Release 供 5 个测试脚本使用（它们硬编码该路径）。
add_custom_command(TARGET clipread_host POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory ${CMAKE_CURRENT_SOURCE_DIR}/../bin
    COMMAND ${CMAKE_COMMAND} -E copy_if_different $<TARGET_FILE:clipread_host>
            ${CMAKE_CURRENT_SOURCE_DIR}/../bin/clipread_host.exe
    COMMENT "Deploy: bin/clipread_host.exe"
    VERBATIM
)

# ---- GUI Launcher（仓库根 ClipRead.exe，WINDOWS 子系统，无控制台）----
# 职责：CreateProcessW(CREATE_NO_WINDOW) 启动 bin/clipread_host.exe 并反馈
# 启动结果；不接管宿主的正常退出与清理（关 Edge 窗口 → 宿主自退）。
# 路径审计结论：宿主零 GetModuleFileNameW/CWD 依赖，配置/日志/Profile 全部
# 走 %APPDATA%/%LOCALAPPDATA% 环境变量，移动到 bin/ 无任何影响。
add_executable(ClipRead WIN32 launcher/launcher.cpp)
set_target_properties(ClipRead PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY          ${CMAKE_CURRENT_SOURCE_DIR}/..
    RUNTIME_OUTPUT_DIRECTORY_RELEASE  ${CMAKE_CURRENT_SOURCE_DIR}/..
    RUNTIME_OUTPUT_DIRECTORY_DEBUG    ${CMAKE_CURRENT_SOURCE_DIR}/..
)
if(MSVC)
    target_compile_options(ClipRead PRIVATE /utf-8 /W4 /WX-)
    target_compile_definitions(ClipRead PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
endif()
