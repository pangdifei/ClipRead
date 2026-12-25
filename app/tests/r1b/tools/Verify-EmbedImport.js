// Verify the embedded kJsImport literal byte-exactly against app/web/js/import.js.
// Usage: node Verify-EmbedImport.js <repo-or-worktree-root>
"use strict";
const fs = require("fs");
const path = require("path");

const repo = process.argv[2];
if (!repo) {
  console.error("usage: node Verify-EmbedImport.js <repo-root>");
  process.exit(2);
}
const hdrPath = path.join(repo, "app/host/web_embed.hpp");
const srcPath = path.join(repo, "app/web/js/import.js");
const hdr = fs.readFileSync(hdrPath, "utf8");
const decl = "static const char kJsImport[] =";
const start = hdr.indexOf(decl);
if (start < 0) {
  console.error("kJsImport declaration missing");
  process.exit(1);
}
const end = hdr.indexOf("\n  ;", start);
if (end < 0) {
  console.error("kJsImport terminator missing");
  process.exit(1);
}
const body = hdr.slice(start + decl.length, end);
const lits = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join("");
const out = [];
for (let i = 0; i < lits.length; i++) {
  const c = lits[i];
  if (c === "\\") {
    const o = lits.substr(i + 1, 3);
    if (/^[0-7]{3}$/.test(o)) { out.push(parseInt(o, 8)); i += 3; }
    else if (lits[i + 1] === '"') { out.push(34); i++; }
    else { out.push(92); i++; }
  } else out.push(c.charCodeAt(0));
}
const orig = [...fs.readFileSync(srcPath)];
const match = Buffer.from(out).equals(Buffer.from(orig));
console.log("kJsImport embedded=" + out.length + " orig=" + orig.length + " match=" + match);
process.exit(match ? 0 : 1);
