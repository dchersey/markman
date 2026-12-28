// SPDX-License-Identifier: GPL-3.0-only
// What happens as you type: Markdown written out by hand still works, and a web
// address becomes a link.
import { Plugin } from "prosemirror-state";
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { wrapRangeInList } from "prosemirror-schema-list";
import { schema } from "./schema.js";

const n = schema.nodes, m = schema.marks;

// `**bold**`, `*italic*`, `` `code` ``, `~~struck~~`: the closing sign makes the mark.
function markRule(pattern, type) {
  return new InputRule(pattern, (state, match, start, end) => {
    const whole = match[1], inner = match[2];
    const from = start + (match[0].length - whole.length);
    const marks = state.doc.resolve(from).marks().filter((mark) => mark.type !== type);
    if (type !== m.code && marks.some((mark) => mark.type === m.code)) return null;
    return state.tr.replaceWith(from, end, schema.text(inner, [...marks, type.create()])).removeStoredMark(type);
  }, { inCodeMark: false });
}

// `[ ] ` at the start of a line makes it a to-do (in a list it is already in, or a new one).
const todoRule = new InputRule(/^\[([ xX>~!/?-]?)\]\s$/, (state, match, start, end) => {
  const task = { "-": "obsolete", ">": "later", "~": "someday", "!": "ready", "/": "doing", "?": "testing" }[match[1]] || (/x/i.test(match[1]) ? "done" : "open");
  const tr = state.tr.delete(start, end);
  const $at = tr.doc.resolve(start);
  let depth = $at.depth;
  while (depth > 0 && $at.node(depth).type !== n.list_item) depth--;
  // an item's own line gets the box; a line under it becomes a to-do of its own, under it
  if (depth > 0 && $at.index(depth) === 0 && $at.depth === depth + 1) {
    return tr.setNodeMarkup($at.before(depth), null, { ...$at.node(depth).attrs, task });
  }
  const range = $at.blockRange();
  if (!range || !wrapRangeInList(tr, range, n.bullet_list)) return null;
  const $in = tr.doc.resolve(tr.mapping.map(start));
  for (let d = $in.depth; d > 0; d--) {
    if ($in.node(d).type === n.list_item) return tr.setNodeMarkup($in.before(d), null, { task });
  }
  return tr;
});

/** The rules for Markdown typed by hand; `without` as the editor's option ("todo" leaves `[ ] ` as typed). */
export const typingFor = (without = []) => inputRules({
  rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, n.heading, (match) => ({ level: match[1].length })),
    wrappingInputRule(/^\s*>\s$/, n.blockquote),
    wrappingInputRule(/^\s*([-+*])\s$/, n.bullet_list),
    wrappingInputRule(/^(\d+)[.)]\s$/, n.ordered_list, (match) => ({ start: +match[1] }),
      (match, node) => node.childCount + node.attrs.start === +match[1]),
    textblockTypeInputRule(/^```([\w+#.-]*)\s$/, n.code_block, (match) => ({ lang: match[1] || "" })),
    ...(without.includes("todo") ? [] : [todoRule]),
    markRule(/(?:^|[^*])(\*\*([^*\s](?:[^*]*[^*\s])?)\*\*)$/, m.strong),
    markRule(/(?:^|[^*\w])(\*([^*\s](?:[^*]*[^*\s])?)\*)$/, m.em),
    markRule(/(?:^|[^\w_])(_([^_\s](?:[^_]*[^_\s])?)_)$/, m.em),
    markRule(/(`([^`]+)`)$/, m.code),
    markRule(/(~~([^~\s](?:[^~]*[^~\s])?)~~)$/, m.strike),
  ],
});

export const typing = typingFor();

export const ADDRESS = /(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)\]'"]/g;
const hrefOf = (text) => (/^www\./i.test(text) ? "http://" + text : text);

/**
 * A web address in the text is a link, once the caret has left its end. And a link
 * whose words are themselves an address points at that address.
 */
export const autolink = new Plugin({
  appendTransaction(transactions, _old, state) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    const blocks = new Map();
    for (const tr of transactions) {
      tr.mapping.maps.forEach((map, index) => {
        map.forEach((_a, _b, start, end) => {
          const later = tr.mapping.slice(index + 1);
          let from = later.map(start, -1), to = later.map(end, 1);
          for (const other of transactions.slice(transactions.indexOf(tr) + 1)) { from = other.mapping.map(from, -1); to = other.mapping.map(to, 1); }
          from = Math.max(0, Math.min(from, state.doc.content.size)); to = Math.max(from, Math.min(to, state.doc.content.size));
          state.doc.nodesBetween(from, to, (node, pos) => {
            if (node.isTextblock) { if (!node.type.spec.code) blocks.set(pos, node); return false; }
            return true;
          });
        });
      });
    }
    if (!blocks.size) return null;
    const head = state.selection.empty ? state.selection.head : -1;
    const tr = state.tr;
    blocks.forEach((block, pos) => {
      block.forEach((child, offset) => {
        if (!child.isText || m.code.isInSet(child.marks)) return;
        const base = pos + 1 + offset, link = m.link.isInSet(child.marks);
        if (link) {
          // only when the whole link is this one piece of text
          const before = block.childBefore(offset).node, after = block.maybeChild(block.childBefore(offset + child.nodeSize).index + 1);
          const alone = !(offset > 0 && before && link.isInSet(before.marks)) && !(after && after !== child && link.isInSet(after.marks));
          ADDRESS.lastIndex = 0;
          const whole = ADDRESS.exec(child.text);
          if (alone && whole && whole[0] === child.text && hrefOf(child.text) !== link.attrs.href && link.attrs.href.replace(/^mailto:/, "") !== child.text) {
            tr.removeMark(base, base + child.nodeSize, m.link).addMark(base, base + child.nodeSize, m.link.create({ href: hrefOf(child.text) }));
          }
          return;
        }
        ADDRESS.lastIndex = 0;
        for (let found; (found = ADDRESS.exec(child.text)); ) {
          const from = base + found.index, to = from + found[0].length;
          // still being typed: the caret is in, or at the end of, the run of
          // characters the address is part of
          const rest = /^\S*/.exec(child.text.slice(found.index))[0].length;
          if (head >= from && head <= from + rest) continue;
          if (found.index > 0 && /[\w@/]/.test(child.text[found.index - 1])) continue;
          tr.addMark(from, to, m.link.create({ href: hrefOf(found[0]) }));
        }
      });
    });
    return tr.steps.length ? tr : null;
  },
});
