// SPDX-License-Identifier: GPL-3.0-only
// What the keys do. Each is a ProseMirror command: (state, dispatch) → handled?
import { Fragment, Slice } from "prosemirror-model";
import { Selection, TextSelection } from "prosemirror-state";
import { chainCommands, lift, setBlockType, splitBlock, toggleMark, wrapIn } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, selectedRect } from "prosemirror-tables";
import { canJoin, canSplit } from "prosemirror-transform";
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

// The item whose own line the caret is in. What is written further down in an item
// (a paragraph under its line) is a line of its own: not the item's.
function ownItem($pos) {
  const item = itemAround($pos);
  return item && $pos.depth === item.depth + 1 && $pos.index(item.depth) === 0 ? item : null;
}

const isList = (node) => !!node && (node.type === n.bullet_list || node.type === n.ordered_list);

export function kindAt($pos) {
  if ($pos.parent.type === n.code_block) return "code";
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type === n.list_item) {
      // (under an item's own line: text, which can be made a list under the item)
      if ($pos.index(depth) > 0) return "text";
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

// The items of the selection become what they hold, where they are: their list is
// parted around them. An item under another becomes text under that one.
const outOfList = (state, dispatch) => {
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to, (node) => node.childCount > 0 && node.firstChild.type === n.list_item);
  if (!range) return false;
  if (dispatch) {
    const list = range.parent, start = $from.before(range.depth);
    let content = Fragment.empty;
    for (let i = range.startIndex; i < range.endIndex; i++) content = content.append(list.child(i).content);
    const first = range.startIndex === 0, last = range.endIndex === list.childCount;
    const tr = state.tr;
    let at = start;
    if (first && last) tr.replaceWith(start, start + list.nodeSize, content);
    else {
      tr.delete(range.start, range.end);
      if (!first) {
        at = range.start + 1;
        if (!last) {
          tr.split(range.start, 1);
          // (a numbered list goes on counting where it was parted)
          if (list.type === n.ordered_list) tr.setNodeMarkup(at, null, { ...list.attrs, start: list.attrs.start + range.endIndex });
        }
      }
      tr.insert(at, content);
    }
    // the caret stays in its words: before it there is one sign less for each item's start and end
    const moved = ($pos) => at + ($pos.pos - range.start) - (2 * ($pos.index(range.depth) - range.startIndex) + 1);
    tr.setSelection(TextSelection.create(tr.doc, moved(state.selection.$anchor), moved(state.selection.$head)));
    dispatch(tr);
  }
  return true;
};

// A code block becomes text that stays together: one paragraph, its lines parted by
// line breaks. (Where the code has an empty line, another paragraph begins: all of
// them are selected, so that what is done next is done to all.) The caret stays in
// its words.
const codeToText = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type !== n.code_block) return false;
  if (dispatch) {
    const chunks = $from.parent.textContent.replace(/^\n+|\n+$/g, "").split(/\n{2,}/);
    const paragraphs = chunks.map((chunk) => {
      const inline = [];
      chunk.split("\n").forEach((line, i) => {
        if (i) inline.push(n.hard_break.create());
        if (line) inline.push(schema.text(line));
      });
      return n.paragraph.create(null, inline);
    });
    const start = $from.before(), tr = state.tr.replaceWith(start, $from.after(), paragraphs);
    if (paragraphs.length === 1) {
      // (a line break is as long as the newline it was; the empty lines around the code are gone)
      const lead = /^\n*/.exec($from.parent.textContent)[0].length;
      const at = (pos) => start + 1 + Math.max(0, Math.min(pos - $from.start() - lead, paragraphs[0].content.size));
      tr.setSelection(TextSelection.create(tr.doc, at(state.selection.anchor), at(state.selection.head)));
    } else {
      const end = start + paragraphs.reduce((size, paragraph) => size + paragraph.nodeSize, 0);
      tr.setSelection(TextSelection.create(tr.doc, start + 1, end - 1));
    }
    dispatch(tr);
  }
  return true;
};

// The paragraphs of the selection become one code block: a paragraph's lines are
// lines of it, and an empty line parts one paragraph from the next, as in the file
// (so that the code, made text again, is those paragraphs). The caret stays in its words.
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
    const text = lines.join("\n\n");
    const tr = state.tr.replaceWith(range.start, range.end, n.code_block.create(null, text ? schema.text(text) : null));
    // (one paragraph: every sign of it is where it was, a line break being a newline)
    const one = range.endIndex - range.startIndex === 1 && state.selection.empty;
    const at = one ? Math.min(range.start + 1 + $from.parentOffset, range.start + 1 + text.length) : range.start + 1;
    dispatch(tr.setSelection(one ? TextSelection.create(tr.doc, at) : TextSelection.near(tr.doc.resolve(at))));
  }
  return true;
};

const plainBlock = (state, dispatch) => {
  const { $from } = state.selection;
  return $from.parent.type === n.heading ? setBlockType(n.paragraph)(state, dispatch) : false;
};

// A list made beside another of its kind is one list with it: so would it be read.
const joinLists = (state, dispatch) => {
  const { $from } = state.selection, item = itemAround($from);
  if (!item) return false;
  const depth = item.depth - 1, list = $from.node(depth);
  const parent = $from.node(depth - 1), index = $from.index(depth - 1);
  const tr = state.tr, before = $from.before(depth), after = $from.after(depth);
  let done = false;
  if (index < parent.childCount - 1 && parent.child(index + 1).type === list.type && canJoin(tr.doc, after)) { tr.join(after); done = true; }
  if (index > 0 && parent.child(index - 1).type === list.type && canJoin(tr.doc, before)) { tr.join(before); done = true; }
  if (done && dispatch) dispatch(tr);
  return done;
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
    bullet: [wrapInList(n.bullet_list), joinLists],
    number: [wrapInList(n.ordered_list), joinLists],
    todo: [wrapInList(n.bullet_list), setTask("open"), joinLists],
    quote: [wrapIn(n.blockquote)],
    code: [textToCode],
  }[to];
  return sequence(...leave, ...enter);
}

/**
 * The next kind of line (or the one before); `kinds` is the round, for an editor
 * without some. A heading is made text first, whichever way the round goes: the
 * next press goes on from there.
 */
export function cycleKind(direction, kinds = KINDS) {
  return (state, dispatch) => {
    if (plainBlock(state, dispatch)) return true;
    const from = kindAt(state.selection.$from);
    // (a line of a kind that is not in the round, read from a file: the round starts over)
    const at = kinds.indexOf(from);
    const to = at < 0 ? kinds[0] : kinds[(at + direction + kinds.length) % kinds.length];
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

// The level of the heading before the caret's place in the document (0: there is none).
function levelAbove(state) {
  const index = state.selection.$from.index(0);
  for (let i = index - 1; i >= 0; i--) {
    const node = state.doc.child(i);
    if (node.type === n.heading) return node.attrs.level;
  }
  return 0;
}

// The level a line starts at when it is made a heading: that of the heading above
// it, and a level further down for each level it is indented in its list. It does
// not start at the first level, which is the title's: the key for a larger heading,
// once more, gives that.
function firstLevel(state, depth = 1) {
  return Math.max(2, Math.min(6, (levelAbove(state) || 1) + depth - 1));
}

const sameList = (a, b) => isList(a) && isList(b) && a.type === b.type && a.attrs.marker === b.attrs.marker && a.attrs.delim === b.attrs.delim;

// The items whose own lines the selection touches, the outermost of them (they are
// one after another in one list), become headings where they are: each comes out of
// its list, whatever it is under, and what was under it stays under the heading, a
// level further out. The lists before and after are parted around them.
const itemsToHeadings = (state, dispatch) => {
  const { selection, doc } = state, { $from, from, to } = selection;
  const own = ownItem($from);
  if (!own) return false;
  // the outermost list the line is in, and the items the selection touches in it
  let top = own.depth - 1;
  while (top >= 2 && $from.node(top - 1).type === n.list_item) top -= 2;
  const topStart = $from.before(top), topEnd = $from.after(top);
  const touched = [{ pos: own.pos, depth: own.depth }];
  doc.nodesBetween(Math.max(from, topStart), Math.min(to, topEnd), (node, pos) => {
    if (node.type === n.list_item && pos !== own.pos && pos > topStart) {
      const begin = pos + 2, end = begin + node.firstChild.content.size;
      if (from < end && to > begin) touched.push({ pos, depth: doc.resolve(pos + 1).depth });
    }
    return !node.isTextblock;
  });
  const depth = Math.min(...touched.map((item) => item.depth));
  const taken = touched.filter((item) => item.depth === depth).sort((x, y) => x.pos - y.pos);
  const $first = doc.resolve(taken[0].pos + 1), listDepth = depth - 1;
  const a = $first.index(listDepth), b = a + taken.length - 1;
  const level = firstLevel(state, (depth - top + 1) / 2);

  const children = (node) => { const out = []; node.forEach((child) => out.push(child)); return out; };
  // (a numbered list goes on counting where it was parted)
  const rest = (list, items, index) => !items.length ? []
    : [list.type.create(list.type === n.ordered_list ? { ...list.attrs, start: list.attrs.start + index } : list.attrs, items)];
  // of the list at this depth: the items that stay before, the items taken, and the blocks that follow
  const part = (d) => {
    const list = $first.node(d), items = children(list);
    if (d === listDepth) return { before: items.slice(0, a), mid: items.slice(a, b + 1), after: rest(list, items.slice(b + 1), b + 1) };
    const index = $first.index(d), item = items[index], kids = children(item), j = $first.index(d + 1);
    const inner = part(d + 2);
    const kept = item.copy(Fragment.from([...kids.slice(0, j), ...(inner.before.length ? [kids[j].copy(Fragment.from(inner.before))] : [])]));
    return {
      before: [...items.slice(0, index), kept],
      mid: inner.mid,
      after: [...inner.after, ...kids.slice(j + 1), ...rest(list, items.slice(index + 1), index + 1)],
    };
  };
  const { before, mid, after } = part(top);
  if (mid.some((item) => !n.heading.validContent(item.firstChild.content))) return false;
  const lead = before.length ? [$first.node(top).copy(Fragment.from(before))] : [];
  const blocks = [];
  for (const block of [...mid.flatMap((item) => [n.heading.create({ level }, item.firstChild.content), ...children(item).slice(1)]), ...after]) {
    // (lists that come to stand one after the other are one list: so would they be read)
    const last = blocks[blocks.length - 1];
    if (sameList(last, block)) blocks[blocks.length - 1] = last.copy(last.content.append(block.content));
    else blocks.push(block);
  }
  const all = Fragment.from([...lead, ...blocks]);
  if (!$from.node(top - 1).canReplace($from.index(top - 1), $from.index(top - 1) + 1, all)) return false;
  if (dispatch) {
    const tr = state.tr.replaceWith(topStart, topEnd, all);
    // the caret stays in its words: an item's line and what is under it are as long as they were
    const starts = [];
    let old = taken[0].pos, now = topStart + (lead.length ? lead[0].nodeSize : 0);
    for (const item of mid) { starts.push({ old, now, size: item.nodeSize }); old += item.nodeSize; now += item.content.size; }
    const moved = (pos) => {
      if (pos < taken[0].pos) return pos;
      const within = starts.find((item) => pos > item.old && pos < item.old + item.size);
      if (within) return within.now + (pos - within.old - 1);
      return Math.min(tr.doc.content.size, pos >= topEnd ? pos + all.size - (topEnd - topStart) : now);
    };
    tr.setSelection(TextSelection.between(tr.doc.resolve(moved(selection.anchor)), tr.doc.resolve(moved(selection.head))));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// A line that is not a heading becomes one: text where it is, a list item (a bullet,
// a number, a to-do) out of its list.
const toHeading = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type !== n.paragraph) return false;
  if (ownItem($from)) return itemsToHeadings(state, dispatch);
  return setBlockType(n.heading, { level: firstLevel(state) })(state, dispatch);
};

/** A line becomes a heading (see `firstLevel` for its level); a heading grows. */
export const headingMore = (state, dispatch) => {
  const block = state.selection.$from.parent;
  if (block.type === n.heading) {
    if (block.attrs.level > 1) setBlockType(n.heading, { level: block.attrs.level - 1 })(state, dispatch);
  } else toHeading(state, dispatch);
  return true;
};

/** A heading shrinks, and past the smallest it is text again; a line that is none becomes one, as it does with `headingMore`. */
export const headingLess = (state, dispatch) => {
  const block = state.selection.$from.parent;
  if (block.type === n.heading) {
    if (block.attrs.level < 6) setBlockType(n.heading, { level: block.attrs.level + 1 })(state, dispatch);
    else setBlockType(n.paragraph)(state, dispatch);
  } else toHeading(state, dispatch);
  return true;
};

/** Backspace before the first letter of a heading (or in one with none): it is text. */
export const headingToText = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset || $from.parent.type !== n.heading) return false;
  return setBlockType(n.paragraph)(state, dispatch);
};

// ── lists ─────────────────────────────────────────────────────────────────────────

/** Whether the caret is in a to-do's own line or in a paragraph right under it. */
export function inTodo($pos) {
  const item = itemAround($pos);
  return !!item && !!item.node.attrs.task && $pos.depth === item.depth + 1 && $pos.parent.type === n.paragraph;
}

/** Whether an item is a step of another: its list is under another item's line. */
function isStep($pos, item) {
  return item.depth >= 4 && $pos.node(item.depth - 2).type === n.list_item;
}

/**
 * Enter in a to-do's line, or in a line under it: another line under the to-do, to
 * say more about it. What is written after a to-do is the to-do's until it is taken
 * out from under it (Shift-Tab). Enter in a line under it that is still empty makes
 * that line the next to-do; a to-do with no words yet is left as any empty item is.
 *
 * A to-do that is a step of another item (it is indented under that item's line) is
 * not written about in this way: Enter in its line makes the next step, as Enter in
 * a bullet makes the next bullet. With `steps`, every to-do is taken for a step: the
 * text is what is written under a to-do somewhere else.
 *
 * Nor is a to-do that is done: there is no more to say about it, so Enter in its
 * line makes the next to-do. At the end of its line that one comes after all that
 * is under the done one, which keeps what was written about it.
 */
export const todoEnter = (steps) => (state, dispatch) => {
  const { $from, $to } = state.selection;
  if (!inTodo($from) || !$from.sameParent($to)) return false;
  const item = ownItem($from);
  if (item && (steps || isStep($from, item))) return false;
  if (item && item.node.attrs.task === "done" && $from.parent.content.size > 0) {
    // (in the middle of its line, or with nothing under it, it is split as any item is)
    if ($from.parentOffset < $from.parent.content.size || item.node.childCount === 1) return false;
    if (dispatch) {
      const at = item.pos + item.node.nodeSize;
      const tr = state.tr.insert(at, n.list_item.create({ ...item.node.attrs, task: "open" }, n.paragraph.create()));
      dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 2)).scrollIntoView());
    }
    return true;
  }
  if ($from.parent.content.size > 0) return splitBlock(state, dispatch);
  if (item) return false;
  const around = itemAround($from), before = $from.before();
  const next = [{ type: n.list_item, attrs: { ...around.node.attrs, task: "open" } }];
  if (!canSplit(state.doc, before, 1, next)) return false;
  if (dispatch) dispatch(state.tr.split(before, 1, next).scrollIntoView());
  return true;
};

export const underTodo = todoEnter(false);

/**
 * The list items whose markers a selection takes with it, as `{ from, to, first, last }`.
 * The item it begins in is one (`first`) when the selection begins with the item's
 * first word and goes on past the item's first lines; so is every item after, whose
 * marker the selection passes on the way to words of the item. `last`: the selection
 * ends in the item's first lines.
 */
export function itemsTaken(state) {
  const { selection } = state, { $from, from, to } = selection;
  if (!(selection instanceof TextSelection) || selection.empty) return [];
  const taken = [];
  if (!$from.parentOffset && $from.depth >= 2 && $from.node(-1).type === n.list_item && $from.index(-1) === 0 && to > $from.end()) {
    taken.push({ from: $from.before(-1), to: $from.after(-1), first: true, last: false });
  }
  state.doc.nodesBetween(from, to, (node, pos) => {
    // (pos + 2: where the words of the item begin)
    if (node.type === n.list_item && from < pos + 2 && to > pos + 2) {
      taken.push({ from: pos, to: pos + node.nodeSize, first: false, last: to <= pos + 1 + node.firstChild.nodeSize });
    }
    return !node.isTextblock;
  });
  return taken;
}

/**
 * What is pasted in a to-do's line or under it stays under the to-do: a list (or
 * anything else that is more than words for the line) is put under it whole, where
 * it would otherwise carry on the list the to-do is in.
 */
export function pastedUnderTodo(slice, state) {
  if (!inTodo(state.selection.$from) || (slice.openStart === 0 && slice.openEnd === 0)) return slice;
  // (words for the line: one run of text, however it was wrapped where it was copied)
  let node = slice.content, depth = 0;
  while (node.childCount === 1 && !node.firstChild.isTextblock) { node = node.firstChild; depth++; }
  if (node.childCount === 1 && slice.openStart > depth && slice.openEnd > depth) return slice;
  const first = slice.content.firstChild;
  if (first && first.type === n.paragraph) return slice;
  // (items that came without their list are a list all the same)
  let bare = slice.content.childCount > 0;
  slice.content.forEach((child) => { if (child.type !== n.list_item) bare = false; });
  return new Slice(bare ? Fragment.from(n.bullet_list.create(null, slice.content)) : slice.content, 0, 0);
}

/**
 * Enter in a list item: a new item of its kind. An item with no words yet, the last
 * of a list under another item, comes out a level, and is there what that item is
 * (a to-do among to-dos).
 */
export const splitItem = (state, dispatch) => {
  // (a paragraph under an item's line is split as any paragraph is)
  const { $from } = state.selection, item = ownItem($from);
  if (!item) return false;
  const split = splitListItem(n.list_item, { task: item.node.attrs.task ? "open" : null });
  const over = item.depth >= 4 && $from.node(item.depth - 2);
  if (!dispatch || $from.parent.content.size || !over || over.type !== n.list_item || !over.attrs.task) return split(state, dispatch);
  return split(state, (tr) => {
    const now = itemAround(tr.selection.$from);
    if (now && !now.node.attrs.task) tr.setNodeMarkup(now.pos, null, { ...now.node.attrs, task: "open" });
    dispatch(tr);
  });
};

// The first item of a list that comes straight after another list goes under that
// list's last item.
const itemUnderListBefore = (state, dispatch) => {
  const { $from } = state.selection, item = ownItem($from);
  if (!item) return false;
  const depth = item.depth - 1, list = $from.node(depth);
  if ($from.index(depth) !== 0) return false;
  const index = $from.index(depth - 1), before = index > 0 && $from.node(depth - 1).child(index - 1);
  if (!isList(before)) return false;
  if (dispatch) {
    const listPos = $from.before(depth), alone = list.childCount === 1;
    const tr = state.tr.delete(alone ? listPos : item.pos, alone ? listPos + list.nodeSize : item.pos + item.node.nodeSize);
    // (a list of this kind that is already under that item takes it)
    const tail = before.lastChild.lastChild, into = isList(tail) && tail.type === list.type;
    const at = listPos - 2 - (into ? 1 : 0);
    const attrs = list.type === n.ordered_list ? { ...list.attrs, start: 1 } : list.attrs;
    tr.insert(at, into ? item.node : list.type.create(attrs, item.node));
    tr.setSelection(TextSelection.create(tr.doc, at + (into ? 0 : 1) + ($from.pos - item.pos)));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// The lines that are not items' own (text, a quote, code, a table) and come straight
// after a list go under that list's last item: the line the caret is in, or every
// line the selection reaches into, in their order, from the first of them that has
// a list before it. The lists they stood between are one again.
const blocksUnderListBefore = (state, dispatch) => {
  const { $from, $to } = state.selection, range = $from.blockRange($to);
  if (!range || isList(range.parent)) return false;
  const parent = range.parent, inside = $from.start(range.depth);
  let index = range.startIndex, from = range.start;
  while (index < range.endIndex && !(index > 0 && isList(parent.child(index - 1)))) from += parent.child(index++).nodeSize;
  if (index >= range.endIndex) return false;
  if (dispatch) {
    const before = parent.child(index - 1), blocks = parent.content.cut(from - inside, range.end - inside);
    const tr = state.tr.delete(from, range.end).insert(from - 2, blocks);
    const next = range.endIndex < parent.childCount && parent.child(range.endIndex), seam = from + blocks.size;
    if (next && next.type === before.type && canJoin(tr.doc, seam)) tr.join(seam);
    // (what was selected is selected still, where it is now)
    const moved = (pos) => (pos >= from ? pos - 2 : pos);
    tr.setSelection(TextSelection.between(tr.doc.resolve(moved(state.selection.anchor)), tr.doc.resolve(moved(state.selection.head))));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// A line under an item's own line comes out from under it, with what follows it
// there: it stands after the item, and the items after it are a list of their own.
// `depth` is that line's (the caret's, or the first line a selection reaches into).
const blockOutOfItem = (state, dispatch, depth = state.selection.$from.depth) => {
  const { $from } = state.selection;
  if (depth < 3 || $from.node(depth - 1).type !== n.list_item || $from.index(depth - 1) === 0) return false;
  if (dispatch) {
    const item = $from.node(depth - 1), list = $from.node(depth - 2), index = $from.index(depth - 2);
    const start = $from.before(depth), end = $from.end(depth - 1);
    const blocks = item.content.cut(start - $from.start(depth - 1));
    const tr = state.tr.delete(start, end);
    let at = tr.mapping.map($from.after(depth - 1));
    if (index < list.childCount - 1) {
      tr.split(at, 1);
      // (a numbered list goes on counting where it was parted)
      if (list.type === n.ordered_list) tr.setNodeMarkup(at + 1, null, { ...list.attrs, start: list.attrs.start + index + 1 });
    }
    at += 1;
    tr.insert(at, blocks);
    // (the caret, or what was selected, is where it was in what came out)
    const moved = (pos) => at + Math.min(Math.max(pos, start), end) - start;
    tr.setSelection(TextSelection.between(tr.doc.resolve(moved(state.selection.anchor)), tr.doc.resolve(moved(state.selection.head))));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// A selection that reaches from one line into another: what Tab and Shift-Tab do
// with those lines. Items of one list go in or out together, as one does; an item
// selected with what is under it goes as that item; lines that are not items' own
// go under the list before them, or come out from under their item.
const reaches = (state) => !state.selection.$from.sameParent(state.selection.$to);

const selectionIn = (state, dispatch) => {
  const { $from, $to } = state.selection, range = $from.blockRange($to);
  if (!range) return false;
  if (isList(range.parent)) return sinkListItem(n.list_item)(state, dispatch);
  if (range.parent.type === n.list_item && range.startIndex === 0) return sinkListItem(n.list_item)(state, dispatch) || itemUnderListBefore(state, dispatch);
  return blocksUnderListBefore(state, dispatch);
};

const selectionOut = (state, dispatch) => {
  const { $from, $to } = state.selection, range = $from.blockRange($to);
  if (!range) return false;
  // (an item that is under no other stays an item: see `outdent`)
  const under = (depth) => depth >= 2 && $from.node(depth - 2).type === n.list_item;
  if (isList(range.parent)) return under(range.depth + 1) && liftListItem(n.list_item)(state, dispatch);
  if (range.parent.type !== n.list_item) return false;
  if (range.startIndex === 0) return under(range.depth) && liftListItem(n.list_item)(state, dispatch);
  return blockOutOfItem(state, dispatch, range.depth + 1);
};

/**
 * Tab, wherever the caret is in the line: the line goes under the item before it.
 * A list item goes under the item above it; text (or the first item of a list)
 * that follows a list goes under that list's last item. With a selection that
 * reaches into more lines than one, all of those lines go (`selectionIn`).
 */
export const indent = (state, dispatch) => {
  if (reaches(state)) return selectionIn(state, dispatch);
  if (!ownItem(state.selection.$from)) return blocksUnderListBefore(state, dispatch);
  return sinkListItem(n.list_item)(state, dispatch) || itemUnderListBefore(state, dispatch);
};

/**
 * Shift-Tab, wherever the caret is in the line: the line comes out from under the
 * item it is under. An item that is under no other stays an item: it would lose its
 * bullet, its number or its to-do, and so would what is under it (the keys for the
 * kind of a line do that, when it is meant). With a selection that reaches into
 * more lines than one, all of those lines come out (`selectionOut`).
 */
export const outdent = (state, dispatch) => {
  if (reaches(state)) return selectionOut(state, dispatch);
  const { $from } = state.selection, item = ownItem($from);
  if (!item) return blockOutOfItem(state, dispatch);
  if (item.depth < 3 || $from.node(item.depth - 2).type !== n.list_item) return false;
  return liftListItem(n.list_item)(state, dispatch);
};

const UNDONE = ["open", "ready", "doing", "testing"];

/**
 * The to-do box of an item, clicked: what is not done yet (open, ready, being done,
 * being tested) is done, and anything else is open again. With Option it is dropped
 * (or open again); with `plan` it is planned a step further: open → ready → being
 * done → being tested → open.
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

// (lines selected from outside a table into it, or out of code, are lines: Tab is
// not the table's or the code's then)
const tableOf = ($pos) => {
  for (let depth = $pos.depth; depth > 0; depth--) if ($pos.node(depth).type === n.table) return $pos.before(depth);
  return null;
};
const inOneTable = (command) => (state, dispatch) => tableOf(state.selection.$anchor) === tableOf(state.selection.$head) && command(state, dispatch);
const inOneLine = (command) => (state, dispatch) => !reaches(state) && command(state, dispatch);

export const tab = chainCommands(inOneTable(tableTab(1)), inOneLine(codeIndent), indent, () => true);
export const backTab = chainCommands(inOneTable(tableTab(-1)), inOneLine(codeOutdent), outdent, () => true);
export const enter = chainCommands(lineToCode, lineToTable, tableEnter, underTodo, splitItem);
