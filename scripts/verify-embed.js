// Verify app/host/web_embed.hpp round-trips byte-exact against app/web sources.
"use strict";
const fs = require("fs");
const path = require("path");
const repo = path.join(__dirname, "..");
const hdr = fs.readFileSync(path.join(repo, "app/host/web_embed.hpp"), "utf8");
const map = {
  kIndexHtml: "app/web/index.html",
  kCssApp: "app/web/css/app.css",
  kJsRpc: "app/web/js/rpc.js",
  kJsReader: "app/web/js/reader.js",
  kJsApp: "app/web/js/app.js",
  kJsNormalize: "app/web/js/normalize.js",
};
let allOk = true;
for (const [name, file] of Object.entries(map)) {
  const decl = "static const char " + name + "[] =";
  const start = hdr.indexOf(decl);
  if (start < 0) { console.log("MISSING " + name); allOk = false; continue; }
  // declaration ends at the terminator line "  ;" (chunk content itself may contain ';')
  const end = hdr.indexOf("\n  ;", start);
  if (end < 0) { console.log("NO TERMINATOR " + name); allOk = false; continue; }
  const body = hdr.slice(start + decl.length, end);
  // every chunk is one complete single-line literal:  "...."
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
  const orig = [...fs.readFileSync(path.join(repo, file))];
  const ok = Buffer.from(out).equals(Buffer.from(orig));
  console.log((ok ? "OK   " : "DIFF ") + name + " embedded=" + out.length + " orig=" + orig.length);
  if (!ok) allOk = false;
}
console.log(allOk ? "ROUNDTRIP ALL OK" : "ROUNDTRIP FAILED");
process.exit(allOk ? 0 : 1);
