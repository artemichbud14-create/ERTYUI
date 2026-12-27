"use strict";
/* Extract inline <script> blocks (without src) from index.html and verify
 * they parse. Uses `new vm.Script(...)` — compiles only, never executes. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const file = path.join(__dirname, "..", "index.html");
const html = fs.readFileSync(file, "utf8");
const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let match;
let count = 0;
while ((match = re.exec(html)) !== null) {
  count++;
  try {
    new vm.Script(match[1], { filename: "index.html#inline-" + count });
  } catch (err) {
    console.error("Inline script #" + count + " in index.html does not parse: " + err.message);
    process.exit(1);
  }
}
if (count === 0) {
  console.error("No inline scripts found in index.html");
  process.exit(1);
}
console.log("OK: " + count + " inline script(s) in index.html parse cleanly");
