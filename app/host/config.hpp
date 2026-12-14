// ClipRead — 配置持久化（仅语音偏好与窗口位置等非内容数据）
// 架构冻结条款：配置文件绝不得保存阅读文本内容。
#pragma once
#include <string>

struct AppConfig {
    // 语音偏好（页面经 config.get/set RPC 读写）
    std::string voiceURI;        // 空 = 使用默认语音
    double      rate = 1.0;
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
