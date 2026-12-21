// SPDX-License-Identifier: GPL-3.0-only
// What the keys do. Each is a ProseMirror command: (state, dispatch) → handled?
import { Selection, TextSelection } from "prosemirror-state";
import { chainCommands, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, selectedRect } from "prosemirror-tables";
import { schema } from "./schema.js";

const n = schema.nodes;

/** Several commands as one change (one undo). */
export function sequence(...commands) {
  return (state, dispatch) => {
    let current = state, done = false;
    const tr = state.tr;
    for (const command of commands) {
      command(current, (step) => {
        step.steps.forEach((s) => tr.step(s));
        current = current.apply(step);
        done = true;
      });
    }
    if (done && dispatch) {
      tr.setSelection(Selection.fromJSON(tr.doc, current.selection.toJSON()));
      dispatch(tr.scrollIntoView());
    }
    return done;
  };
}

// ── the kind of a line: text → bullet → number → to-do → quote → code block → text ─

export const KINDS = ["text", "bullet", "number", "todo", "quote", "code"];

function itemAround($pos) {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type === n.list_item) return { node: $pos.node(depth), pos: $pos.before(depth), depth };
  }
  return null;
}

export function kindAt($pos) {
  if ($pos.parent.type === n.code_block) return "code";
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type === n.list_item) {
      if (node.attrs.task) return "todo";
      return $pos.node(depth - 1).type === n.ordered_list ? "number" : "bullet";
    }
    if (node.type === n.blockquote) return "quote";
  }
  return "text";
}

/** Gives every list item the selection touches a to-do state (or none). */
export function setTask(task) {
  return (state, dispatch) => {
    const { from, to } = state.selection, seen = new Map();
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      const item = itemAround(state.doc.resolve(pos + 1));
      if (item) seen.set(item.pos, item.node);
      return false;
    });
    if (!seen.size) return false;
    if (dispatch) {
      const tr = state.tr;
      seen.forEach((node, pos) => tr.setNodeMarkup(pos, null, { ...node.attrs, task }));
      dispatch(tr);
    }
    return true;
  };
}

/**
 * Makes every list the selection is in a bulleted or a numbered one. Bullets or
 * numbers are the list's, not a line's: all of its items change with it.
 */
export function setList(type) {
  return (state, dispatch) => {
    const { from, to } = state.selection, seen = new Map();
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      const $in = state.doc.resolve(pos + 1), item = itemAround($in);
      if (item) seen.set($in.before(item.depth - 1), $in.node(item.depth - 1));
      return false;
    });
    const others = [...seen].filter(([, list]) => list.type !== type);
    if (!others.length) return false;
    if (dispatch) {
      const tr = state.tr;
      for (const [pos, list] of others) tr.setNodeMarkup(pos, type, { tight: list.attrs.tight });
      dispatch(tr);
    }
    return true;
  };
}

const outOfList = (state, dispatch) => {
  let current = state, done = false;
  const tr = state.tr;
  for (let i = 0; i < 12 && itemAround(current.selection.$from); i++) {
    const moved = liftListItem(n.list_item)(current, (step) => {
      step.steps.forEach((s) => tr.step(s));
      current = current.apply(step);
      done = true;
    });
    if (!moved) break;
  }
  if (done && dispatch) dispatch(tr.setSelection(Selection.fromJSON(tr.doc, current.selection.toJSON())));
  return done;
};

// A code block becomes one paragraph for each of its lines.
const codeToText = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type !== n.code_block) return false;
  if (dispatch) {
    const lines = $from.parent.textContent.split("\n");
    const paragraphs = lines.map((line) => n.paragraph.create(null, line ? schema.text(line) : null));
    const tr = state.tr.replaceWith($from.before(), $from.after(), paragraphs);
    dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve($from.before() + 1))));
  }
  return true;
};

// The paragraphs of the selection become the lines of one code block.
const textToCode = (state, dispatch) => {
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to);
  if (!range) return false;
  const lines = [];
  for (let i = range.startIndex; i < range.endIndex; i++) {
    const child = range.parent.child(i);
    if (!child.isTextblock) return false;
    lines.push(child.textBetween(0, child.content.size, "\n", "\n"));
  }
  if (!range.parent.canReplaceWith(range.startIndex, range.endIndex, n.code_block)) return false;
  if (dispatch) {
    const text = lines.join("\n");
    const tr = state.tr.replaceWith(range.start, range.end, n.code_block.create(null, text ? schema.text(text) : null));
    dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(range.start + 1))));
  }
  return true;
};

const plainBlock = (state, dispatch) => {
  const { $from } = state.selection;
  return $from.parent.type === n.heading ? setBlockType(n.paragraph)(state, dispatch) : false;
};

const LISTS = { bullet: n.bullet_list, number: n.ordered_list, todo: n.bullet_list };

function toKind(from, to) {
  if (from === to) return () => false;
  // between the kinds of list item the lines stay where they are: a to-do gets or
  // loses its box, and the list its bullets or its numbers
  if (LISTS[from] && LISTS[to]) return sequence(setTask(to === "todo" ? "open" : null), setList(LISTS[to]));
  const leave = { text: [plainBlock], bullet: [outOfList], number: [outOfList], todo: [outOfList], quote: [lift], code: [codeToText] }[from];
  const enter = {
    text: [],
    bullet: [wrapInList(n.bullet_list)],
    number: [wrapInList(n.ordered_list)],
    todo: [wrapInList(n.bullet_list), setTask("open")],
    quote: [wrapIn(n.blockquote)],
    code: [textToCode],
  }[to];
  return sequence(...leave, ...enter);
}

export function cycleKind(direction) {
  return (state, dispatch) => {
    const from = kindAt(state.selection.$from);
    const to = KINDS[(KINDS.indexOf(from) + direction + KINDS.length) % KINDS.length];
    toKind(from, to)(state, dispatch);
    return true;
  };
}

/** The line becomes of this kind; a line that is of it already becomes text. */
export function toggleKind(kind) {
  return (state, dispatch) => {
    const from = kindAt(state.selection.$from);
    toKind(from, from === kind ? "text" : kind)(state, dispatch);
    return true;
  };
}

// ── headings ──────────────────────────────────────────────────────────────────────

function levelAbove(state) {
  const index = state.selection.$from.index(0);
  for (let i = index - 1; i >= 0; i--) {
    const node = state.doc.child(i);
    if (node.type === n.heading) return node.attrs.level;
  }
  return 2;
}

/** Text becomes a heading (at the level of the one above); a heading grows. */
export const headingMore = (state, dispatch) => {
  const block = state.selection.$from.parent;
  if (block.type === n.heading) {
    if (block.attrs.level > 1) setBlockType(n.heading, { level: block.attrs.level - 1 })(state, dispatch);
  } else if (block.type === n.paragraph) {
    setBlockType(n.heading, { level: levelAbove(state) })(state, dispatch);
  }
  return true;
};

/** A heading shrinks; past the smallest it is text again. */
export const headingLess = (state, dispatch) => {
  const block = state.selection.$from.parent;
  if (block.type === n.heading) {
    if (block.attrs.level < 6) setBlockType(n.heading, { level: block.attrs.level + 1 })(state, dispatch);
    else setBlockType(n.paragraph)(state, dispatch);
  }
  return true;
};

// ── lists ─────────────────────────────────────────────────────────────────────────

/** Enter in a list item: a new item, a to-do after a to-do. */
export const splitItem = (state, dispatch) => {
  const item = itemAround(state.selection.$from);
  if (!item) return false;
  return splitListItem(n.list_item, { task: item.node.attrs.task ? "open" : null })(state, dispatch);
};

export const indent = sinkListItem(n.list_item);
export const outdent = liftListItem(n.list_item);

const UNDONE = ["open", "ready", "doing"];

/**
 * The to-do box of an item, clicked: what is not done yet (open, ready, being done)
 * is done, and anything else is open again. With Option it is dropped (or open
 * again); with `plan` it is planned a step further: open → ready → being done → open.
 */
export function toggleTask(pos, drop, plan) {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(pos);
    if (!node || node.type !== n.list_item || !node.attrs.task) return false;
    const was = node.attrs.task;
    const task = drop ? (was === "obsolete" ? "open" : "obsolete")
      : plan ? UNDONE[(UNDONE.indexOf(was) + 1) % UNDONE.length]
      : UNDONE.includes(was) ? "done" : "open";
    if (dispatch) dispatch(state.tr.setNodeMarkup(pos, null, { ...node.attrs, task }));
    return true;
  };
}

// ── code ──────────────────────────────────────────────────────────────────────────

const inCode = (state) => state.selection.$from.parent.type === n.code_block;

export const codeIndent = (state, dispatch) => {
  if (!inCode(state)) return false;
  if (dispatch) dispatch(state.tr.insertText("  "));
  return true;
};

export const codeOutdent = (state, dispatch) => {
  if (!inCode(state)) return false;
  const { $from } = state.selection;
  const before = $from.parent.textBetween(0, $from.parentOffset);
  const line = before.lastIndexOf("\n") + 1;
  const spaces = /^ {1,2}/.exec($from.parent.textContent.slice(line));
  if (spaces && dispatch) dispatch(state.tr.delete($from.start() + line, $from.start() + line + spaces[0].length));
  return true;
};

export const lineBreak = (state, dispatch) => {
  if (inCode(state)) { if (dispatch) dispatch(state.tr.insertText("\n").scrollIntoView()); return true; }
  if (!state.selection.$from.parent.inlineContent) return false;
  if (dispatch) dispatch(state.tr.replaceSelectionWith(n.hard_break.create()).scrollIntoView());
  return true;
};

// ── tables ────────────────────────────────────────────────────────────────────────

const cellStart = (rect, table, row, column) => {
  let pos = rect.tableStart;
  for (let r = 0; r < row; r++) pos += table.child(r).nodeSize;
  pos += 1;
  for (let c = 0; c < column; c++) pos += table.child(row).child(c).nodeSize;
  return pos + 1;
};

const aligns = (table) => {
  const out = [];
  table.firstChild.forEach((cell) => out.push(cell.attrs.align));
  return out;
};

/** A row under the one the caret is in. */
export const rowBelow = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (dispatch) {
    const rect = selectedRect(state);
    let pos = rect.tableStart;
    for (let r = 0; r < rect.bottom; r++) pos += rect.table.child(r).nodeSize;
    const row = n.table_row.create(null, aligns(rect.table).map((align) => n.table_cell.create({ align })));
    const tr = state.tr.insert(pos, row);
    const table = tr.doc.nodeAt(rect.tableStart - 1);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, cellStart(rect, table, rect.bottom, rect.left))).scrollIntoView());
  }
  return true;
};

/** A column to the right of the one the caret is in. */
export const columnRight = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (dispatch) {
    const rect = selectedRect(state), tr = state.tr;
    const align = aligns(rect.table)[rect.right - 1] || null;
    for (let r = rect.table.childCount - 1; r >= 0; r--) {
      const type = r === 0 ? n.table_header : n.table_cell;
      tr.insert(cellStart(rect, rect.table, r, rect.right) - 1, type.create({ align }));
    }
    const table = tr.doc.nodeAt(rect.tableStart - 1);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, cellStart(rect, table, rect.top, rect.right))).scrollIntoView());
  }
  return true;
};

/** Tab: the next cell, and past the last one a new row. */
export function tableTab(direction) {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (goToNextCell(direction)(state, dispatch)) return true;
    if (direction > 0) return sequence(rowBelow, (s, d) => { // the new row's first cell
      const rect = selectedRect(s);
      if (d) d(s.tr.setSelection(TextSelection.create(s.doc, cellStart(rect, rect.table, rect.top, 0))));
      return true;
    })(state, dispatch);
    return true;
  };
}

/** Enter: the cell below, and under the last row a new one. */
export const tableEnter = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  if (rect.bottom >= rect.table.childCount) return rowBelow(state, dispatch);
  if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, cellStart(rect, rect.table, rect.bottom, rect.left))).scrollIntoView());
  return true;
};

/** Backspace in an empty cell: takes away its row, or its column, if all of it is empty. */
export const tableBackspace = (state, dispatch) => {
  if (!isInTable(state) || !state.selection.empty) return false;
  const { $from } = state.selection;
  if ($from.parent.content.size) return false;
  const rect = selectedRect(state), table = rect.table;
  const empty = (row, column) => table.child(row).child(column).content.size === 0;
  const rows = table.childCount, columns = table.firstChild.childCount;
  const wholeRow = Array.from({ length: columns }, (_, c) => empty(rect.top, c)).every(Boolean);
  const wholeColumn = Array.from({ length: rows }, (_, r) => empty(r, rect.left)).every(Boolean);
  if (wholeRow && rows === 1) return deleteTable(state, dispatch);
  if (wholeRow && rect.top > 0) return deleteRow(state, dispatch);
  if (wholeColumn && columns > 1) return deleteColumn(state, dispatch);
  if (wholeRow && wholeColumn) return deleteTable(state, dispatch);
  return goToNextCell(-1)(state, dispatch) || true;
};

/** A line written as `| a | b |` becomes a table when Enter is pressed. */
export const lineToTable = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== n.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
  const text = $from.parent.textContent;
  if (!/^\|.*\|\s*$/.test(text) || text.trim().length < 3) return false;
  const cells = text.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
  const grand = $from.node($from.depth - 1);
  if (!grand.canReplaceWith($from.index($from.depth - 1), $from.indexAfter($from.depth - 1), n.table)) return false;
  if (dispatch) {
    const head = n.table_row.create(null, cells.map((cell) => n.table_header.create(null, cell ? schema.text(cell) : null)));
    const body = n.table_row.create(null, cells.map(() => n.table_cell.create()));
    const table = n.table.create(null, [head, body]);
    const tr = state.tr.replaceWith($from.before(), $from.after(), table);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, $from.before() + 1 + head.nodeSize + 2)).scrollIntoView());
  }
  return true;
};

/** Three backticks (and a language) on a line of their own, then Enter: a code block. */
export const lineToCode = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== n.paragraph) return false;
  const fence = /^```([\w+#.-]*)$/.exec($from.parent.textContent);
  if (!fence) return false;
  if (dispatch) {
    const tr = state.tr.replaceWith($from.before(), $from.after(), n.code_block.create({ lang: fence[1] }));
    dispatch(tr.setSelection(TextSelection.create(tr.doc, $from.before() + 1)).scrollIntoView());
  }
  return true;
};

// ── marks ─────────────────────────────────────────────────────────────────────────

export const bold = toggleMark(schema.marks.strong);
export const italic = toggleMark(schema.marks.em);
export const code = toggleMark(schema.marks.code);
export const strike = toggleMark(schema.marks.strike);

/** Where the link under the caret starts and ends, and what it is. */
export function linkAround(state) {
  const { $from } = state.selection, type = schema.marks.link;
  const mark = type.isInSet($from.marks()) || ($from.nodeAfter && type.isInSet($from.nodeAfter.marks));
  if (!mark) return null;
  const parent = $from.parent, base = $from.start();
  let from = null, to = null, offset = 0;
  parent.forEach((child) => {
    const end = offset + child.nodeSize;
    if (mark.isInSet(child.marks) && offset <= $from.parentOffset && $from.parentOffset <= end) {
      if (from === null) from = offset;
      to = end;
    } else if (from !== null && to !== null && mark.isInSet(child.marks) && offset === to) to = end;
    else if (from !== null && offset > $from.parentOffset) return;
    else if (!mark.isInSet(child.marks) && offset < $from.parentOffset) { from = null; to = null; }
    offset = end;
  });
  return from === null ? null : { from: base + from, to: base + to, mark };
}

/** Makes the selection (or the link under the caret) point at `href`; no `href` takes the link away. */
export function setLink(href) {
  return (state, dispatch) => {
    const type = schema.marks.link, around = state.selection.empty ? linkAround(state) : null;
    const from = around ? around.from : state.selection.from, to = around ? around.to : state.selection.to;
    if (!dispatch) return true;
    const tr = state.tr;
    if (from === to) {
      if (href) tr.insertText(href, from).addMark(from, from + href.length, type.create({ href }));
    } else {
      tr.removeMark(from, to, type);
      if (href) tr.addMark(from, to, type.create({ href }));
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export const tab = chainCommands(tableTab(1), codeIndent, indent, () => true);
export const backTab = chainCommands(tableTab(-1), codeOutdent, outdent, () => true);
export const enter = chainCommands(lineToCode, lineToTable, tableEnter, splitItem);
