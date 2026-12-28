// SPDX-License-Identifier: GPL-3.0-only
// The editor's document → Markdown. A block that is as it was read is written back
// as it was read, byte for byte; only a block that was edited or added is written
// afresh, in the file's own style.
import { parseMarkdown, blockKey } from "./parse.js";

const MARK_ORDER = ["link", "strong", "em", "strike"];
const byOrder = (a, b) => MARK_ORDER.indexOf(a.type.name) - MARK_ORDER.indexOf(b.type.name);

function escapeText(text) {
  return text
    .replace(/\\(?=[!-\/:-@\[-`{-~])/g, "\\\\")
    .replace(/[*`]/g, "\\$&")
    .replace(/(^|[^\p{L}\p{N}])_|_(?=[^\p{L}\p{N}]|$)/gu, (all, before) => (before === undefined ? "\\_" : before + "\\_"))
    .replace(/\[(?=[^\]]*\](?:\(|\[|:))|!\[/g, (all) => (all === "![" ? "!\\[" : "\\["))
    .replace(/<(?=[A-Za-z\/!?])/g, "\\<")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "&amp;")
    .replace(/~~/g, "\\~~");
}

// A line of a paragraph must not read as the start of some other block.
function escapeLineStart(line) {
  line = line.replace(/^[ \t]+/, "");
  if (/^#{1,6}(\s|$)/.test(line) || /^>/.test(line) || /^[-+](\s|$)/.test(line)) return "\\" + line;
  if (/^(-{3,}|_{3,}|=+)\s*$/.test(line)) return "\\" + line;
  return line.replace(/^(\d+)([.)])(\s|$)/, "$1\\$2$3");
}

const codeSpan = (text) => {
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((run) => run.length));
  const ticks = "`".repeat(longest + 1);
  const pad = longest && (text.startsWith("`") || text.endsWith("`")) ? " " : "";
  return ticks + pad + text + pad + ticks;
};

const target = (href, title) => {
  const address = /[\s()<>]/.test(href) ? "<" + href.replace(/[<>]/g, encodeURIComponent) + ">" : href;
  return title ? `${address} "${title.replace(/"/g, '\\"')}"` : address;
};

// May this address stand bare in the text and still be read as a link?
function bare(href, text, before) {
  const same = text === href || "mailto:" + text === href || "http://" + text === href;
  if (!same || !/^(https?:\/\/|www\.)\S+$/.test(text)) return same && /^mailto:/.test(href) && /^\S+@\S+\.\w+$/.test(text) ? "bare" : null;
  if (/[?!.,:*_~)'"]$/.test(text) || /[<>]/.test(text)) return /[<>\s]/.test(href) ? null : "angle";
  return before === "" || /[\s(*_~]$/.test(before) ? "bare" : "angle";
}

const OPEN = "\uE000", SHUT = "\uE001";

class Writer {
  constructor(source, options = {}) {
    this.source = source || { items: new WeakMap(), itemKeys: new Map(), style: { bullet: "-", delim: ".", fence: "```" } };
    this.reuse = options.reuse !== false;
  }

  inline(parent, { oneLine = false, cell = false } = {}) {
    let out = "", open = [], pending = "";
    const close = (keep) => { while (open.length > keep) out += open.pop().close; };
    const nodes = [];
    parent.forEach((node) => nodes.push(node));
    nodes.forEach((node, index) => {
      const code = node.marks.find((m) => m.type.name === "code");
      const marks = node.marks.filter((m) => m !== code).sort(byOrder);
      let lead = "", core, trail = "";
      if (node.isText) {
        const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.text);
        if (code) core = codeSpan(node.text);
        else { lead = parts[1]; trail = parts[3]; core = parts[2]; }
        if (!code && core === "") { pending += node.text; return; }
      }
      let keep = 0;
      while (keep < open.length && keep < marks.length && open[keep].mark.eq(marks[keep])) keep++;
      close(keep);
      out += pending + lead; pending = "";
      for (const mark of marks.slice(keep)) {
        const name = mark.type.name;
        if (name === "link") {
          const next = nodes[index + 1];
          const alone = node.isText && !code && !(next && mark.isInSet(next.marks));
          const form = alone ? bare(mark.attrs.href, node.text.trim(), out) : null;
          if (form === "bare") open.push({ mark, close: "", plain: true });
          else if (form === "angle") { out += "<"; open.push({ mark, close: ">", plain: true }); }
          else { out += "["; open.push({ mark, close: `](${target(mark.attrs.href, mark.attrs.title)})` }); }
        } else {
          const sign = name === "strong" ? "**" : name === "em" ? "*" : "~~";
          out += OPEN + sign + SHUT; open.push({ mark, close: OPEN + sign + SHUT });
        }
      }
      const plain = open.some((o) => o.plain);
      switch (node.type.name) {
        case "text": {
          let text = code || plain ? core : escapeText(core);
          if (cell) text = text.replace(/\|/g, "\\|");
          out += text; pending = trail;
          break;
        }
        case "hard_break": {
          const markup = node.attrs.markup ?? (this.source.breaks ? "" : "  ");
          if (oneLine || cell) out += index < nodes.length - 1 ? (cell ? "<br>" : " ") : "";
          else out += markup.startsWith("<") ? markup : markup + "\n";
          break;
        }
        case "soft_break": out += oneLine || cell ? " " : "\n"; break;
        case "image": out += `![${node.attrs.alt.replace(/[\[\]]/g, "\\$&")}](${target(node.attrs.src, node.attrs.title)})`; break;
        case "raw_inline": out += node.attrs.text; break;
        default: out += node.textContent;
      }
    });
    close(0);
    // An escaped asterisk touching a real delimiter is read wrongly by some
    // parsers (marked among them): there it is written as a character reference.
    const star = (run) => run.replace(/\\\*/g, "&#42;");
    return (out + pending)
      .replace(new RegExp(`(?:\\\\\\*)+(?=${OPEN})`, "g"), star)
      .replace(new RegExp(`(?<=${SHUT})(?:\\\\\\*)+`, "g"), star)
      .replace(new RegExp(`[${OPEN}${SHUT}]`, "g"), "");
  }

  paragraph(node) {
    return this.inline(node).split("\n").map(escapeLineStart).join("\n");
  }

  block(node) {
    switch (node.type.name) {
      case "paragraph": return this.paragraph(node);
      case "heading": return "#".repeat(node.attrs.level) + " " + this.inline(node, { oneLine: true }).trim();
      case "blockquote": {
        const inner = this.blocks(node, "\n\n");
        return inner.split("\n").map((line) => (line ? "> " + line : ">")).join("\n");
      }
      case "code_block": return this.code(node);
      case "bullet_list":
      case "ordered_list": return this.list(node);
      case "horizontal_rule": return node.attrs.markup || "---";
      case "raw_block": return node.attrs.text;
      case "table": return this.table(node);
      default: return node.textContent;
    }
  }

  blocks(parent, between) {
    const out = [];
    parent.forEach((child) => {
      if (child.type.name === "paragraph" && child.childCount === 0) return;
      out.push(this.block(child));
    });
    return out.join(between);
  }

  code(node) {
    const text = node.textContent;
    if (node.attrs.fence === "indent" && !node.attrs.lang && text.trim()) {
      return text.split("\n").map((line) => (line ? "    " + line : "")).join("\n");
    }
    const sign = (node.attrs.fence && node.attrs.fence !== "indent" ? node.attrs.fence : this.source.style.fence)[0];
    const longest = Math.max(2, ...(text.match(new RegExp(`^\\s*${sign === "`" ? "`" : "~"}{3,}`, "gm")) || []).map((run) => run.trim().length));
    const fence = sign.repeat(longest + 1);
    return fence + node.attrs.lang + "\n" + text + (text ? "\n" : "") + fence;
  }

  list(node, fresh = !this.reuse) {
    const ordered = node.type.name === "ordered_list";
    const delim = node.attrs.delim || this.source.style.delim;
    const bullet = node.attrs.marker || this.source.style.bullet;
    let out = "", reused = false;
    node.forEach((item, _, i) => {
      const marker = ordered ? `${node.attrs.start + i}${delim}` : bullet;
      const raw = fresh ? null : this.itemRaw(item);
      const last = i === node.childCount - 1;
      if (raw != null) {
        reused = true;
        out += remark(raw, marker, ordered) + (last ? "" : /\n[ \t]*\n$/.test(raw) ? "\n\n" : "\n");
      } else {
        out += this.item(item, marker, node.attrs.tight) + (last ? "" : node.attrs.tight ? "\n" : "\n\n");
      }
    });
    // An item given back as it was read must still mean the same in its new place.
    if (reused && !sameAfterReading(out, node, this.source)) return this.list(node, true);
    return out;
  }

  itemRaw(item) {
    const exact = this.source.items.get(item);
    if (exact != null) return exact;
    const like = (this.source.itemKeys.get(blockKey(item)) || []).find((entry) => entry.node.eq(item));
    return like ? like.raw : null;
  }

  item(item, marker, tight) {
    const box = { open: "[ ] ", done: "[x] ", ready: "[!] ", doing: "[/] ", testing: "[?] ", later: "[>] ", someday: "[~] ", obsolete: "[-] " }[item.attrs.task] || "";
    const pad = " ".repeat(marker.length + 1);
    let out = "", last = null;
    item.forEach((child) => {
      if (child.type.name === "paragraph" && child.childCount === 0 && last) return;
      const text = this.block(child);
      if (last) {
        const close = tight && (child.type.name.endsWith("_list") || (child.type.name === "code_block" && child.attrs.fence !== "indent"));
        out += close && last.type.name === "paragraph" ? "\n" : "\n\n";
      }
      out += text;
      last = child;
    });
    const lines = out.split("\n");
    // (an item with no words yet has no space after its sign; the spaces that end a
    // line with words are a line break, and stay)
    return (lines[0] ? marker + " " + box + lines[0] : (marker + " " + box).replace(/[ \t]+$/, "")) +
      lines.slice(1).map((line) => "\n" + (line ? pad + line : "")).join("");
  }

  table(node) {
    const rows = [];
    node.forEach((row) => {
      const cells = [];
      row.forEach((cell) => cells.push(this.inline(cell, { cell: true }).trim()));
      rows.push(cells);
    });
    const columns = Math.max(...rows.map((row) => row.length));
    const aligns = [];
    node.firstChild.forEach((cell) => aligns.push(cell.attrs.align));
    const size = (text) => [...text].length;
    const widest = Array.from({ length: columns }, (_, c) => Math.max(3, ...rows.map((row) => size(row[c] || ""))));
    const pad = widest.every((w) => w <= 48);
    const fit = (text, c) => (pad ? text + " ".repeat(Math.max(0, widest[c] - size(text))) : text);
    const line = (cells) => "| " + Array.from({ length: columns }, (_, c) => fit(cells[c] || "", c)).join(" | ") + " |";
    const rule = Array.from({ length: columns }, (_, c) => {
      const dashes = "-".repeat(Math.max(1, (pad ? widest[c] : 3) - (aligns[c] === "center" ? 2 : aligns[c] ? 1 : 0)));
      return aligns[c] === "center" ? `:${dashes}:` : aligns[c] === "left" ? `:${dashes}` : aligns[c] === "right" ? `${dashes}:` : dashes;
    });
    return [line(rows[0]), "| " + rule.join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
  }
}

// An item's text as it was read, under the marker it has now.
function remark(raw, marker, ordered) {
  raw = raw.replace(/\n+$/, "");
  const had = (ordered ? /^\d+[.)]/ : /^[-+*]/).exec(raw);
  if (!had) return raw;
  const lines = (marker + raw.slice(had[0].length)).split("\n");
  const delta = marker.length - had[0].length;
  if (!delta) return lines.join("\n");
  return [lines[0], ...lines.slice(1).map((line) => {
    if (!line.trim()) return line;
    return delta > 0 ? " ".repeat(delta) + line : line.replace(new RegExp(`^ {1,${-delta}}`), "");
  })].join("\n");
}

function sameAfterReading(markdown, node, source) {
  try {
    const { doc } = parseMarkdown(markdown, { breaks: source.breaks, without: source.without });
    return doc.childCount === 1 && doc.firstChild.eq(node);
  } catch { return false; }
}

/** One block, written afresh (no reuse of what was read). For copying, and for tests. */
export function blockMarkdown(node, source, options) {
  return new Writer(source, options).block(node);
}

/**
 * A copied selection as Markdown: a run of blocks, or part of one line, which keeps
 * its emphasis and the targets of its links.
 */
export function fragmentMarkdown(fragment, source) {
  const writer = new Writer(source, { reuse: false });
  if (fragment.firstChild && !fragment.firstChild.isBlock) return writer.inline(fragment);
  const out = [];
  fragment.forEach((node) => out.push(writer.block(node)));
  return out.join("\n\n");
}

/**
 * The line a slice lies within, when it is part of one line (or the whole of one) and
 * no more: the paragraph, heading, code block or cell itself. Null for more than that.
 */
export function lineOf(slice) {
  let content = slice.content, depth = 0;
  while (content.childCount === 1 && depth < slice.openStart && depth < slice.openEnd) {
    const node = content.firstChild;
    if (node.isTextblock) return node;
    content = node.content;
    depth++;
  }
  return null;
}

/**
 * A copied selection as Markdown. What lies within one line is its words, with their
 * emphasis and the targets of their links, wherever the line is: in a list item, a
 * quote, a heading; within a code block, the code as it was typed. More than a line
 * is blocks, each with its marker.
 */
export function sliceMarkdown(slice, source) {
  const line = lineOf(slice);
  if (!line) return fragmentMarkdown(slice.content, source);
  return line.type.spec.code ? line.textContent : new Writer(source, { reuse: false }).inline(line.content);
}

const endBlank = (text) => (text.endsWith("\n\n") ? text : text.endsWith("\n") ? text + "\n" : text + "\n\n");

/**
 * The whole document. Returns `{text, source}`: `source` describes `text` the way
 * the reader would, so the next writing gives the same bytes again.
 */
export function serializeDoc(doc, source) {
  const writer = new Writer(source);
  const used = new Set();
  const chunks = [];
  let last = null;
  doc.forEach((node) => {
    let was = source.blocks.get(node);
    if (!was) was = (source.blockKeys.get(blockKey(node)) || []).find((entry) => !used.has(entry) && entry.node.eq(node));
    if (was && used.has(was)) was = null;
    if (was) used.add(was);
    if (!was && node.type.name === "paragraph" && node.childCount === 0) return;
    // a block that is again what it once was (an edit undone after a save) is
    // written the way it was first read, in the place it has now
    const once = was ? null : (source.once?.get(blockKey(node)) || []).find((entry) => entry.node.eq(node));
    const chunk = { node, text: was ? was.raw : once ? once.raw.replace(/\n*$/, "\n") : writer.block(node) + "\n", was };
    if (last && (!was || !last.was || was.index !== last.was.index + 1)) last.text = endBlank(last.text);
    chunks.push(chunk);
    last = chunk;
  });
  // The end of the file is as it was only if its last block is where it was.
  if (last && !(last.was && last.was.index === source.count - 1)) last.text = last.text.replace(/\n*$/, "\n");

  let text = (chunks.length && chunks[0].was && chunks[0].was.index === 0 ? source.prefix : "") + chunks.map((c) => c.text).join("");
  const next = {
    ...source,
    prefix: chunks.length && chunks[0].was && chunks[0].was.index === 0 ? source.prefix : "",
    count: chunks.length, blocks: new WeakMap(), blockKeys: new Map(),
    once: source.once || source.blockKeys,
  };
  chunks.forEach((chunk, index) => {
    const entry = { node: chunk.node, raw: chunk.text, index };
    next.blocks.set(chunk.node, entry);
    const key = blockKey(chunk.node);
    (next.blockKeys.get(key) || next.blockKeys.set(key, []).get(key)).push(entry);
  });
  if (source.crlf) text = text.replace(/\n/g, "\r\n");
  if (source.bom) text = "\uFEFF" + text;
  return { text, source: next };
}
