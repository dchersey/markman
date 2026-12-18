// SPDX-License-Identifier: GPL-3.0-only
// Puts the source of each library bundled into editor.js under vendor/editor/, as
// Markman's rule for bundled code asks (vendor/README.md): the pinned npm release,
// its checksum checked against the lockfile and recorded in vendor/provenance.json,
// and every licence gathered into one file that ships with the app.
// Run from the repository root:  node editor/vendor.mjs   (needs network, and tar)
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const lock = JSON.parse(readFileSync(join(root, "editor/package-lock.json"), "utf8"));
const wanted = Object.keys(JSON.parse(readFileSync(join(root, "editor/package.json"), "utf8")).dependencies)
  .filter((name) => name !== "marked"); // marked has its own snapshot, and is not in the bundle
const out = join(root, "vendor/editor");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const provenance = JSON.parse(readFileSync(join(root, "vendor/provenance.json"), "utf8"));
provenance.artifacts = provenance.artifacts.filter((entry) => !entry.artifact.startsWith("vendor/editor/"));
const today = new Date().toISOString().slice(0, 10);
let licences = "Licences of the libraries bundled in editor.js (Markman's Markdown editor).\nTheir sources are in vendor/editor/ of the Markman repository.\n";

for (const name of wanted.sort()) {
  const entry = lock.packages["node_modules/" + name];
  const response = await fetch(entry.resolved);
  if (!response.ok) throw new Error(`${name}: ${response.status} from ${entry.resolved}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const [algorithm, expected] = entry.integrity.split("-");
  if (createHash(algorithm).update(bytes).digest("base64") !== expected) throw new Error(`${name}: the download does not match the lockfile`);

  const work = mkdtempSync(join(tmpdir(), "markman-vendor-"));
  writeFileSync(join(work, "package.tgz"), bytes);
  execFileSync("tar", ["-xzf", join(work, "package.tgz"), "-C", work]);
  const from = join(work, "package"), to = join(out, `${name}-${entry.version}`);
  mkdirSync(to, { recursive: true });
  // the licence, the manifest, and the source as its authors wrote it
  for (const file of readdirSync(from)) {
    const keep = ["LICENSE", "package.json", "README.md"].includes(file) || file === "src" ||
      (!existsSync(join(from, "src")) && /^index\.js$/.test(file)) ||
      (!existsSync(join(from, "src")) && !existsSync(join(from, "index.js")) && file === "dist");
    if (keep) cpSync(join(from, file), join(to, file), { recursive: true, filter: (path) => !/\.(cjs|d\.c?ts|map)$/.test(path) });
  }
  rmSync(work, { recursive: true, force: true });

  provenance.artifacts.push({
    artifact: `vendor/editor/${name}-${entry.version}`,
    url: entry.resolved,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    retrieved: today,
  });
  licences += `\n${"=".repeat(78)}\n${name} ${entry.version}\n${"=".repeat(78)}\n\n${readFileSync(join(to, "LICENSE"), "utf8").trim()}\n`;
  console.log(`${name} ${entry.version}`);
}

writeFileSync(join(root, "vendor/provenance.json"), JSON.stringify(provenance, null, 2) + "\n");
writeFileSync(join(root, "Sources/Markman/Resources/editor-LICENSES"), licences);
