// SPDX-License-Identifier: GPL-3.0-only
// Builds the editor into the two files Markman ships (and other programs can copy).
// The Swift build does not run this: the built files are committed.
import { build } from "esbuild";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const out = new URL("../Sources/Markman/Resources/", import.meta.url);
await build({
  entryPoints: [new URL("./src/index.js", import.meta.url).pathname],
  bundle: true, format: "iife", globalName: "MarkdownEditor", target: "es2022",
  minify: true, legalComments: "none",
  // also reachable when this file is itself bundled into another program's script
  footer: { js: "globalThis.MarkdownEditor = MarkdownEditor;" },
  alias: { marked: new URL("./src/marked-global.js", import.meta.url).pathname },
  banner: { js: "// SPDX-License-Identifier: GPL-3.0-only\n// Markman's Markdown editor (editor/ in the Markman repository), bundled with marked and ProseMirror (MIT). See THIRD_PARTY_NOTICES.md." },
  outfile: new URL("editor.js", out).pathname,
});
copyFileSync(new URL("./src/editor.css", import.meta.url), new URL("editor.css", out));
const size = readFileSync(new URL("editor.js", out)).length;
console.log(`editor.js ${(size / 1024).toFixed(0)} KB`);
