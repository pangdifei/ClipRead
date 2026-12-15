// ClipRead — 配置持久化（仅语音偏好与窗口位置等非内容数据）
// 架构冻结条款：配置文件绝不得保存阅读文本内容。
#pragma once
#include <string>

struct AppConfig {
    // 语音偏好（页面经 config.get/set RPC 读写）
    std::string voiceURI;        // 空 = 使用默认语音
    double      rate = 1.0;
    // Stage 2 需求 2.2：及时语音（自动朗读）开关——仅偏好布尔，绝不存阅读文本。
    // 默认 false：新安装/无字段/读取失败一律关，用户打开才持久化 true（opt-in 原则）
    bool timelyVoice = false;
    // 界面语言偏好（"zh" | "en"，默认中文）——仅 UI 偏好，不涉阅读内容
    std::string uiLang = "zh";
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
