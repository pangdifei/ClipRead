"use strict";
// ============================================================================
// ClipRead Stage 2+ 文本净化纯函数层（第二批第一步：D31 / D32 / D33 修正）
// 设计基准：docs/STAGE-2-PLUS-TEXT-NORMALIZATION-DESIGN.md R1.2（提交 f00f8cc）
//   D3–D5   基础字符白名单净化（固定开启）
//   D6–D10  Markdown 必做子集（stripMarkdown 开关，默认关闭）
//   D7      解析优先级：围栏 → 块级 → 行内
//   D9      保守性三铁则：无法确认结构 → 原文保留，不猜测、不删除
//   D11     同步、纯函数、确定性（无异步 → 无竞态）
//   D12     异常向上抛出，绝不返回半净化文本（由调用方拒绝输入、保留旧文本）
//   D31     强调：仅 ASCII 字母/数字紧邻阻止；汉字/全角标点相邻不阻止；
//           行级守卫只统计活动 run（代码段外、run 首字符未转义）
//   D32     分隔线先于列表标记；零单元格数据行不构成表格数据行
//   D33     表格：表头/分隔行/全部数据行列数一致，否则整表原文保留
// 零第三方依赖；不引用、不修改任何产品入口（四入口接入属第二批第二步）。
// ============================================================================
(function (root) {

  // 定界符紧邻判定（D31）：仅 ASCII 字母/数字阻止识别——
  //   a*b*c / foo**bar**baz / 2026**年**计划 → 原文保留；
  //   紧邻汉字、全角标点不阻止（这是**重点**文字 → 这是重点文字）。
  function isAsciiAlnum(ch) {
    var c = ch.charCodeAt(0);
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  }

  // index 处字符是否被反斜杠转义（奇数个前导反斜杠；偶数个不转义，D31）
  function isEscaped(text, index) {
    var n = 0;
    for (var i = index - 1; i >= 0 && text.charAt(i) === "\\"; i--) n++;
    return n % 2 === 1;
  }

  // ---------------------------------------------------------------- 阶段二 A
  // 基础字符白名单净化（D3–D5：只动明确列出的问题字符；不做 NFKC）
  function basicClean(text) {
    var t = text;
    t = t.replace(/^\uFEFF+/, "");                // UTF-8 BOM（开头）
    t = t.replace(/[\u2028\u2029]/g, "\n");       // 行/段分隔符 → 换行
    t = t.replace(/\r\n/g, "\n");                 // CRLF → LF
    t = t.replace(/\r/g, "\n");                   // 孤立 CR → LF
    t = t.replace(/[\u200B\u200C\u2060]/g, "");   // 零宽删除（U+200D 保留）
    t = t.replace(/\u00A0/g, " ");                // NBSP → 空格
    // 其余 C0/C1 控制字符清除（\t \n \r 除外；此时 \r 已归一为 \n）
    t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
    return t;
  }

  // ------------------------------------------------------------- 行内元素 ---

  // 反引号代码段切分：成对同长反引号 → 代码段（字面保留、去反引号）；
  // 找不到等长配对 → 整段反引号按字面保留（保守，D9-2）
  function splitCodeSpans(line) {
    var parts = [], buf = "", i = 0;
    while (i < line.length) {
      if (line.charAt(i) === "`" && !isEscaped(line, i)) {
        var runLen = 1;
        while (line.charAt(i + runLen) === "`") runLen++;
        var j = i + runLen, found = -1;
        while (j < line.length) {
          if (line.charAt(j) === "`") {
            var l2 = 1;
            while (line.charAt(j + l2) === "`") l2++;
            if (l2 === runLen) { found = j; break; }
            j += l2;
          } else j++;
        }
        if (found !== -1) {
          if (buf) { parts.push({ code: false, t: buf }); buf = ""; }
          parts.push({ code: true, t: line.slice(i + runLen, found) });
          i = found + runLen;
          continue;
        }
        buf += line.slice(i, i + runLen); // 未配对 → 字面保留
        i += runLen;
        continue;
      }
      buf += line.charAt(i);
      i++;
    }
    if (buf) parts.push({ code: false, t: buf });
    return parts;
  }

  // 链接 [文字](目标)：目标按平衡括号扫描；扫不到配对 → 整段原文保留（C10）。
  // 图片 ![描述](URL) 前有 ! → 跳过，整段原文保留（D23）。
  function linkPass(text) {
    var out = "", i = 0;
    while (i < text.length) {
      var c = text.charAt(i);
      if (c === "[" && !isEscaped(text, i) && text.charAt(i - 1) !== "!") {
        var depth = 1, j = i + 1;
        while (j < text.length && depth > 0) {
          if (text.charAt(j) === "[") depth++;
          else if (text.charAt(j) === "]") depth--;
          if (depth > 0) j++;
        }
        if (depth === 0 && text.charAt(j) === "]" && text.charAt(j + 1) === "(") {
          var d = 1, k = j + 2, end = -1;
          while (k < text.length) {
            var cc = text.charAt(k);
            if (cc === "(") d++;
            else if (cc === ")") {
              d--;
              if (d === 0) { end = k; break; }
            }
            k++;
          }
          if (end !== -1) {
            out += text.slice(i + 1, j); // 保留链接文字
            i = end + 1;
            continue;
          }
        }
      }
      out += c;
      i++;
    }
    return out;
  }

  // 活动定界符 run 扫描（D31）：只对「真正进入强调解析的文本」调用
  // （已排除代码段、已做链接替换）。run = 同字符（* 或 _）极大连续串；
  // run 首字符被反斜杠转义（奇数前导 \）→ 整个 run 非活动、字面保留；
  // 活动 run：长度 ≥3 记 unsafe；长度 2 计 two；长度 1 计 one。
  function scanActiveRuns(text, counts) {
    var i = 0;
    while (i < text.length) {
      var c = text.charAt(i);
      if (c === "*" || c === "_") {
        var len = 1;
        while (text.charAt(i + len) === c) len++;
        if (!isEscaped(text, i)) {
          if (len >= 3) counts.unsafe = true;
          else if (len === 2) counts.two++;
          else counts.one++;
        }
        i += len;
      } else i++;
    }
  }

  // 从 from 起找闭定界符：同字符、活动 run、长度恰为 n（D31/D32：不同长度不配对）。
  // 闭定界符右侧紧邻 ASCII 字母/数字 → 本开定界符整体放弃（不向后继续找，防错配）。
  function findEmClose(text, from, ch, n) {
    var j = from;
    while (j < text.length) {
      if (text.charAt(j) === ch) {
        var runLen = 1;
        while (text.charAt(j + runLen) === ch) runLen++;
        if (!isEscaped(text, j)) { // 转义开头的 run 非活动 → 跳过
          if (runLen >= n) {
            if (runLen !== n) return null; // 长度不一致 → 放弃本开定界符（保守）
            var after = j + runLen;
            if (after >= text.length || !isAsciiAlnum(text.charAt(after))) {
              return { start: j, len: runLen };
            }
            return null;
          }
        }
        j += runLen;
      } else j++;
    }
    return null;
  }

  // 单轮定界符扫描（活动 run 长恰为 n）：
  //   转义开头的 run → 整个 run 非活动、字面保留（不拆出未转义字符，D31）
  //   开定界符左侧紧邻 ASCII 字母/数字 → 不识别（a*b*c 原样，C3）
  //   识别不到完整结构 → 原文保留（D9-2/3）
  function emRunPass(text, ch, n) {
    var out = "", i = 0;
    while (i < text.length) {
      if (text.charAt(i) === ch) {
        var runLen = 1;
        while (text.charAt(i + runLen) === ch) runLen++;
        if (isEscaped(text, i)) { // 非活动 run（转义开头）→ 原样保留
          out += text.slice(i, i + runLen);
          i += runLen;
          continue;
        }
        if (runLen === n && (i === 0 || !isAsciiAlnum(text.charAt(i - 1)))) {
          var close = findEmClose(text, i + runLen, ch, n);
          if (close) {
            out += text.slice(i + runLen, close.start);
            i = close.start + close.len;
            continue;
          }
        }
        out += text.slice(i, i + runLen);
        i += runLen;
        continue;
      }
      out += text.charAt(i);
      i++;
    }
    return out;
  }

  // 守卫通过后按活动 run 长度执行对应轮次（守卫保证一行内只有一种活动 run 长度）
  function emphasisPass(text, counts) {
    if (counts.two > 0) {
      text = emRunPass(text, "*", 2); // 粗体 **
      text = emRunPass(text, "_", 2); // 粗体 __
    } else if (counts.one > 0) {
      text = emRunPass(text, "*", 1); // 斜体 *
      text = emRunPass(text, "_", 1); // 斜体 _
    }
    return text;
  }

  // 行内处理：代码段 → 链接 → 行级守卫 → 强调（代码内容不参与后续识别，D7）
  function inlinePass(line) {
    if (/^(?: {4,}|\t)/.test(line)) return line; // 缩进代码块整行字面保留（D7）
    var parts = splitCodeSpans(line);
    var segs = [], i;
    for (i = 0; i < parts.length; i++) {
      if (!parts[i].code) segs.push(linkPass(parts[i].t)); // 真正进入强调解析的文本
    }
    // D31 行级守卫：只统计活动 run（代码段外；run 首字符未转义）
    var counts = { one: 0, two: 0, unsafe: false };
    for (i = 0; i < segs.length; i++) scanActiveRuns(segs[i], counts);
    var allowEmphasis = !counts.unsafe && !(counts.one > 0 && counts.two > 0);
    var out = "", si = 0;
    for (i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.code) { out += p.t; continue; }
      var linked = segs[si++];
      out += allowEmphasis ? emphasisPass(linked, counts) : linked;
    }
    return out;
  }

  // ------------------------------------------------------------- 块级元素 ---

  // 代码围栏开栏：``` / ~~~（≤3 空格缩进；反引号 info 不含 `）
  function fenceOpen(line) {
    var m = /^ {0,3}(`{3,})([^`]*)$/.exec(line);
    if (m) return { ch: "`", len: m[1].length };
    m = /^ {0,3}(~{3,})/.exec(line);
    if (m) return { ch: "~", len: m[1].length };
    return null;
  }

  function isFenceClose(line, open) {
    var m = open.ch === "`"
      ? /^ {0,3}(`{3,})[ \t]*$/.exec(line)
      : /^ {0,3}(~{3,})[ \t]*$/.exec(line);
    return !!m && m[1].length >= open.len;
  }

  // 表格行分列：未转义 | 分列；行内代码中的 | 不分列；\| 还原为字面 |；
  // 首尾竖线为结构伪影（GFM），剔除
  function splitRow(line) {
    var cells = [], buf = "", inCode = false;
    for (var i = 0; i < line.length; i++) {
      var c = line.charAt(i);
      if (c === "\\" && i + 1 < line.length) {
        buf += c + line.charAt(i + 1);
        i++;
        continue;
      }
      if (c === "`") { inCode = !inCode; buf += c; continue; }
      if (c === "|" && !inCode) { cells.push(buf); buf = ""; continue; }
      buf += c;
    }
    cells.push(buf);
    var head = line.replace(/^[ \t]+/, "");
    if (head.charAt(0) === "|") cells.shift();
    var tail = line.replace(/[ \t]+$/, "");
    if (tail.charAt(tail.length - 1) === "|" && !isEscaped(tail, tail.length - 1)) {
      cells.pop();
    }
    return cells.map(function (s) {
      return s.replace(/^[ \t]+|[ \t]+$/g, "");
    });
  }

  function isDelimiterRow(line) {
    var cells = splitRow(line);
    if (cells.length === 0) return false;
    for (var i = 0; i < cells.length; i++) {
      if (!/^:?-{2,}:?$/.test(cells[i])) return false;
    }
    return true;
  }

  // 表格候选解析（D10 + D33）：表头行 + 分隔行 + ≥1 数据行，且表头、分隔行、
  // 所有候选数据行列数必须一致；先完整扫描全部候选数据行，再决定是否转换。
  // 任一条件不满足（含零单元格数据行，D32）→ 返回 null：不视为表格，
  // 按普通文本逐行处理，禁止部分转换与 Math.min 式截断。
  function parseTable(lines, i) {
    if (i + 2 >= lines.length) return null;
    var headerLine = lines[i], delimLine = lines[i + 1];
    if (headerLine.indexOf("|") === -1 || delimLine.indexOf("|") === -1) return null;
    if (!isDelimiterRow(delimLine)) return null;
    var header = splitRow(headerLine);
    if (header.length !== splitRow(delimLine).length) return null;
    var rows = [], j = i + 2;
    while (j < lines.length && lines[j].trim() !== "" && lines[j].indexOf("|") !== -1) {
      if (lines[j].trim() === "|") return null; // D32：零单元格数据行显式排除，整表原文保留
      rows.push(splitRow(lines[j]));
      j++;
    }
    if (rows.length === 0) return null;
    for (var r = 0; r < rows.length; r++) {
      if (rows[r].length !== header.length) return null; // D33：列数不一致 → 整表原文保留
    }
    return { header: header, rows: rows, end: j };
  }

  function cleanCell(cell) {
    return inlinePass(cell.replace(/\\\|/g, "|"));
  }

  // ATX 标题：# 后必须为空白或行尾（"#123 文件" 非标题，原样保留，C13）
  function stripAtx(line) {
    var m = /^( {0,3})(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m) return null;
    var rest = m[3] === undefined ? "" : m[3];
    rest = rest.replace(/[ \t]+#+$/, ""); // 可选闭合 ###
    return rest.replace(/[ \t]+$/, "");
  }

  // 列表标记：`- ` / `* ` / `+ ` / `1. `（标记后必须有空白）
  function stripList(line) {
    var m = /^( {0,3})(?:[-*+]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(line);
    if (!m) return null;
    return m[1] + m[3];
  }

  // 主题分隔线（D32）：`- - -` / `* * *` / `___` 等（≤3 空格缩进）→ 整行原文保留，
  // 识别优先于列表标记（否则 `- - -` 会被剥成 `- -`）
  function isThematicBreak(line) {
    return /^ {0,3}(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/.test(line);
  }

  // 非保护空行移除：块级元素之间以单 \n 连接（§9.1 输出约定）
  function joinBlocks(blocks) {
    var kept = [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (b.p || b.t.trim() !== "") kept.push(b.t);
    }
    return kept.join("\n");
  }

  // --------------------------------------------------- 阶段二 B 总管线（D7）---
  function stripMarkdown(text) {
    var lines = text.split("\n");
    var blocks = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];

      // 1. 代码围栏优先：围栏行丢弃、内容字面保留；
      //    未闭合 → 内容到文本末尾，正文不丢（D9-1）
      var open = fenceOpen(line);
      if (open) {
        var j = i + 1;
        while (j < lines.length && !isFenceClose(lines[j], open)) j++;
        for (var k = i + 1; k < j; k++) blocks.push({ t: lines[k], p: true });
        i = j < lines.length ? j + 1 : j;
        continue;
      }

      // 2. 表格 → 逐行朗读文本（D10 + D33：先完整扫描候选数据行并验证列数一致）
      var table = parseTable(lines, i);
      if (table) {
        for (var r = 0; r < table.rows.length; r++) {
          var parts = [];
          for (var c = 0; c < table.header.length; c++) { // 列数已严格一致，无截断
            parts.push(cleanCell(table.header[c]) + "：" + cleanCell(table.rows[r][c]));
          }
          blocks.push({ t: parts.join("，") + "。", p: false });
        }
        i = table.end;
        continue;
      }

      // 3. 主题分隔线先于列表标记（D32）：整行原文保留
      if (isThematicBreak(line)) {
        blocks.push({ t: line, p: false });
        i++;
        continue;
      }

      // 4. 块级标记（ATX 标题 / 列表）→ 5. 行内元素
      var stripped = stripAtx(line);
      if (stripped === null) stripped = stripList(line);
      if (stripped === null) stripped = line;
      blocks.push({ t: inlinePass(stripped), p: false });
      i++;
    }
    return joinBlocks(blocks);
  }

  // ------------------------------------------------------------- 步骤二：URL 过滤（stripUrls）---
  // 识别 https?:// 或 www. 开头的 URL 并安全移除，不误删普通文本点号斜杠
  function stripUrls(text) {
    if (!text) return "";
    // URL 正则：匹配 http(s):// 或 www. 开头，至空白字符或常见边界结尾
    // 同时兼顾周围标点保护
    var urlRegex = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+[^\s`!()\[\]{};:'\".,<>?«»“”‘’]/gi;
    return text.replace(urlRegex, "").replace(/[ \t]{2,}/g, " ");
  }

  // ------------------------------------------------------------- 对外入口 ---
  // normalize(text, opts) → string（同步纯函数，D11）
  //   opts.stripMarkdown：Markdown 子集开关（默认关闭）
  //   opts.stripUrls：URL 过滤开关（默认关闭）
  //   失败语义（D12）：任何异常一律向上抛出 —— 由调用方拒绝本次输入、
  //   保留旧文本；本函数在任何路径下都不会返回部分（半净化）结果。
  function normalize(text, opts) {
    if (typeof text !== "string") {
      throw new TypeError("ClipNormalize.normalize: text must be a string");
    }
    opts = opts || {};
    try {
      var out = basicClean(text);
      if (opts.stripMarkdown) out = stripMarkdown(out);
      if (opts.stripUrls) out = stripUrls(out);
      return out;
    } catch (err) {
      throw err;
    }
  }

  var api = { normalize: normalize };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ClipNormalize = api;

})(typeof window !== "undefined" ? window : null);
