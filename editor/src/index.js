// SPDX-License-Identifier: GPL-3.0-only
// The editor: Markdown in, the styled document to edit, Markdown out.
import { AllSelection, EditorState, Plugin, TextSelection } from "prosemirror-state";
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
import { fragmentMarkdown, serializeDoc } from "./serialize.js";
import { autolink, typingFor } from "./typing.js";
import * as commands from "./commands.js";
import { corrections, learnFrom, readCorrections, textBefore, withLearned } from "./correct.js";

export { schema, parseMarkdown, serializeDoc, commands };
export * as correct from "./correct.js";

// the clipboard type that carries a copied selection back into this editor
const SLICE = "application/x-markdown-editor-slice";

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
    this.box.title = { open: "Mark done", ready: "Ready: mark done", doing: "In progress: mark done", done: "Mark not done" }[node.attrs.task] || "Reopen";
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
 * or `{ error }`).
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

  const enter = noTable ? chainCommands(commands.lineToCode, commands.underTodo, commands.splitItem) : commands.enter;
  const keys = { "Mod-k": editLink, Enter: enter, "Shift-Enter": commands.lineBreak, Backspace: chainCommands(undoInputRule, commands.tableBackspace) };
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
      return fragmentMarkdown(selection.content().content, source);
    } catch { return null; }
  };

  // With `copy: "markdown"` the clipboard gets the selection as Markdown and nothing
  // else, so that a program which prefers rich text is given Markdown too. What was
  // copied also travels in a form only this editor reads, so that a paste back here
  // is exact.
  const copyOut = (cut) => (_view, event) => {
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
      if (fragmentMarkdown(slice.content, source) !== own.text) return false;
    } catch { return false; }
    event.preventDefault();
    slice = commands.pastedUnderTodo(slice, view.state);
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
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
        copy: copyOut(false),
        cut: copyOut(true),
        paste: pasteIn,
      },
      clipboardTextSerializer: (slice) => fragmentMarkdown(slice.content, source),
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

  const plugins = [typingFor(without), corrections(() => listed), keymap(keys), keymap(baseKeymap), history(), gapCursor(), ...(noTable ? [] : [tableEditing()]), autolink, behaviour, names];

  const stateFor = (markdown) => {
    const read = parseMarkdown(markdown || "", reading);
    source = read.source;
    saved = read.doc;
    return EditorState.create({ doc: read.doc, plugins });
  };

  element.classList.add("md-editor");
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
    destroy() { closeLinkBox(); view.destroy(); element.classList.remove("md-editor"); },
  });
  return editor;
}
