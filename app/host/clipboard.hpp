// ClipRead — 剪贴板输入层（Stage 1 部分 3）
// 产品铁律（冻结）：
//   1. 剪贴板只读：ClipRead 从不向系统剪贴板写入任何数据。
//   2. 内存权威：页面内存中的当前文本才是阅读状态的权威数据。
//   3. 失败容错：外部清空、非文本、读取失败 → 均不动作、不清空阅读区。
#pragma once
#include <string>

// 启动/停止剪贴板格式监听（创建后台消息窗口 + AddClipboardFormatListener）
bool clipboardStart();
void clipboardStop();

// 主动安全只读读取一次剪贴板文本（辅助/测试用）
// 返回 true 表示成功且获取到了有效纯文本；返回 false 表示非文本、为空或被占用
bool clipboardReadText(std::string& outText, size_t maxBytes = 1024 * 1024);
