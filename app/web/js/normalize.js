"use strict";
// ============================================================================
// ClipRead Stage 2+ 文本净化纯函数层（第一批：仅净化器本身，不接入任何入口）
// 设计稿：docs/STAGE-2-PLUS-TEXT-NORMALIZATION-DESIGN.md（R1.1）
//   D3–D5   基础字符白名单净化（固定开启）
//   D6–D10  Markdown 必做子集（stripMarkdown 开关，默认关闭）
//   D7      解析优先级：围栏 → 块级 → 行内
//   D9      保守性三铁则：无法确认结构 → 原文保留，不猜测、不删除
//   D11     同步、纯函数、确定性（无异步 → 无竞态）
//   D12     异常向上抛出，绝不返回半净化文本（由调用方拒绝输入、保留旧文本）
// 零第三方依赖；不引用、不修改任何产品入口（接入属第二批）。
// ============================================================================
(function (root) {

  // 定界符紧邻判定 = Unicode 字母或数字（含 CJK）：
  //   a*b*c               → 两侧紧邻字母 → 不构成强调，原样保留（§9.1 C3）
  //   **粗体**内嵌*斜体*   → 闭/开定界符紧邻汉字 → 整段保留（§9.1 C12）
  // 按 D9-2/D9-3 取保守方向：紧邻汉字的强调本期不转换（宁可原文保留）。
  var ALNUM = /[\p{L}\p{N}]/u;

  function isAlnum(ch) {
    return ALNUM.test(ch);
  }

  // index 处字符是否被反斜杠转义（奇数个前导反斜杠）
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

  // 从 from 起找闭定界符（同字符、run 长 ≥ n）。
  // 闭定界符右侧紧邻字母/数字 → 本开定界符整体放弃（不向后继续找，防错配）。
  function findEmClose(text, from, ch, n) {
    var j = from;
    while (j < text.length) {
      if (text.charAt(j) === ch && !isEscaped(text, j)) {
        var runLen = 1;
        while (text.charAt(j + runLen) === ch) runLen++;
        if (runLen >= n) {
          var after = j + runLen;
          if (after >= text.length || !isAlnum(text.charAt(after))) {
            return { start: j, len: runLen };
          }
          return null;
        }
        j += runLen;
      } else j++;
    }
    return null;
  }

  // 单轮定界符扫描（run 长恰为 n）：
  //   开定界符左侧紧邻字母/数字 → 不识别（a*b*c 原样，C3）
  //   识别不到完整结构 → 原文保留（D9-2/3）
  function emRunPass(text, ch, n) {
    var out = "", i = 0;
    while (i < text.length) {
      if (text.charAt(i) === ch && !isEscaped(text, i)) {
        var runLen = 1;
        while (text.charAt(i + runLen) === ch) runLen++;
        if (runLen === n && (i === 0 || !isAlnum(text.charAt(i - 1)))) {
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

  function emphasisPass(text) {
    text = emRunPass(text, "*", 2); // 粗体 **
    text = emRunPass(text, "_", 2); // 粗体 __
    text = emRunPass(text, "*", 1); // 斜体 *
    text = emRunPass(text, "_", 1); // 斜体 _
    return text;
  }

  // 行内处理：代码段 → 链接 → 强调（代码内容不参与后续识别，D7）
  function inlinePass(line) {
    if (/^(?: {4,}|\t)/.test(line)) return line; // 缩进代码块整行字面保留（D7）
    var parts = splitCodeSpans(line), out = "";
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      out += p.code ? p.t : emphasisPass(linkPass(p.t));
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

  // 表格识别：表头行 + 分隔行 + ≥1 数据行，三者缺一或列数不齐 → 普通文本（D10）
  function isTableStart(lines, i) {
    if (i + 2 >= lines.length) return false;
    var header = lines[i], delim = lines[i + 1], first = lines[i + 2];
    if (header.indexOf("|") === -1 || delim.indexOf("|") === -1) return false;
    if (!isDelimiterRow(delim)) return false;
    if (splitRow(header).length !== splitRow(delim).length) return false;
    if (first.trim() === "" || first.indexOf("|") === -1) return false;
    return true;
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

      // 2. 表格 → 逐行朗读文本（D10；超出 GFM 子集不进入本分支）
      if (isTableStart(lines, i)) {
        var header = splitRow(lines[i]);
        i += 2;
        while (i < lines.length && lines[i].trim() !== "" && lines[i].indexOf("|") !== -1) {
          var row = splitRow(lines[i]);
          var parts = [];
          for (var c = 0; c < header.length && c < row.length; c++) {
            parts.push(cleanCell(header[c]) + "：" + cleanCell(row[c]));
          }
          blocks.push({ t: parts.join("，") + "。", p: false });
          i++;
        }
        continue;
      }

      // 3. 块级标记（ATX 标题 / 列表）→ 4. 行内元素
      var stripped = stripAtx(line);
      if (stripped === null) stripped = stripList(line);
      if (stripped === null) stripped = line;
      blocks.push({ t: inlinePass(stripped), p: false });
      i++;
    }
    return joinBlocks(blocks);
  }

  // ------------------------------------------------------------- 对外入口 ---
  // normalize(text, opts) → string（同步纯函数，D11）
  //   opts.stripMarkdown：Markdown 子集开关（默认关闭）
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
      return out;
    } catch (err) {
      throw err;
    }
  }

  var api = { normalize: normalize };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ClipNormalize = api;

})(typeof window !== "undefined" ? window : null);
