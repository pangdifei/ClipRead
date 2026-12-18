#include "config.hpp"
#include "minjson.hpp"

#include <windows.h>
#include <fstream>
#include <sstream>

std::string configPath() {
    wchar_t appdata[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    std::wstring dir = (n > 0 && n < MAX_PATH) ? std::wstring(appdata) : std::wstring(L".");
    dir += L"\\ClipRead";
    CreateDirectoryW(dir.c_str(), nullptr);
    std::wstring file = dir + L"\\config.json";
    // 转为 UTF-8（%APPDATA% 可能含非 ASCII 用户名）
    int wlen = WideCharToMultiByte(CP_UTF8, 0, file.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (wlen <= 0) return "";
    std::string out(wlen, '\0');
    WideCharToMultiByte(CP_UTF8, 0, file.c_str(), -1, out.data(), wlen, nullptr, nullptr);
    out.pop_back();   // 去掉结尾 NUL
    return out;
}

// 宽字符路径的 ifstream 需要 wpath 重载；这里用 _wfopen 思路以宽路径打开
static std::string readFileWide(const std::wstring& path) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return "";
    std::ostringstream os;
    os << f.rdbuf();
    return os.str();
}

bool configLoad(AppConfig& out) {
    wchar_t appdata[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    std::wstring dir = (n > 0 && n < MAX_PATH) ? std::wstring(appdata) : std::wstring(L".");
    std::wstring file = dir + L"\\ClipRead\\config.json";

    std::string text = readFileWide(file);
    if (text.empty()) return true;                  // 不存在 → 默认值

    mj::Value v;
    std::string err;
    if (!mj::parse(text, v, err) || v.type != mj::Value::Obj) return false;

    const mj::Value* voice = v.find("voice");
    if (voice && voice->type == mj::Value::Obj) {
        out.voiceURI = voice->getString("uri");
        out.rate = voice->getNumber("rate", 1.0);
    }
    // 需求 2.2：严格恢复——仅字面 true 才开；字段缺失/类型不符一律默认 false
    out.timelyVoice = v.getBool("timelyVoice", false);
    // 界面语言：仅接受 "en"，其余（缺失/未知值）一律默认中文
    {
        std::string lang = v.getString("uiLang", "zh");
        out.uiLang = (lang == "en") ? "en" : "zh";
    }
    // 单次输入上限：严格恢复——非整数 / 越界 / 缺失 → 回 kDefaultInputChars
    // （= AppConfig().maxInputChars，经 config.hpp 的 utf8.hpp 引入）
    {
        const mj::Value* mc = v.find("maxInputChars");
        int dflt = AppConfig().maxInputChars;
        if (mc && mc->type == mj::Value::Number) {
            double d = mc->number;
            long long iv = static_cast<long long>(d);
            if (static_cast<double>(iv) == d && iv >= 1000 && iv <= 50000)
                out.maxInputChars = static_cast<int>(iv);
            else
                out.maxInputChars = dflt;
        } else {
            out.maxInputChars = dflt;
        }
    }
    // 剪贴板自动导入：严格恢复——仅字面 bool 生效，缺失/类型不符 → true（D2）
    out.autoImport = v.getBool("autoImport", true);
    // Stage 2.x 文本过滤：严格恢复——仅字面 true 开启，缺失/类型不符 → false
    out.stripMarkdown = v.getBool("stripMarkdown", false);
    out.stripUrls = v.getBool("stripUrls", false);
    // Stage 2.x autoLock：严格恢复——仅字面 true 开启，缺失/类型不符 → false
    out.autoLock = v.getBool("autoLock", false);
    const mj::Value* win = v.find("window");
    if (win && win->type == mj::Value::Obj) {
        out.hasWindow = true;
        out.winLeft   = static_cast<int>(win->getNumber("left",   out.winLeft));
        out.winTop    = static_cast<int>(win->getNumber("top",    out.winTop));
        out.winWidth  = static_cast<int>(win->getNumber("width",  out.winWidth));
        out.winHeight = static_cast<int>(win->getNumber("height", out.winHeight));
    }
    return true;
}

bool configSave(const AppConfig& in) {
    mj::Value root = mj::Value::makeObject();
    mj::Value voice = mj::Value::makeObject();
    voice.set("uri",  mj::Value::makeString(in.voiceURI));
    voice.set("rate", mj::Value::makeNumber(in.rate));
    root.set("voice", voice);
    root.set("timelyVoice", mj::Value::makeBool(in.timelyVoice));
    root.set("uiLang", mj::Value::makeString(in.uiLang == "en" ? "en" : "zh"));
    root.set("maxInputChars", mj::Value::makeNumber(in.maxInputChars));
    root.set("autoImport", mj::Value::makeBool(in.autoImport));
    root.set("stripMarkdown", mj::Value::makeBool(in.stripMarkdown));
    root.set("stripUrls", mj::Value::makeBool(in.stripUrls));
    root.set("autoLock", mj::Value::makeBool(in.autoLock));
    mj::Value win = mj::Value::makeObject();
    win.set("left",   mj::Value::makeNumber(in.winLeft));
    win.set("top",    mj::Value::makeNumber(in.winTop));
    win.set("width",  mj::Value::makeNumber(in.winWidth));
    win.set("height", mj::Value::makeNumber(in.winHeight));
    root.set("window", win);

    wchar_t appdata[MAX_PATH] = L"";
    DWORD n = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    std::wstring dir = (n > 0 && n < MAX_PATH) ? std::wstring(appdata) : std::wstring(L".");
    dir += L"\\ClipRead";
    CreateDirectoryW(dir.c_str(), nullptr);
    std::wstring file = dir + L"\\config.json";

    std::ofstream f(file, std::ios::binary | std::ios::trunc);
    if (!f) return false;
    f << mj::dump(root);
    return f.good();
}
