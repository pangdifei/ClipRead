"use strict";
// ============================================================================
// ClipRead Stage 2+ 文本净化纯函数层单元测试（第一批验收 §9.1 / §12 七条）
// 运行：node app/tests/test-normalize.js  →  退出码 0 = 全部通过；1 = 有失败
// 断言标准（R1.1 三轮修订 4 / D30）：
//   每条用例给出完整输入与完整期望输出字符串（JS 字面量，\n 显式），
//   断言一律严格字符串相等（===）；禁用「不读出竖线」类定性描述。
// ============================================================================
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { normalize } = require("../web/js/normalize.js");

const results = [];
let group = "";

function test(name, fn) {
  try {
    fn();
    results.push({ group: group, name: name, ok: true });
    console.log("  ok   " + name);
  } catch (e) {
    results.push({ group: group, name: name, ok: false });
    console.error("  FAIL " + name);
    console.error("       " + String(e && e.message ? e.message : e).split("\n").join("\n       "));
  }
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      label +
      "\n       expected: " + JSON.stringify(expected) +
      "\n       actual:   " + JSON.stringify(actual)
    );
  }
}

// ============================================================================
// A. 基础净化白名单（9 条；stripMarkdown = false / true 结果必须相同）
// ============================================================================
group = "A";
console.log("\n[A] 基础净化白名单（9 条 × 2 开关）");
const casesA = [
  ["A1 BOM 删除", "\uFEFFHello", "Hello"],
  ["A2 零宽删除 U+200B/U+200C/U+2060", "A\u200B\u200C\u2060B", "AB"],
  ["A3 ZWJ emoji 序列保留 U+200D", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}"],
  ["A4 NBSP → 空格", "a\u00A0b", "a b"],
  ["A5 CRLF/CR → LF", "a\r\nb\rc", "a\nb\nc"],
  ["A6 U+2028/U+2029 → 换行", "a\u2028b\u2029c", "a\nb\nc"],
  ["A7 TAB 保留", "a\tb", "a\tb"],
  ["A8 C0 控制字符清除", "a\u0000b\u0007c", "abc"],
  ["A9 汉字/emoji/数学符号原样", "汉字，emoji😀 x <= y", "汉字，emoji😀 x <= y"]
];
for (const [name, input, expected] of casesA) {
  test(name, () => {
    eq(normalize(input, { stripMarkdown: false }), expected, name + " [md=false]");
    eq(normalize(input, { stripMarkdown: true }), expected, name + " [md=true]");
  });
}

// ============================================================================
// B. Markdown 必做子集（12 条，stripMarkdown: true，精确 I/O）
// ============================================================================
group = "B";
console.log("[B] Markdown 子集（12 条）");
const casesB = [
  ["B1 ATX 标题", "# 今日新闻", "今日新闻"],
  ["B2 粗体 **", "**重要消息**", "重要消息"],
  ["B3 斜体 *", "*特别说明*", "特别说明"],
  ["B4 粗体 __", "__强调__", "强调"],
  ["B5 无序列表 -", "- 第一项", "第一项"],
  ["B6 有序列表 1.", "1. 第二项", "第二项"],
  ["B7 链接取文字", "[OpenAI](https://openai.com)", "OpenAI"],
  ["B8 行内代码", "`const x = 1`", "const x = 1"],
  ["B9 标题 + 粗体多行", "# Heading\n**bold** text", "Heading\nbold text"],
  ["B10 代码围栏（内容字面保留）", "```python\n# comment\nprice = 100\n```", "# comment\nprice = 100"],
  ["B11 GFM 表格逐行转换",
    "| 项目 | 数值 |\n| --- | --- |\n| 黄金 | 4200 |\n| 原油 | 95 |",
    "项目：黄金，数值：4200。\n项目：原油，数值：95。"],
  ["B12 表格转义竖线 \\| → 字面 |",
    "| 名称 | 说明 |\n| --- | --- |\n| a \\| b | 普通 |",
    "名称：a | b，说明：普通。"]
];
for (const [name, input, expected] of casesB) {
  test(name, () => eq(normalize(input, { stripMarkdown: true }), expected, name));
}

// ============================================================================
// C. 保守性 + D31/D32/D33 修正（31 条，stripMarkdown: true，精确 I/O）
// ============================================================================
group = "C";
console.log("[C] 保守性 + D31/D32/D33 修正（31 条）");
const casesC = [
  ["C1 连字符数字原样", "价格从 100-200 元", "价格从 100-200 元"],
  ["C2 C++ / C# 原样", "C++ 和 C#", "C++ 和 C#"],
  ["C3 星号乘积 a*b*c 原样", "a*b*c", "a*b*c"],
  ["C4 行中 #123 原样", "文件名 #123", "文件名 #123"],
  ["C5 URL 连字符原样", "https://example.com/a-b", "https://example.com/a-b"],
  ["C6 数学符号 <= 原样", "x <= y", "x <= y"],
  ["C7 未闭合粗体原文保留", "**粗体", "**粗体"],
  ["C8 未闭合斜体原文保留", "*斜体", "*斜体"],
  ["C9 转义星号不参与识别", "\\*转义星号\\*", "\\*转义星号\\*"],
  ["C10 链接括号不配对整段保留", "[链接](https://ex.com/a(b", "[链接](https://ex.com/a(b"],
  ["C11 未闭合围栏正文不丢", "```\nstill body text", "still body text"],
  ["C12 嵌套超子集整段保留", "**粗体**内嵌*斜体*", "**粗体**内嵌*斜体*"],
  ["C13 # 后无空格非 ATX", "#123 文件", "#123 文件"],
  // ---- R1.2 D31：中文相邻强调 / ASCII 边界 / 活动定界符行级守卫 ----
  ["C14 中文相邻粗体 ** 转换", "这是**重点**文字", "这是重点文字"],
  ["C15 中文相邻斜体 * 转换", "这是*重点*文字", "这是重点文字"],
  ["C16 中文相邻粗体 __ 转换", "这是__重点__文字", "这是重点文字"],
  ["C17 中文相邻斜体 _ 转换", "这是_重点_文字", "这是重点文字"],
  ["C18 中文相邻粗体结尾", "中文**粗体**结尾", "中文粗体结尾"],
  ["C19 ASCII 字母相邻仍阻止 **", "foo**bar**baz", "foo**bar**baz"],
  ["C20 ASCII 数字相邻仍阻止 **", "2026**年**计划", "2026**年**计划"],
  ["C21 行级守卫：活动 run 混用 1/2 长度整行保留", "**粗体**和*斜体*", "**粗体**和*斜体*"],
  ["C22 行级守卫：长度 ≥3 活动 run 整行保留", "**a***", "**a***"],
  // ---- R1.2 D32：分隔线先于列表 / 零单元格数据行不是表格 ----
  ["C23 分隔线 - - - 整行保留", "- - -", "- - -"],
  ["C24 分隔线 * * * 整行保留", "* * *", "* * *"],
  ["C25 零单元格数据行 → 不构成表格、原文保留", "| 名称 | 说明 |\n| --- | --- |\n|", "| 名称 | 说明 |\n| --- | --- |\n|"],
  // ---- R1.2 D31 守卫范围：代码段/转义 run 非活动 ----
  ["C26 代码段内定界符不参与守卫", "`**代码**` 和 *斜体*", "**代码** 和 斜体"],
  ["C27 转义开头的 run 非活动、不触发守卫", "\\**不是粗体\\** 和 *真正的斜体*", "\\**不是粗体\\** 和 真正的斜体"],
  // ---- R1.2 D33：表格严格列数，任一不匹配整张候选表格原文保留 ----
  ["C28 表格数据行缺列 → 整表原文保留", "| 名称 | 说明 |\n| --- | --- |\n| 黄金 |", "| 名称 | 说明 |\n| --- | --- |\n| 黄金 |"],
  ["C29 表格数据行多列 → 整表原文保留", "| 名称 | 说明 |\n| --- | --- |\n| 黄金 | 贵金属 | 多余字段 |", "| 名称 | 说明 |\n| --- | --- |\n| 黄金 | 贵金属 | 多余字段 |"],
  ["C30 表格后续数据行不齐 → 整表原文保留", "| 项目 | 数值 |\n| --- | --- |\n| 黄金 | 4200 |\n| 原油 |", "| 项目 | 数值 |\n| --- | --- |\n| 黄金 | 4200 |\n| 原油 |"],
  ["C31 一列表格零单元格数据行 → 不构成表格、原文保留", "| 名称 |\n| --- |\n|", "| 名称 |\n| --- |\n|"]
];
for (const [name, input, expected] of casesC) {
  test(name, () => eq(normalize(input, { stripMarkdown: true }), expected, name));
}

// ============================================================================
// D. 核心回归（非 Markdown 输入逐字符不变）
// ============================================================================
group = "D";
console.log("[D] 核心回归（1 条）");
const inputD =
  "报告要点：\n" +
  "价格从 100-200 元，C++ 和 C# 均可。\n" +
  "a*b*c 是乘积，文件名 #123，见 https://example.com/a-b\n" +
  "x <= y 成立。";
test("D 非 Markdown 长文逐字符不变（stripMarkdown: true）", () =>
  eq(normalize(inputD, { stripMarkdown: true }), inputD, "D 核心回归"));

// ============================================================================
// 附加验收：确定性（第 4 条）、D12 异常（第 5 条）、API 形态
// ============================================================================
group = "E";
console.log("[E] 验收附加（确定性 / D12 / API）");

test("确定性（验收 4）：相同输入与设置始终产生相同结果", () => {
  const all = [...casesA, ...casesB, ...casesC];
  for (const [name, input] of all) {
    for (const md of [false, true]) {
      const r1 = normalize(input, { stripMarkdown: md });
      const r2 = normalize(input, { stripMarkdown: md });
      eq(r2, r1, name + " [md=" + md + "] 两次调用结果不同");
    }
  }
  const d1 = normalize(inputD, { stripMarkdown: true });
  const d2 = normalize(inputD, { stripMarkdown: true });
  eq(d2, d1, "D 核心回归 两次调用结果不同");
});

test("URL 过滤 stripUrls", () => {
  eq(
    normalize("请访问 https://example.com/path?query=1 获取详情。", { stripUrls: true }),
    "请访问 获取详情。",
    "基础 URL 移除"
  );
  eq(
    normalize("访问 www.example.com 或 http://test.org 了解更多。", { stripUrls: true }),
    "访问 或 了解更多。",
    "www 及 http 移除"
  );
});

test("URL 过滤边界：中文/全角标点紧邻不吞正文（U2/U4）", () => {
  eq(
    normalize("请访问https://example.com获取详情", { stripUrls: true }),
    "请访问获取详情",
    "无空格中文紧邻：只删 URL"
  );
  eq(
    normalize("请访问https://example.com。获取详情", { stripUrls: true }),
    "请访问。获取详情",
    "全角句号保留"
  );
  eq(
    normalize("请访问 https://example.com。 获取详情", { stripUrls: true }),
    "请访问。 获取详情",
    "URL 前空格与全角句号之间的清理"
  );
  eq(
    normalize("中文https://example.com/路径中文", { stripUrls: true }),
    "中文路径中文",
    "URL 路径中的中文不再被吞"
  );
  eq(
    normalize("见（https://example.com）。", { stripUrls: true }),
    "见（）。",
    "全角括号保留"
  );
});

test("URL 过滤边界：邮箱/路径/协议前缀不误删（U1/U6）", () => {
  eq(
    normalize("邮件 foo@www.example.com 结尾", { stripUrls: true }),
    "邮件 foo@www.example.com 结尾",
    "邮箱域名不识别为 URL"
  );
  eq(
    normalize("邮件 foo@https://example.com 结尾", { stripUrls: true }),
    "邮件 foo@https://example.com 结尾",
    "邮箱后的 http 不识别"
  );
  eq(
    normalize("xhttp://example.com", { stripUrls: true }),
    "xhttp://example.com",
    "ASCII 字母紧邻的伪协议不识别"
  );
  eq(
    normalize("//example.com", { stripUrls: true }),
    "//example.com",
    "协议相对地址不识别（本期范围外）"
  );
  eq(
    normalize("ftp://example.com", { stripUrls: true }),
    "ftp://example.com",
    "非 http(s)/www 协议不识别"
  );
});

test("URL 过滤边界：成对括号/尾随标点（U3/U4）", () => {
  eq(
    normalize("路径 https://example.com/a_(b) 结束", { stripUrls: true }),
    "路径 结束",
    "成对圆括号属于 URL"
  );
  eq(
    normalize("路径 https://example.com/a(b) 结束", { stripUrls: true }),
    "路径 结束",
    "成对圆括号属于 URL（无下划线）"
  );
  eq(
    normalize("foo(www.example.com)bar", { stripUrls: true }),
    "foo()bar",
    "不配对的右括号是边界，不吞后续正文"
  );
  eq(
    normalize("http://example.com.", { stripUrls: true }),
    ".",
    "尾部英文句点保留"
  );
  eq(
    normalize("http://example.com,", { stripUrls: true }),
    ",",
    "尾部英文逗号保留"
  );
  eq(
    normalize("http://example.com)", { stripUrls: true }),
    ")",
    "尾部不配对右括号保留"
  );
  eq(
    normalize("访问 https://example.com/a(b(c)d)e 结束", { stripUrls: true }),
    "访问 结束",
    "嵌套成对圆括号属于 URL"
  );
  eq(
    normalize("访问 https://example.com/a(b 结束", { stripUrls: true }),
    "访问 (b 结束",
    "未闭合左括号是边界，括号及其后正文保留"
  );
  eq(
    normalize("访问 https://[::1]:8080/a(b)[c] 结束", { stripUrls: true }),
    "访问 结束",
    "IPv6 主机与配对括号/方括号"
  );
});

test("URL 过滤边界：最短主机/无效主机（U2）", () => {
  eq(normalize("https://a", { stripUrls: true }), "", "单字符主机可识别");
  eq(normalize("www.a", { stripUrls: true }), "", "www. 单字符主机可识别");
  eq(normalize("https://", { stripUrls: true }), "https://", "空主机不识别");
  eq(normalize("www.", { stripUrls: true }), "www.", "www. 空主机不识别");
  eq(normalize("https://.com", { stripUrls: true }), "https://.com", "点开头主机不识别");
});

test("URL 过滤不改无 URL 文本（U5 核心回归）", () => {
  eq(
    normalize("空格  两个 保留？", { stripUrls: true }),
    "空格  两个 保留？",
    "无 URL 时连续空格逐字符不变"
  );
  eq(
    normalize("行首  https://example.com", { stripUrls: true }),
    "行首",
    "行尾 URL 删除后不留悬空空格"
  );
  eq(
    normalize("a  https://x  b", { stripUrls: true }),
    "a b",
    "URL 邻接水平空白合并为一个"
  );
});

test("URL 过滤与 Markdown 组合（先 Markdown 后 URL）", () => {
  eq(
    normalize("[链接](https://example.com) 文本", { stripMarkdown: true, stripUrls: true }),
    "链接 文本",
    "Markdown 链接文字保留、目标 URL 删除"
  );
  eq(
    normalize("**粗体** https://example.com", { stripMarkdown: true, stripUrls: true }),
    "粗体",
    "Markdown 强调与 URL 组合"
  );
  eq(
    normalize("# 标题 https://example.com", { stripMarkdown: true, stripUrls: true }),
    "标题",
    "Markdown 标题与 URL 组合"
  );
  eq(
    normalize("`https://example.com`", { stripMarkdown: true, stripUrls: true }),
    "",
    "代码段内 URL 也按 URL 开关删除（组合结果）"
  );
});

test("URL 过滤幂等（相同设置二次调用结果不变）", () => {
  const inputs = [
    "请访问https://example.com获取详情",
    "a  https://x  b",
    "foo(www.example.com)bar",
    "[链接](https://example.com) 文本"
  ];
  for (const input of inputs) {
    const once = normalize(input, { stripMarkdown: true, stripUrls: true });
    const twice = normalize(once, { stripMarkdown: true, stripUrls: true });
    eq(twice, once, "二次调用结果不同：" + input);
  }
});

test("D12-a 非字符串输入一律抛错（验收 5：不返回半净化文本）", () => {
  assert.throws(() => normalize(null, {}), TypeError, "null 应抛 TypeError");
  assert.throws(() => normalize(undefined, {}), TypeError, "undefined 应抛 TypeError");
  assert.throws(() => normalize(123, {}), TypeError, "数字应抛 TypeError");
  assert.throws(() => normalize({}, { stripMarkdown: true }), TypeError, "对象应抛 TypeError");
});

test("D12-b 内部异常向上抛出、异常路径无返回值（验收 5）", () => {
  let returned = false;
  assert.throws(() => {
    const r = normalize("x", {
      get stripMarkdown() { throw new Error("simulated internal failure"); }
    });
    returned = true; // 若执行到这里：异常被吞且返回了值 = 半净化风险
    return r;
  }, /simulated internal failure/, "内部异常必须向上抛出");
  assert.strictEqual(returned, false, "异常路径绝不允许有返回值");
});

test("API 形态：node 导出 + 浏览器全局（第二批接入前提）", () => {
  assert.strictEqual(typeof normalize, "function", "module.exports.normalize 应为函数");
  const code = fs.readFileSync(path.join(__dirname, "../web/js/normalize.js"), "utf8");
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  assert.strictEqual(
    typeof sandbox.window.ClipNormalize.normalize, "function",
    "window.ClipNormalize.normalize 应为函数"
  );
  eq(
    sandbox.window.ClipNormalize.normalize("# x", { stripMarkdown: true }),
    "x",
    "浏览器全局调用结果"
  );
});

// ============================================================================
// 汇总
// ============================================================================
console.log("\n==========================================");
const groups = ["A", "B", "C", "D", "E"];
for (const g of groups) {
  const inG = results.filter((r) => r.group === g);
  const pass = inG.filter((r) => r.ok).length;
  console.log("[" + g + "] " + pass + "/" + inG.length + " PASS");
}
const pass = results.filter((r) => r.ok).length;
console.log("NORMALIZE UNIT TESTS COMPLETED: " + pass + "/" + results.length + " PASS");
if (pass !== results.length) process.exit(1);
