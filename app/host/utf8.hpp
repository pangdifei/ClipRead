// ClipRead — UTF-8 字节截断工具
// 背景（真实故障）：WS 文本帧必须是合法 UTF-8（RFC 6455 §8.1）。按字节直接
// substr 截断会把多字节汉字切成半个字符，浏览器校验失败后以 close 1007
// 关闭连接并不断重连——页面表现为“第一次捕获剪贴板内容后连接状态变成未连接”。
// 约定：宁可少给，也绝不给半个字符（截断后仍是完整、合法的 UTF-8 序列）。
#pragma once

#include <string>

// 在 maxBytes 处截断 s，且不切断任何多字节序列。
//   - s 不超过 maxBytes → 原样返回
//   - 边界正好落在字符之间 → 保留前 maxBytes 字节
//   - 边界落在字符中间 → 丢弃该字符（结果短于 maxBytes）
//   - 首字符本身就超过 maxBytes → 返回空串
inline std::string utf8SafeTruncate(const std::string& s, size_t maxBytes) {
    if (s.size() <= maxBytes) return s;

    size_t n = maxBytes;   // 保留 [0, n)，s[n] 是本会被切掉的第一个字节
    if ((static_cast<unsigned char>(s[n]) & 0xC0) == 0x80) {
        // s[n] 是续字节（10xxxxxx）→ 该字符跨越边界：回退到其首字节并整体丢弃
        while (n > 0 && (static_cast<unsigned char>(s[n]) & 0xC0) == 0x80) --n;
        if (n == 0) return "";   // 首字符本身即超过 maxBytes → 无完整字符可给
    }
    return s.substr(0, n);
}
