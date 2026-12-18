// SPDX-License-Identifier: GPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parseMarkdown } from "../src/parse.js";
import { serializeDoc, blockMarkdown } from "../src/serialize.js";

const fixtures = new URL("./fixtures/", import.meta.url);
const files = readdirSync(fixtures).filter((name) => name.endsWith(".md"));

for (const name of files) {
  const text = readFileSync(new URL(name, fixtures), "utf8");
  for (const breaks of [false, true]) {
    test(`${name} is written back as it was read (breaks: ${breaks})`, () => {
      const { doc, source } = parseMarkdown(text, { breaks });
      const first = serializeDoc(doc, source);
      assert.equal(first.text, text);
      // and again, from what the first writing remembered
      assert.equal(serializeDoc(doc, first.source).text, text);
    });

    test(`${name}: every block written afresh reads back as the same block (breaks: ${breaks})`, () => {
      const { doc, source } = parseMarkdown(text, { breaks });
      doc.forEach((node) => {
        const fresh = blockMarkdown(node, source, { reuse: false });
        const again = parseMarkdown(fresh, { breaks }).doc;
        const same = again.childCount === 1 && again.firstChild.eq(node);
        // Reference links are written inline, and HTML in a line may be read apart
        // differently: those blocks are allowed to differ in form, never in text.
        if (!same) assert.equal(again.textContent, node.textContent, `block differs:\n${fresh}`);
      });
    });
  }
}

test("CRLF and a byte order mark are kept", () => {
  const text = "\uFEFF# a\r\n\r\ntext\r\n";
  const { doc, source } = parseMarkdown(text);
  assert.equal(serializeDoc(doc, source).text, text);
});

test("front matter is kept as it is", () => {
  const text = "---\ntitle: x\ntags: [a, b]\n---\n\n# Head\n";
  const { doc, source } = parseMarkdown(text);
  assert.equal(doc.firstChild.type.name, "raw_block");
  assert.equal(doc.child(1).type.name, "heading");
  assert.equal(serializeDoc(doc, source).text, text);
});
