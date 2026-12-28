// SPDX-License-Identifier: GPL-3.0-only
// The document the editor works on: what Markdown can say, and nothing else.
import { Schema } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";

/** An address a link or picture may carry: no scheme, or one known to be harmless. */
export function safeUrl(url) {
  // read as a browser reads it: tabs and line ends dropped wherever they are, and
  // control characters and spaces at the ends ("java\tscript:" is "javascript:")
  const read = String(url || "").replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(read);
  return !scheme || ["http", "https", "mailto", "tel", "markman-local"].includes(scheme[1].toLowerCase());
}

const tables = tableNodes({
  tableGroup: "block",
  cellContent: "inline*",
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => dom.getAttribute("data-align") || null,
      setDOMAttr: (value, attrs) => { if (value) attrs["data-align"] = value; },
    },
  },
});

const nodes = {
  doc: { content: "block+" },

  paragraph: {
    content: "inline*", group: "block",
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },

  heading: {
    attrs: { level: { default: 2, validate: (level) => { if (![1, 2, 3, 4, 5, 6].includes(level)) throw new RangeError("heading level"); } } },
    content: "inline*", group: "block", defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: "h" + level, attrs: { level } })),
    toDOM: (node) => ["h" + ([1, 2, 3, 4, 5, 6].includes(node.attrs.level) ? node.attrs.level : 6), 0],
  },

  blockquote: {
    content: "block+", group: "block", defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },

  // fence: "```", "~~~", "indent" (four spaces), or null for the file's usual one
  code_block: {
    attrs: { lang: { default: "" }, fence: { default: null } },
    content: "text*", marks: "", group: "block", code: true, defining: true,
    parseDOM: [{
      tag: "pre", preserveWhitespace: "full",
      getAttrs: (dom) => ({ lang: (/language-(\S+)/.exec(dom.firstElementChild?.className || "") || [])[1] || "" }),
    }],
    toDOM: (node) => ["pre", node.attrs.lang ? { "data-lang": node.attrs.lang } : {}, ["code", 0]],
  },

  // marker: "-", "*", "+", or null for the file's usual one
  bullet_list: {
    attrs: { marker: { default: null }, tight: { default: true } },
    content: "list_item+", group: "block",
    parseDOM: [{ tag: "ul" }],
    toDOM: (node) => ["ul", node.attrs.tight ? { "data-tight": "" } : {}, 0],
  },

  ordered_list: {
    attrs: { start: { default: 1 }, delim: { default: null }, tight: { default: true } },
    content: "list_item+", group: "block",
    parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ start: dom.hasAttribute("start") ? +dom.getAttribute("start") : 1 }) }],
    toDOM: (node) => ["ol", { ...(node.attrs.start === 1 ? {} : { start: node.attrs.start }), ...(node.attrs.tight ? { "data-tight": "" } : {}) }, 0],
  },

  // task: null (a plain item), "open", "done", "ready" ([!]), "doing" ([/]), "testing" ([?]),
  // "later" ([>]), "someday" ([~]) or "obsolete" ([-])
  list_item: {
    attrs: { task: { default: null } },
    content: "paragraph block*", defining: true,
    parseDOM: [{
      tag: "li",
      getAttrs: (dom) => {
        const task = dom.getAttribute("data-task");
        if (task) return { task };
        const box = dom.querySelector(":scope > input[type=checkbox], :scope > p > input[type=checkbox]");
        return { task: box ? (box.checked ? "done" : "open") : null };
      },
    }],
    toDOM: (node) => ["li", node.attrs.task ? { "data-task": node.attrs.task } : {}, 0],
  },

  horizontal_rule: {
    attrs: { markup: { default: null } },
    group: "block",
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },

  // Markdown the editor has no node for: kept as written, shown, not edited.
  raw_block: {
    attrs: { text: { default: "" }, kind: { default: "html" } },
    group: "block", atom: true, selectable: true,
    toDOM: (node) => ["pre", { class: "md-raw", "data-kind": node.attrs.kind }, node.attrs.text],
  },

  ...tables,

  text: { group: "inline" },

  image: {
    attrs: { src: {}, alt: { default: "" }, title: { default: null } },
    inline: true, group: "inline", atom: true, draggable: true,
    parseDOM: [{
      tag: "img[src]",
      getAttrs: (dom) => ({ src: dom.getAttribute("data-src") || dom.getAttribute("src"), alt: dom.getAttribute("alt") || "", title: dom.getAttribute("title") }),
    }],
    toDOM: (node) => ["img", { src: safeUrl(node.attrs.src) ? node.attrs.src : "", alt: node.attrs.alt, title: node.attrs.title }],
  },

  // markup: what ends the line in the file ("  ", "\\", "<br>", or "" where every newline breaks)
  hard_break: {
    attrs: { markup: { default: null } },
    inline: true, group: "inline", selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },

  // A newline inside a paragraph that Markdown reads as a space.
  soft_break: {
    inline: true, group: "inline", selectable: false,
    toDOM: () => ["span", { class: "md-soft" }, " "],
  },

  // HTML written inside a line: kept as written.
  raw_inline: {
    attrs: { text: { default: "" } },
    inline: true, group: "inline", atom: true,
    toDOM: (node) => ["span", { class: "md-raw-inline" }, node.attrs.text],
  },
};

// The table sits in a scrolling frame, so a wide one does not widen the page.
nodes.table = { ...nodes.table, toDOM: () => ["div", { class: "table-scroll" }, ["table", ["tbody", 0]]] };

const marks = {
  link: {
    attrs: { href: {}, title: { default: null } },
    inclusive: false,
    parseDOM: [{ tag: "a[href]", getAttrs: (dom) => ({ href: dom.getAttribute("href"), title: dom.getAttribute("title") }) }],
    toDOM: (mark) => ["a", { ...(safeUrl(mark.attrs.href) ? { href: mark.attrs.href } : {}), title: mark.attrs.title, rel: "noopener noreferrer" }, 0],
  },
  strong: {
    parseDOM: [{ tag: "strong" }, { tag: "b", getAttrs: (dom) => dom.style.fontWeight !== "normal" && null }],
    toDOM: () => ["strong", 0],
  },
  em: {
    parseDOM: [{ tag: "em" }, { tag: "i" }],
    toDOM: () => ["em", 0],
  },
  strike: {
    parseDOM: [{ tag: "del" }, { tag: "s" }],
    toDOM: () => ["del", 0],
  },
  code: {
    excludes: "strong em strike",
    parseDOM: [{ tag: "code" }],
    toDOM: () => ["code", 0],
  },
};

export const schema = new Schema({ nodes, marks });
