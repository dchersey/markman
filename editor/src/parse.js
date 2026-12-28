// SPDX-License-Identifier: GPL-3.0-only
// Markdown → the editor's document, remembering for each top-level block (and each
// list item) the exact text it was read from, so that what is not edited can be
// written back as it was.
import { marked } from "marked";
import { schema } from "./schema.js";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[name.toLowerCase()] ?? all;
  });
}

export const blockKey = (node) => node.type.name + ":" + node.childCount + ":" + node.textContent.slice(0, 80);

// A to-do's box, as the words it is written with.
const boxText = (token) => ({ type: "text", raw: token.raw, text: token.raw });

/**
 * `{doc, source}`. `source` is what the writer needs to give untouched blocks
 * back exactly: see serialize.js. `options.without` names what the document is
 * not to have ("todo", "table"): what is written as one is read as its words.
 */
export function parseMarkdown(text, options = {}) {
  const breaks = !!options.breaks;
  const without = [...(options.without || [])];
  const bom = text.startsWith("\uFEFF");
  if (bom) text = text.slice(1);
  const crlf = /\r\n/.test(text);
  if (crlf) text = text.replace(/\r\n/g, "\n");

  const source = {
    bom, crlf, breaks, without, prefix: "", count: 0,
    blocks: new WeakMap(), items: new WeakMap(), blockKeys: new Map(), itemKeys: new Map(),
    style: { bullet: "-", delim: ".", fence: "```" },
  };
  const nodes = [];
  const remember = (node, raw) => {
    const entry = { node, raw, index: source.count++ };
    source.blocks.set(node, entry);
    const key = blockKey(node);
    (source.blockKeys.get(key) || source.blockKeys.set(key, []).get(key)).push(entry);
    nodes.push(node);
  };
  const trailing = (raw) => {
    if (!nodes.length) source.prefix += raw;
    else source.blocks.get(nodes[nodes.length - 1]).raw += raw;
  };

  // Front matter is not Markdown: it is kept as it is.
  const front = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  if (front && /^---[ \t]*\n[\s\S]*?:/.test(front[0])) {
    remember(schema.nodes.raw_block.create({ text: front[0].replace(/\n+$/, ""), kind: "front" }), front[0]);
    text = text.slice(front[0].length);
  }

  const counts = { "-": 0, "*": 0, "+": 0, ".": 0, ")": 0, "```": 0, "~~~": 0 };
  const reader = new Reader(source, breaks, counts, without);
  for (const token of marked.lexer(text, { gfm: true, breaks })) {
    if (token.type === "space") { trailing(token.raw); continue; }
    const node = reader.block(token);
    if (node) remember(node, token.raw); else trailing(token.raw);
  }
  const most = (...keys) => keys.reduce((best, key) => (counts[key] > counts[best] ? key : best));
  source.style = { bullet: most("-", "*", "+"), delim: most(".", ")"), fence: most("```", "~~~") };

  if (!nodes.length) nodes.push(schema.nodes.paragraph.create());
  return { doc: schema.nodes.doc.create(null, nodes), source };
}

// Markdown does not keep the spaces a block's text begins or ends with, nor a line
// break that ends it.
function trimmed(nodes) {
  const isBreak = (node) => node && (node.type.name === "hard_break" || node.type.name === "soft_break");
  while (isBreak(nodes[nodes.length - 1])) nodes.pop();
  while (isBreak(nodes[0])) nodes.shift();
  const edge = (index, pattern) => {
    const node = nodes[index];
    if (!node || !node.isText || node.marks.some((m) => m.type.name === "code")) return;
    const text = node.text.replace(pattern, "");
    if (text === node.text) return;
    if (text) nodes[index] = node.withText(text); else nodes.splice(index, 1);
  };
  edge(0, /^[ \t]+/);
  edge(nodes.length - 1, /[ \t]+$/);
  return nodes;
}

class Reader {
  constructor(source, breaks, counts, without = []) {
    this.source = source; this.breaks = breaks; this.counts = counts;
    this.noTodo = without.includes("todo"); this.noTable = without.includes("table");
  }

  blocks(tokens) {
    const out = [];
    for (const token of tokens) {
      if (token.type === "space") continue;
      const node = this.block(token);
      if (node) out.push(node);
    }
    return out;
  }

  block(token) {
    const n = schema.nodes;
    switch (token.type) {
      case "paragraph":
      case "text":
        return n.paragraph.create(null, trimmed(this.inline(token.tokens || [{ type: "text", raw: token.raw, text: token.text }])));
      case "heading":
        return n.heading.create({ level: token.depth }, trimmed(this.inline(token.tokens || [])));
      case "code": {
        const fence = token.codeBlockStyle === "indented" ? "indent" : token.raw.startsWith("~~~") ? "~~~" : "```";
        if (fence !== "indent") this.counts[fence]++;
        return n.code_block.create({ lang: token.lang || "", fence }, token.text ? schema.text(token.text) : null);
      }
      case "blockquote": {
        const inner = this.blocks(token.tokens || []);
        return n.blockquote.create(null, inner.length ? inner : [n.paragraph.create()]);
      }
      case "list": return this.list(token);
      case "hr": return n.horizontal_rule.create({ markup: token.raw.trim() });
      case "table":
        // (no tables here: the lines are a paragraph, pipes and all)
        if (this.noTable) {
          const raw = token.raw.replace(/\n+$/, "");
          return n.paragraph.create(null, trimmed(this.inline(marked.Lexer.lexInline(raw, { gfm: true, breaks: this.breaks }))));
        }
        return this.table(token);
      case "html": return n.raw_block.create({ text: token.raw.replace(/\n+$/, ""), kind: "html" });
      case "def": return n.raw_block.create({ text: token.raw.replace(/\n+$/, ""), kind: "def" });
      default:
        return token.raw.trim() ? n.raw_block.create({ text: token.raw.replace(/\n+$/, ""), kind: "other" }) : null;
    }
  }

  list(token) {
    const n = schema.nodes;
    const first = /^\s*(?:([-+*])|\d+([.)]))/.exec(token.raw) || [];
    if (first[1]) this.counts[first[1]]++;
    if (first[2]) this.counts[first[2]]++;
    const items = token.items.map((item) => this.noTodo ? this.plainItem(item) : this.item(item));
    // A list is spaced out when its items are written with an empty line between
    // them. (One whose items only hold more than a line each is not: it is written
    // back as closely as it was.)
    const tight = !token.items.slice(0, -1).some((item) => /\n[ \t]*\n$/.test(item.raw));
    return token.ordered
      ? n.ordered_list.create({ start: token.start === "" ? 1 : +token.start, delim: first[2] || ".", tight }, items)
      : n.bullet_list.create({ marker: first[1] || "-", tight }, items);
  }

  // An item where there are no to-dos: a box written at its start is words.
  plainItem(item) {
    let tokens = item.tokens.filter((t) => t.type !== "space");
    const [first, next] = tokens;
    if (first && first.type === "checkbox") {
      const worded = next && (next.type === "text" || next.type === "paragraph");
      const rest = worded ? next.tokens || [{ type: "text", raw: next.raw, text: next.text }] : [];
      const joined = { type: "text", raw: first.raw + (worded ? next.raw : ""), text: first.raw + (worded ? next.text : ""), tokens: [boxText(first), ...rest] };
      tokens = [worded ? { ...next, ...joined, type: next.type } : joined, ...tokens.slice(worded ? 2 : 1)];
    } else if (first && first.type === "paragraph" && first.tokens && first.tokens[0] && first.tokens[0].type === "checkbox") {
      tokens = [{ ...first, tokens: [boxText(first.tokens[0]), ...first.tokens.slice(1)] }, ...tokens.slice(1)];
    }
    return this.itemNode(item, null, tokens);
  }

  item(item) {
    let tokens = item.tokens.filter((t) => t.type !== "space" && t.type !== "checkbox");
    let task = item.task ? (item.checked ? "done" : "open") : null;
    // (in a list with empty lines between its items, the lexer leaves the box inside
    // the item's paragraph: it is the item's, not a part of its words)
    if (task && tokens[0] && tokens[0].type === "paragraph" && tokens[0].tokens && tokens[0].tokens[0] && tokens[0].tokens[0].type === "checkbox") {
      const box = tokens[0].tokens[0].raw || "";
      const rest = (tokens[0].text || "").startsWith(box) ? tokens[0].text.slice(box.length) : tokens[0].text;
      tokens = [{ ...tokens[0], text: rest, tokens: tokens[0].tokens.slice(1) }, ...tokens.slice(1)];
    }
    // "[!]" is ready to be done, "[/]" is being done, "[?]" is being tested, "[>]" is put
    // off for later, "[~]" for some day, "[-]" was dropped: Markdown's own lexer knows
    // only [ ] and [x]
    if (!task && tokens[0] && (tokens[0].type === "text" || tokens[0].type === "paragraph")) {
      const dropped = /^\[([->~!/?])\][ \t]+/.exec(tokens[0].text || "");
      if (dropped) {
        task = { "-": "obsolete", ">": "later", "~": "someday", "!": "ready", "/": "doing", "?": "testing" }[dropped[1]];
        const rest = tokens[0].text.slice(dropped[0].length);
        tokens = [{ ...tokens[0], raw: rest, text: rest, tokens: marked.Lexer.lexInline(rest, { gfm: true, breaks: this.breaks }) }, ...tokens.slice(1)];
      }
    }
    return this.itemNode(item, task, tokens);
  }

  itemNode(item, task, tokens) {
    const n = schema.nodes;
    let inner = this.blocks(tokens);
    if (!inner.length || inner[0].type !== n.paragraph) inner = [n.paragraph.create(), ...inner];
    const node = n.list_item.create({ task }, inner);
    this.source.items.set(node, item.raw);
    const key = blockKey(node);
    (this.source.itemKeys.get(key) || this.source.itemKeys.set(key, []).get(key)).push({ node, raw: item.raw });
    return node;
  }

  table(token) {
    const n = schema.nodes;
    const cell = (type, c, i) => type.create({ align: token.align[i] || null }, trimmed(this.inline(c.tokens || [])));
    const rows = [n.table_row.create(null, token.header.map((c, i) => cell(n.table_header, c, i)))];
    for (const row of token.rows) {
      const cells = token.header.map((_, i) => (row[i] ? cell(n.table_cell, row[i], i) : n.table_cell.create({ align: token.align[i] || null })));
      rows.push(n.table_row.create(null, cells));
    }
    return n.table.create(null, rows);
  }

  inline(tokens, marks = []) {
    const n = schema.nodes, m = schema.marks, out = [];
    const text = (value, with_ = marks) => { if (value) out.push(schema.text(value, with_)); };
    for (const token of tokens) {
      switch (token.type) {
        case "text":
          if (token.tokens && token.tokens.length) { out.push(...this.inline(token.tokens, marks)); break; }
          (token.escaped ? token.text : decode(token.raw ?? token.text)).split("\n").forEach((piece, i) => {
            if (i) out.push(this.breaks ? n.hard_break.create({ markup: "" }, null, marks) : n.soft_break.create(null, null, marks));
            text(i ? piece.replace(/^[ \t]+/, "") : piece);
          });
          break;
        case "escape": text(token.text); break;
        case "strong": out.push(...this.inline(token.tokens, m.strong.create().addToSet(marks))); break;
        case "em": out.push(...this.inline(token.tokens, m.em.create().addToSet(marks))); break;
        case "del": out.push(...this.inline(token.tokens, m.strike.create().addToSet(marks))); break;
        case "codespan": text(token.text, m.code.create().addToSet(marks.filter((x) => x.type === m.link))); break;
        case "br": {
          const markup = token.raw.replace(/\n$/, "");
          out.push(n.hard_break.create({ markup: markup.trim() === "" ? (markup ? "  " : "") : markup }, null, marks));
          break;
        }
        case "link":
          out.push(...this.inline(token.tokens || [], m.link.create({ href: token.href, title: token.title || null }).addToSet(marks)));
          break;
        case "image":
          out.push(n.image.create({ src: token.href, alt: token.text || "", title: token.title || null }, null, marks));
          break;
        case "html":
          if (/^<br\s*\/?>$/i.test(token.raw.trim())) out.push(n.hard_break.create({ markup: token.raw.trim() }, null, marks));
          else out.push(n.raw_inline.create({ text: token.raw }, null, marks));
          break;
        default:
          text(token.raw || "");
      }
    }
    return out;
  }
}
