// SPDX-License-Identifier: GPL-3.0-only
// The editor: Markdown in, the styled document to edit, Markdown out.
import { AllSelection, EditorState, NodeSelection, Plugin, Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { Fragment, Slice } from "prosemirror-model";
import { baseKeymap, chainCommands } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { history, redo, undo } from "prosemirror-history";
import { undoInputRule } from "prosemirror-inputrules";
import { gapCursor } from "prosemirror-gapcursor";
import { tableEditing } from "prosemirror-tables";
import { schema, safeUrl } from "./schema.js";
import { parseMarkdown } from "./parse.js";
import { lineOf, serializeDoc, sliceMarkdown } from "./serialize.js";
import { autolink, typingFor } from "./typing.js";
import * as commands from "./commands.js";
import { corrections, learnFrom, readCorrections, textBefore, withLearned } from "./correct.js";

export { schema, parseMarkdown, serializeDoc, commands };
export * as correct from "./correct.js";

// the clipboard type that carries a copied selection back into this editor
const SLICE = "application/x-markdown-editor-slice";

// What an editor of this page last put on the clipboard, `{ text, slice }`, for as
// long as nothing else can have changed it: another program may copy while the window
// is not in front, and so may the rest of the page.
let copied = null;
// The selection that was copied by being made (`copyOnSelect`): where it is, the text
// it put on the clipboard, and what the clipboard held before it.
let picked = null;
// what a copy is to put on the clipboard in place of the selection
let handing = null;
const watched = new WeakSet();
const watch = (page) => {
  if (watched.has(page)) return;
  watched.add(page);
  const forget = () => { copied = null; picked = null; };
  if (page.defaultView) page.defaultView.addEventListener("blur", forget);
  page.addEventListener("copy", forget, true);
  page.addEventListener("cut", forget, true);
};

/**
 * For a page that puts something on the clipboard itself, in a way no editor sees (not
 * a copy made by the person in the page): what the editors remember of the clipboard
 * is forgotten.
 */
export function clipboardChanged() { copied = null; picked = null; }

const slug = (text) => text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-") || "section";

/** The commands a host can run by name (its menus), with the keys that run them here. */
export const COMMANDS = {
  "kind-next": { run: commands.cycleKind(1), keys: ["Mod-]"] },
  "kind-previous": { run: commands.cycleKind(-1), keys: ["Mod-["] },
  bullet: { run: commands.toggleKind("bullet"), keys: ["Mod-l"] },
  number: { run: commands.toggleKind("number"), keys: ["Mod-n"] },
  todo: { run: commands.toggleKind("todo"), keys: ["Mod-t"] },
  "heading-more": { run: commands.headingMore, keys: ["Mod-=", "Mod-+", "Shift-Mod-="] },
  "heading-less": { run: commands.headingLess, keys: ["Mod--"] },
  bold: { run: commands.bold, keys: ["Mod-b"] },
  italic: { run: commands.italic, keys: ["Mod-i"] },
  code: { run: commands.code, keys: ["Mod-e"] },
  strike: { run: commands.strike, keys: ["Shift-Mod-x"] },
  "row-below": { run: commands.rowBelow, keys: ["Mod-Enter"] },
  "column-right": { run: commands.columnRight, keys: ["Shift-Mod-Enter"] },
  indent: { run: commands.tab, keys: ["Tab"] },
  outdent: { run: commands.backTab, keys: ["Shift-Tab"] },
  undo: { run: undo, keys: ["Mod-z"] },
  redo: { run: redo, keys: ["Shift-Mod-z", "Mod-y"] },
};

class ItemView {
  constructor(node, view, getPos) {
    this.node = node;
    this.dom = document.createElement("li");
    if (!node.attrs.task) { this.contentDOM = this.dom; return; }
    this.box = document.createElement("span");
    this.box.className = "md-task";
    this.box.contentEditable = "false";
    this.box.setAttribute("role", "checkbox");
    this.box.addEventListener("mousedown", (event) => {
      event.preventDefault();
      if (view.editable) commands.toggleTask(getPos(), event.altKey, event.shiftKey)(view.state, view.dispatch);
    });
    this.contentDOM = document.createElement("div");
    this.contentDOM.className = "md-item";
    this.dom.append(this.box, this.contentDOM);
    this.show(node);
  }
  show(node) {
    this.dom.dataset.task = node.attrs.task;
    this.box.setAttribute("aria-checked", node.attrs.task === "done" ? "true" : "false");
    this.box.title = { open: "Mark done", ready: "Ready: mark done", doing: "In progress: mark done", testing: "Testing: mark done", done: "Mark not done" }[node.attrs.task] || "Reopen";
  }
  update(node) {
    if (node.type !== this.node.type || !!node.attrs.task !== !!this.node.attrs.task) return false;
    this.node = node;
    if (node.attrs.task) this.show(node);
    return true;
  }
  stopEvent(event) { return !!this.box && this.box.contains(event.target); }
  ignoreMutation(mutation) { return !!this.box && (mutation.target === this.box || mutation.target === this.dom); }
}

function rawView(options) {
  return (node) => {
    const dom = document.createElement("div");
    dom.className = "md-raw";
    dom.dataset.kind = node.attrs.kind;
    dom.contentEditable = "false";
    const html = options.rawHtml && (node.attrs.kind === "html" || node.attrs.kind === "other") ? options.rawHtml(node.attrs.text, node.attrs.kind) : null;
    if (html != null) dom.innerHTML = html;
    else dom.appendChild(Object.assign(document.createElement("pre"), { textContent: node.attrs.text }));
    return { dom, ignoreMutation: () => true };
  };
}

function imageView(options) {
  return (node) => {
    const dom = document.createElement("img");
    const src = node.attrs.src;
    dom.dataset.src = src;
    dom.alt = node.attrs.alt;
    if (node.attrs.title) dom.title = node.attrs.title;
    if (safeUrl(src)) dom.src = options.imageUrl ? options.imageUrl(src) : src;
    return { dom };
  };
}

/**
 * The editor, in `element`. Options: `markdown`, `editable`, `breaks` (a line end
 * inside a paragraph is a line break), `without` (what the document is not to have:
 * `["todo", "table"]`, either or both; their keys do nothing, what is typed or pasted
 * as one stays words, and Markdown that writes one is read as its words),
 * `spellcheck`, `onChange(editor)`,
 * `onOpenLink(href)`, `imageUrl(src)`, `rawHtml(text, kind)`, `copy: "markdown"`
 * (the clipboard gets the selection as Markdown and no rich text), `corrections` (a
 * list of typos, corrected as they are typed: see correct.js) and `onLearn(learned)`
 * (with it, Option+Shift+[ learns the last two words typed as a typo and its
 * correction, and Option+Shift+] as word endings; it is given the list's new line,
 * or `{ error }`), `copyOnSelect` (a selection made with the mouse is copied as it
 * is made, with no key pressed) and, with that, `clipboardKeeper(what)`: a program
 * around the page that can read the clipboard, and keeps what it held before such a
 * copy. It is told "hold" as the mouse goes down, "copied" when the selection is on
 * the clipboard, and "paste" when Paste was asked for over that very selection: then
 * it is to put back what it holds and paste that, and the editor pastes nothing.
 * `steps`: the text is what is written under a to-do that is somewhere else (a
 * card's, say), so every to-do in it is a step: Enter in one makes the next step,
 * where in a to-do that is under nothing it starts a line about that to-do.
 * `headingFirst`: a document with nothing in it starts with the line of a top-level
 * heading, to be written in or made something else (Backspace makes it text). While
 * that line is empty and all there is, the Markdown is still nothing.
 */
export function create(element, options = {}) {
  const editor = {};
  let source, saved, linkBox = null;
  let listed = readCorrections(options.corrections);
  const editable = options.editable !== false;
  const without = [...(options.without || [])];
  const noTodo = without.includes("todo"), noTable = without.includes("table");
  const reading = { breaks: !!options.breaks, without };
  // the commands of this editor: all of them, less those of what it is without
  const kinds = commands.KINDS.filter((kind) => !(noTodo && kind === "todo"));
  const mine = Object.fromEntries(Object.entries(COMMANDS).filter(([name]) => !(noTodo && name === "todo") && !(noTable && (name === "row-below" || name === "column-right"))));
  if (noTodo) {
    mine["kind-next"] = { ...mine["kind-next"], run: commands.cycleKind(1, kinds) };
    mine["kind-previous"] = { ...mine["kind-previous"], run: commands.cycleKind(-1, kinds) };
  }

  const open = (href) => {
    if (href.startsWith("#")) return editor.scrollToHeading(decodeURIComponent(href.slice(1)));
    if (options.onOpenLink) options.onOpenLink(href);
    else if (safeUrl(href)) window.open(href, "_blank", "noopener");
  };

  const editLink = (state, dispatch, view) => {
    if (!dispatch || !view) return true;
    const around = state.selection.empty ? commands.linkAround(state) : null;
    const now = around ? around.mark.attrs.href : (schema.marks.link.isInSet(state.selection.$from.marks()) || {}).attrs?.href || "";
    closeLinkBox();
    linkBox = document.createElement("form");
    linkBox.className = "md-link-edit";
    const input = Object.assign(document.createElement("input"), { type: "text", value: now, placeholder: "https://…", spellcheck: false });
    input.setAttribute("aria-label", "Link address");
    linkBox.append(input);
    const at = view.coordsAtPos(state.selection.from), frame = element.getBoundingClientRect();
    linkBox.style.left = Math.max(0, at.left - frame.left) + "px";
    linkBox.style.top = at.bottom - frame.top + 6 + "px";
    element.append(linkBox);
    const done = (apply) => {
      const value = input.value.trim();
      closeLinkBox();
      if (apply) commands.setLink(value && !/^[a-z][a-z0-9+.-]*:|^[#/.]/i.test(value) ? "https://" + value : value)(view.state, view.dispatch);
      view.focus();
    };
    linkBox.addEventListener("submit", (event) => { event.preventDefault(); done(true); });
    input.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); done(false); } });
    input.addEventListener("blur", () => setTimeout(() => linkBox && closeLinkBox(), 0));
    input.focus(); input.select();
    return true;
  };
  const closeLinkBox = () => { if (linkBox) { const box = linkBox; linkBox = null; box.remove(); } };

  const enter = chainCommands(
    commands.lineToCode, ...(noTable ? [] : [commands.lineToTable, commands.tableEnter]),
    commands.todoEnter(!!options.steps), commands.splitItem,
  );
  const keys = { "Mod-k": editLink, Enter: enter, "Shift-Enter": commands.lineBreak, Backspace: chainCommands(undoInputRule, commands.tableBackspace, commands.headingToText) };
  for (const command of Object.values(mine)) for (const key of command.keys) keys[key] = command.run;

  // The last two words before the caret are a typo and its correction: the pair is
  // learned, and replaced by the correction.
  const learn = (ending) => (state, dispatch) => {
    const { $from, empty } = state.selection;
    if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return false;
    const learned = learnFrom(textBefore($from), ending);
    if (!learned.error) {
      listed = withLearned(listed, learned);
      if (dispatch) dispatch(state.tr.insertText(learned.text, $from.pos - learned.length, $from.pos));
    }
    if (dispatch) options.onLearn(learned);
    return true;
  };
  if (options.onLearn) Object.assign(keys, { "Alt-Shift-[": learn(false), "Alt-Shift-]": learn(true) });

  // Each heading carries the name a link to it uses (#like-this).
  const names = new Plugin({
    props: {
      decorations(state) {
        const seen = new Map(), marks = [];
        state.doc.forEach((node, pos) => {
          if (node.type !== schema.nodes.heading) return;
          const base = slug(node.textContent), count = seen.get(base) || 0;
          seen.set(base, count + 1);
          marks.push(Decoration.node(pos, pos + node.nodeSize, { id: count ? `${base}-${count}` : base }));
        });
        return DecorationSet.create(state.doc, marks);
      },
    },
  });

  // What a selection is as Markdown; null when there is none, or it is cells of a
  // table (the table plugin's own copy handles those).
  const selectionMarkdown = () => {
    const { selection, doc } = view.state;
    if (selection.empty || selection.$anchorCell) return null;
    try {
      if (selection instanceof AllSelection || (selection.from <= 1 && selection.to >= doc.content.size - 1)) {
        return serializeDoc(doc, source).text.replace(/^\n+/, "").replace(/\n+$/, "");
      }
      return sliceMarkdown(selection.content(), source);
    } catch { return null; }
  };

  // With `copy: "markdown"` the clipboard gets the selection as Markdown and nothing
  // else, so that a program which prefers rich text is given Markdown too. What was
  // copied also travels in a form only this editor reads, so that a paste back here
  // is exact.
  const copyOut = (cut) => (_view, event) => {
    if (handing) return handOver(event);
    copied = noted();
    picked = null;
    if (options.copy !== "markdown" || !event.clipboardData) return false;
    const text = selectionMarkdown();
    if (text === null) return false;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
    try { event.clipboardData.setData(SLICE, JSON.stringify({ text, slice: view.state.selection.content().toJSON() })); } catch { /* plain text is enough */ }
    if (cut && editable) view.dispatch(view.state.tr.deleteSelection().scrollIntoView().setMeta("uiEvent", "cut"));
    return true;
  };
  const pasteIn = (_view, event) => {
    if (pasteOver(event)) return true;
    if (options.copy !== "markdown" || !editable || !event.clipboardData) return false;
    let own = null;
    try { own = JSON.parse(event.clipboardData.getData(SLICE) || "null"); } catch { own = null; }
    // only if the plain text beside it is still what was copied with it
    if (!own || own.text !== event.clipboardData.getData("text/plain")) return false;
    // The clipboard is not ours alone. What arrives is used only if it is a sound
    // piece of a document and says exactly what the Markdown beside it says: then it
    // holds nothing that reading that Markdown would not give.
    let slice;
    try {
      slice = Slice.fromJSON(schema, own.slice);
      slice.content.forEach((node) => node.check());
      if (sliceMarkdown(slice, source) !== own.text) return false;
      // Of what lies within one line the Markdown says the words and no more, so the
      // words are all that is taken: not the line they came in, nor what that is in.
      const line = lineOf(slice);
      if (line) slice = new Slice(line.type.spec.code ? Fragment.from(line.textContent ? schema.text(line.textContent) : []) : line.content, 0, 0);
    } catch { return false; }
    event.preventDefault();
    slice = commands.pastedUnderTodo(slice, view.state);
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
    return true;
  };

  // What a copy of the selection puts on the clipboard, for this page to remember;
  // null when it cannot say (cells of a table).
  const noted = () => {
    const { selection } = view.state;
    if (selection.empty || selection.$anchorCell) return null;
    try {
      const slice = selection.content();
      const text = options.copy === "markdown" ? selectionMarkdown() : sliceMarkdown(slice, source);
      return text === null ? null : { text, slice };
    } catch { return null; }
  };

  // With `copyOnSelect`, a selection made with the mouse is copied as it is made:
  // the same copy a key makes, so the clipboard gets what Copy would give it.
  // `before` is what the clipboard held when the button was let go.
  const keeper = options.copyOnSelect && typeof options.clipboardKeeper === "function" ? options.clipboardKeeper : null;
  const pick = (before) => {
    if (view.isDestroyed) return;
    const { selection, doc } = view.state;
    if (selection.empty || selection instanceof NodeSelection) return;
    if (picked && picked.view === view && picked.doc === doc && picked.from === selection.from && picked.to === selection.to) return;
    const held = copied;
    copied = null;
    let done = false;
    try { done = view.dom.ownerDocument.execCommand("copy"); } catch { done = false; }
    if (copied) {
      picked = { view, doc, from: selection.from, to: selection.to, text: copied.text, before };
      if (keeper) keeper("copied");
    } else if (!done) copied = held;
  };
  const picking = (_view, event) => {
    if (!options.copyOnSelect || event.button !== 0) return false;
    // (the clipboard as it is now, before a selection can replace it)
    if (keeper) keeper("hold");
    const page = view.dom.ownerDocument;
    const off = () => { page.removeEventListener("mouseup", up, true); page.removeEventListener("dragstart", off, true); };
    const up = () => {
      off();
      // now, while the release of the button still counts as the person's doing; and
      // once more when the page has caught up, should the selection have changed since
      const before = copied;
      pick(before);
      setTimeout(() => pick(before), 50);
    };
    page.addEventListener("mouseup", up, true);
    // (what is dragged from here is being moved, not selected)
    page.addEventListener("dragstart", off, true);
    return false;
  };

  // A selection being dragged follows the pointer wherever it goes. Over something
  // else that holds words (a list beside the editor, say) a browser stops extending
  // it and leaves it where the pointer last was inside: a few letters short of a
  // line's beginning, when the pointer went out past it. And the first it hears of
  // the pointer being outside at all, it may not act on. So while the pointer is
  // outside, the selection ends at the place in the editor nearest to it: on the
  // nearest line, at the side the pointer left by; at the beginning or the end of
  // everything, with the pointer above or below it. A browser no longer extends a
  // selection that was set for it, so from then on the rest of the drag is followed
  // here too, back inside.
  const following = (event) => {
    if (event.button !== 0) return;
    const page = view.dom.ownerDocument;
    let taken = false;
    const off = () => { page.removeEventListener("mousemove", move, true); page.removeEventListener("mouseup", off, true); page.removeEventListener("dragstart", off, true); };
    const nearest = (e) => {
      const { doc } = view.state, box = view.dom.getBoundingClientRect();
      if (e.clientY < box.top) return Selection.atStart(doc).from;
      if (e.clientY > box.bottom) return Selection.atEnd(doc).to;
      const left = Math.min(Math.max(e.clientX, box.left + 1), box.right - 1);
      let top = Math.min(Math.max(e.clientY, Math.max(box.top, 0) + 1), Math.min(box.bottom, page.defaultView.innerHeight) - 1);
      // (between two blocks: the nearer of them)
      const between = (y) => page.elementFromPoint(left, y) === view.dom;
      if (between(top)) {
        for (let by = 2; by <= 48; by += 2) {
          if (top - by > box.top && !between(top - by)) { top -= by; break; }
          if (top + by < box.bottom && !between(top + by)) { top += by; break; }
        }
      }
      // (and well within its first or last line: at the very edge of a block a place is found less surely)
      const block = page.elementFromPoint(left, top);
      if (block && block !== view.dom && view.dom.contains(block)) {
        const lines = block.getBoundingClientRect();
        if (lines.height > 8) top = Math.min(Math.max(top, lines.top + 4), lines.bottom - 4);
      }
      const at = view.posAtCoords({ left, top });
      return at ? at.pos : null;
    };
    const move = (e) => {
      if (view.isDestroyed || !(e.buttons & 1)) return off();
      const inside = !!e.target && view.dom.contains(e.target);
      if (inside && !taken) return;
      const dragged = page.getSelection();
      if (!dragged || !dragged.anchorNode || !view.dom.contains(dragged.anchorNode) || !(view.state.selection instanceof TextSelection)) return;
      let pos = null;
      if (inside) {
        const at = view.posAtCoords({ left: e.clientX, top: e.clientY });
        if (at) pos = at.pos;
      } else pos = nearest(e);
      if (pos === null || pos === view.state.selection.head) return;
      // (in the page's own selection, as the browser would have: the editor reads it from there)
      try {
        const { node, offset } = view.domAtPos(pos);
        dragged.extend(node, offset);
        taken = true;
      } catch { /* the selection stays where the browser left it */ }
    };
    page.addEventListener("mousemove", move, true);
    page.addEventListener("mouseup", off, true);
    // (what is dragged from here is being moved, not selected)
    page.addEventListener("dragstart", off, true);
  };

  // Pasting over the very selection whose making copied it would put it where it
  // already is. What is meant is what the clipboard held before. A keeper has that,
  // whatever it was and wherever it was copied: it puts it back and pastes it. Without
  // one, this page may know what it was: then it goes in, and back on the clipboard
  // for the next paste.
  const pasteOver = (event) => {
    const here = picked, { selection, doc } = view.state;
    if (!here || !editable || !event.clipboardData) return false;
    if (here.view !== view || here.doc !== doc || here.from !== selection.from || here.to !== selection.to) return false;
    if (event.clipboardData.getData("text/plain") !== here.text) return false;
    if (keeper) {
      event.preventDefault();
      picked = null;
      copied = null;
      keeper("paste");
      return true;
    }
    if (!here.before) return false;
    event.preventDefault();
    // back on the clipboard first, while there is still a selection for a copy to be of
    handing = { ...here.before, done: false };
    try { view.dom.ownerDocument.execCommand("copy"); } catch { /* the clipboard keeps the selection */ }
    const back = handing.done;
    handing = null;
    copied = back ? here.before : { text: here.text, slice: selection.content() };
    picked = null;
    let slice = here.before.slice;
    view.someProp("transformPasted", (change) => { slice = change(slice, view); });
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
    return true;
  };
  const handOver = (event) => {
    if (!event.clipboardData) return false;
    event.preventDefault();
    event.clipboardData.clearData();
    event.clipboardData.setData("text/plain", handing.text);
    try {
      if (options.copy === "markdown") event.clipboardData.setData(SLICE, JSON.stringify({ text: handing.text, slice: handing.slice.toJSON() }));
      else event.clipboardData.setData("text/html", view.serializeForClipboard(handing.slice).dom.innerHTML);
    } catch { /* plain text is enough */ }
    handing.done = true;
    return true;
  };

  // What is pasted as rich text, where there are no to-dos or tables: a to-do is an
  // item like the others, and each row of a table a line of its own.
  const lines = (table) => {
    const out = [];
    const row = (cells) => {
      const words = [];
      cells.forEach((cell) => { if (words.length) words.push(schema.text("\t")); cell.forEach((piece) => words.push(piece)); });
      out.push(schema.nodes.paragraph.create(null, words));
    };
    if (table.type === schema.nodes.table) table.forEach((cells) => row(cells));
    else if (table.type === schema.nodes.table_row) row(table);
    else row({ forEach: (each) => each(table) });
    return out;
  };
  const plain = (fragment, found) => {
    const out = [];
    fragment.forEach((node) => {
      const name = node.type.name;
      if (noTable && (name === "table" || name === "table_row" || name === "table_cell" || name === "table_header")) { found.table = true; out.push(...lines(node)); }
      else if (noTodo && name === "list_item" && node.attrs.task) out.push(node.type.create({ ...node.attrs, task: null }, plain(node.content, found), node.marks));
      else out.push(node.isLeaf || node.isText ? node : node.copy(plain(node.content, found)));
    });
    return Fragment.fromArray(out);
  };

  const behaviour = new Plugin({
    props: {
      transformPasted(slice, view) {
        if (noTodo || noTable) {
          const found = {}, content = plain(slice.content, found);
          slice = found.table ? Slice.maxOpen(content) : new Slice(content, slice.openStart, slice.openEnd);
        }
        return commands.pastedUnderTodo(slice, view.state);
      },
      // While the document can be edited, a click on a link is ours to act on. When
      // it cannot, the link behaves as any link does and the host decides.
      handleClick(view, pos, event) {
        if (!editable || event.button !== 0 || event.altKey) return false;
        const anchor = event.target.closest ? event.target.closest("a") : null;
        if (!anchor || !view.dom.contains(anchor)) return false;
        const $pos = view.state.doc.resolve(pos);
        const mark = schema.marks.link.isInSet($pos.marks()) || ($pos.nodeAfter && schema.marks.link.isInSet($pos.nodeAfter.marks)) || ($pos.nodeBefore && schema.marks.link.isInSet($pos.nodeBefore.marks));
        if (!mark) return false;
        open(mark.attrs.href);
        return true;
      },
      handleDOMEvents: {
        // a link is opened by the editor, never by the page going somewhere
        click(_view, event) { if (editable && event.target.closest && event.target.closest("a")) event.preventDefault(); return false; },
        mousedown(_view, event) { following(event); return picking(_view, event); },
        copy: copyOut(false),
        cut: copyOut(true),
        paste: pasteIn,
      },
      clipboardTextSerializer: (slice) => sliceMarkdown(slice, source),
      clipboardTextParser(text, $context, plain) {
        if (plain || !text.trim()) {
          const lines = text.split(/\r?\n/).map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
          return lines.length === 1 ? new Slice(lines[0].content, 0, 0) : new Slice(schema.nodes.doc.create(null, lines).content, 1, 1);
        }
        const { doc } = parseMarkdown(text, reading);
        if (doc.childCount === 1 && doc.firstChild.type === schema.nodes.paragraph) {
          // one run of text: the spaces around it are part of what was copied
          const lead = /^[ \t]*/.exec(text)[0], trail = /\n/.test(text) ? "" : /[ \t]*$/.exec(text)[0];
          let content = doc.firstChild.content;
          if (lead) content = Fragment.from(schema.text(lead)).append(content);
          if (trail) content = content.append(Fragment.from(schema.text(trail)));
          return new Slice(content, 0, 0);
        }
        const edge = (node) => (node.type === schema.nodes.paragraph ? 1 : 0);
        return new Slice(doc.content, edge(doc.firstChild), edge(doc.lastChild));
      },
    },
  });

  // A selection that begins with the first word of a list item and goes on past the
  // item's first lines takes the item's marker with it, and a copy of it says so. A
  // browser shows at most the markers of the items after as selected, never that one,
  // and not every box of a to-do. What it leaves out is painted (see editor.css): as
  // wide as the list is indented, and from where the letters of the line begin.
  const measured = (item, indents) => {
    try {
      const dom = view.nodeDOM(item.from), list = dom.parentElement;
      if (!indents.has(list)) indents.set(list, getComputedStyle(list).paddingLeft);
      let style = `--md-indent: ${indents.get(list)}`;
      if (item.first || item.last) {
        const line = document.createRange();
        line.selectNodeContents(dom.querySelector("p"));
        const letters = line.getClientRects()[0];
        if (letters) style += `; --md-lead: ${Math.max(0, letters.top - dom.getBoundingClientRect().top).toFixed(2)}px`;
      }
      return { style };
    } catch { return {}; }
  };
  const markers = new Plugin({
    props: {
      decorations(state) {
        const items = commands.itemsTaken(state);
        if (!items.length) return null;
        const indents = new Map();
        return DecorationSet.create(state.doc, items.map((item) => Decoration.node(item.from, item.to, {
          class: ["md-taken", item.first && "md-taken-first", item.last && "md-taken-last"].filter(Boolean).join(" "),
          ...measured(item, indents),
        })));
      },
    },
  });

  const plugins = [typingFor(without), corrections(() => listed), keymap(keys), keymap(baseKeymap), history(), gapCursor(), ...(noTable ? [] : [tableEditing()]), autolink, behaviour, names, markers];

  // (`headingFirst`) nothing but the line of a heading, with nothing in it yet
  const onlyHeading = (doc) => doc.childCount === 1 && doc.firstChild.type === schema.nodes.heading && doc.firstChild.content.size === 0;
  const nothing = (doc) => doc.childCount === 1 && doc.firstChild.type === schema.nodes.paragraph && doc.firstChild.content.size === 0;
  const stateFor = (markdown) => {
    const read = parseMarkdown(markdown || "", reading);
    source = read.source;
    const doc = options.headingFirst && nothing(read.doc) ? schema.node("doc", null, [schema.nodes.heading.create({ level: 1 })]) : read.doc;
    saved = doc;
    return EditorState.create({ doc, plugins });
  };

  element.classList.add("md-editor");
  // (the browsers built on Chrome's engine show no marker of a list as selected)
  element.classList.toggle("md-marks-unshown", /Chrom(e|ium)\//.test(navigator.userAgent));
  if (options.copyOnSelect) watch(element.ownerDocument);
  const view = new EditorView(element, {
    state: stateFor(options.markdown),
    editable: () => editable,
    nodeViews: { list_item: (node, v, getPos) => new ItemView(node, v, getPos), raw_block: rawView(options), image: imageView(options) },
    attributes: { spellcheck: options.spellcheck === false ? "false" : "true" },
    dispatchTransaction(tr) {
      const before = view.state.doc;
      view.updateState(view.state.apply(tr));
      if (tr.docChanged && view.state.doc !== before && options.onChange) options.onChange(editor);
    },
  });

  Object.assign(editor, {
    view,
    /** The document as Markdown; what was not edited is exactly as it was read. */
    getMarkdown() {
      if (options.headingFirst && onlyHeading(view.state.doc)) return "";
      const written = serializeDoc(view.state.doc, source);
      source = written.source;
      return written.text;
    },
    /** Replaces the document (a reload). Undo history starts again. */
    setMarkdown(markdown) { closeLinkBox(); view.updateState(stateFor(markdown)); },
    /** The selection as Markdown, or null. */
    selectionMarkdown,
    /** Another list of typos to correct (see correct.js). */
    setCorrections(text) { listed = readCorrections(text); },
    isDirty: () => view.state.doc !== saved && !view.state.doc.eq(saved),
    markSaved() { saved = view.state.doc; },
    /** Runs a command by its name (see COMMANDS, and "link"). */
    run(name) {
      const command = name === "link" ? editLink : mine[name] && mine[name].run;
      if (!command || !editable) return false;
      view.focus();
      return command(view.state, view.dispatch, view);
    },
    scrollToHeading(wanted) {
      const dom = [...view.dom.querySelectorAll("h1,h2,h3,h4,h5,h6")].find((heading) => heading.id === wanted);
      if (dom) dom.scrollIntoView();
      return !!dom;
    },
    focus: () => view.focus(),
    hasFocus: () => view.hasFocus(),
    destroy() { closeLinkBox(); view.destroy(); element.classList.remove("md-editor", "md-marks-unshown"); },
  });
  return editor;
}
