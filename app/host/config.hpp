// ClipRead — 配置持久化（仅语音偏好与窗口位置等非内容数据）
// 架构冻结条款：配置文件绝不得保存阅读文本内容。
#pragma once
#include <string>
#include "utf8.hpp"   // kDefaultInputChars（上限默认值的单一来源）

struct AppConfig {
    // 语音偏好（页面经 config.get/set RPC 读写）
    std::string voiceURI;        // 空 = 使用默认语音
    double      rate = 1.0;
    // Stage 2 需求 2.2：及时语音（自动朗读）开关——仅偏好布尔，绝不存阅读文本。
    // 默认 false：新安装/无字段/读取失败一律关，用户打开才持久化 true（opt-in 原则）
    bool timelyVoice = false;
    // 界面语言偏好（配置层规范值："zh-CN" | "en"，默认简体中文；兼容旧值 "zh"）
    std::string uiLang = "zh-CN";
    // 单次文本输入上限（字符 = 码点，2026-12 UI 整理：可经设置调整）。
    // 严格恢复：非整数 / 越出 [1000,50000] / 缺失 → 一律回默认 kDefaultInputChars。
    // 仅约束输入入口（超限拒绝、绝不截断）；不涉阅读内容本身。
    int maxInputChars = kDefaultInputChars;
    // 剪贴板自动导入开关（Stage 2 autoImport，默认开 = 现状行为，D2 零迁移）。
    // 严格恢复：仅字面 bool 生效，缺失/类型不符 → true；文件级解析失败由
    // 剪贴板 gate 单点 fail-closed（D7），本字段不改变 configLoad 返回语义。
    bool autoImport = true;
    // Stage 2.x 文本自动处理：Markdown 符号过滤 / URL 过滤（默认关，独立持久化）。
    // 严格恢复：仅字面 true 开启；缺失/类型不符 → false（D6 默认关）。
    // 基础字符净化固定开启，不提供配置字段。
    bool stripMarkdown = false;
    bool stripUrls = false;
    // Stage 2.x autoLock（读完当前段再接收）：bool 默认 false；严格恢复——
    // 仅字面 true 开启，缺失/类型不符/解析失败 → false。
    bool autoLock = false;
    // Stage 2.x autoAppend（朗读/暂停期间自动追加待读队列）：bool 默认 false；
    // 严格恢复——仅字面 true 开启，缺失/类型不符/解析失败 → false。
    // 与 autoLock 互斥：加载时两者同为 true → 保留 autoLock，强制本字段 false。
    bool autoAppend = false;
    // Stage 2.x clearAfterRead（全部自然读完后清空文本与队列）：bool 默认 false；
    // 严格恢复——仅字面 true 开启，缺失/类型不符/解析失败 → false。
    bool clearAfterRead = false;
    // 窗口位置（宿主启动/关闭时读写）
    bool hasWindow = false;
    int  winLeft   = 100;
    int  winTop    = 100;
    int  winWidth  = 1000;
    int  winHeight = 760;
};

// 配置文件路径：%APPDATA%\ClipRead\config.json
std::string configPath();

// 加载；文件不存在返回默认值（true），损坏返回 false 并保留默认
bool configLoad(AppConfig& out);

// 保存；失败返回 false
bool configSave(const AppConfig& in);
