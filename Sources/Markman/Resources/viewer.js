// SPDX-License-Identifier: GPL-3.0-only
//
// Markman's page. The native shell calls renderMarkdown with the file's text.
//
// Where the shell has loaded the editor (editor.js) the document is edited in
// place: see Editing, at the end. Where it has not (Linux with --read-only) the
// document is shown as HTML, and the first two parts of this file apply.
//
// Shown as HTML, rendering keeps, for every top-level block, the span of the
// Markdown source it came from. Copy then hands back that source rather than the
// plain text WebKit would extract from the HTML: the document is Markdown already.

const PURIFY_OPTIONS = {
  FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'base'],
  FORBID_ATTR: ['style', 'srcset'],
  ADD_DATA_URI_TAGS: ['img']
};

const pageOptions = window.markmanOptions || {};
const editing = !!window.MarkdownEditor && pageOptions.editable !== false;
let editor = null;  // the editor, once the document is in it
let corrections = '';  // the list of typos to correct while typing, if the shell has one

let source = '';   // the Markdown as marked lexed it (line endings normalised)
let blocks = [];   // one entry per top-level token that rendered something

const showMarkdown = (markdown) => {
  const y = window.scrollY;
  source = markdown.replace(/\r\n|\r/g, '\n');
  const options = { ...marked.getDefaults(), gfm: true };
  const fragment = document.createDocumentFragment();
  blocks = [];
  let cursor = 0;
  for (const token of marked.lexer(source, options)) {
    // Top-level raws are verbatim slices of the source, in order.
    let start = source.indexOf(token.raw, cursor);
    if (start < 0) start = cursor;
    const end = start + token.raw.length;
    cursor = end;
    if (token.type === 'space' || token.type === 'def') continue;
    const template = document.createElement('template');
    template.innerHTML = DOMPurify.sanitize(marked.parser([token], options), PURIFY_OPTIONS);
    const nodes = [...template.content.childNodes].filter((node) => node.nodeType === 1 || node.textContent.trim());
    if (nodes.length) blocks.push({ token, start, end, nodes, rendered: template.content.textContent });
    fragment.append(template.content);
  }
  document.getElementById('content').replaceChildren(fragment);
  document.querySelectorAll('table').forEach(table => {
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', 'Scrollable table');
    table.before(wrapper); wrapper.append(table);
  });
  document.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((heading) => {
    const base = heading.textContent.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu,'').replace(/\s/g,'-') || 'section';
    let id = base, n = 1;
    while (document.getElementById(id)) id = `${base}-${n++}`;
    heading.id = id;
  });
  // Avoid subpixel scroll rounding on every refresh when the position is unchanged.
  if (window.scrollY !== y) window.scrollTo(0,y);
};

// ---- Selection to source -------------------------------------------------
//
// A block's rendered text is matched, character by character and ignoring
// whitespace, against the text marked's token tree predicts for it; every
// predicted character knows the source offsets it came from. The selection's
// end points become offsets into the block's text, then source offsets. Spans
// of markup that a selection covers completely (a bold run, a link, a list
// item, a fenced code block, a whole heading) extend the copy to include their
// markers, and a selection starting at the first text of a line takes the
// line's marker ("- ", "> ", "# ") with it.

// A region is a string plus a function mapping its offsets to source offsets.
// locate() finds `raw` inside the region, as a whole or line by line (marked
// returns nested content with list indentation and "> " markers removed), and
// returns the region that `raw` itself forms.
function locate(raw, region) {
  const pieces = [];
  let cursor = region.cursor;
  let at = region.text.indexOf(raw, cursor);
  if (at >= 0) {
    pieces.push({ from: 0, to: raw.length, at });
    cursor = at + raw.length;
  } else {
    let offset = 0;
    for (const line of raw.split('\n')) {
      if (line) {
        at = region.text.indexOf(line, cursor);
        if (at >= 0) {
          pieces.push({ from: offset, to: offset + line.length, at });
          cursor = at + line.length;
        }
      }
      offset += line.length + 1;
    }
  }
  if (pieces.length) region.cursor = cursor;
  const anchor = region.map(region.cursor);
  const map = (i) => {
    if (!pieces.length) return anchor;
    let piece = pieces[0];
    for (const candidate of pieces) { if (candidate.from <= i) piece = candidate; else break; }
    const j = Math.min(Math.max(i, piece.from), piece.to);
    return region.map(piece.at + (j - piece.from));
  };
  return { text: raw, map, cursor: 0 };
}

const ENTITY = /&(#\d{1,7}|#[xX][a-fA-F0-9]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const decoder = document.createElement('textarea');
function decodeEntity(entity) {
  decoder.innerHTML = entity;
  return decoder.value === entity ? null : decoder.value;
}

// Append the non-whitespace characters of `text` (found inside `region`) to
// `chars`, each with the source offsets it occupies. Entities are decoded the
// way WebKit will show them, except in code, which marked escapes itself.
function emit(text, region, chars, decode) {
  const own = locate(text, { text: region.text, map: region.map, cursor: 0 });
  for (let k = 0; k < text.length;) {
    let shown = text[k], length = 1;
    if (decode && shown === '&') {
      ENTITY.lastIndex = k;
      const match = ENTITY.exec(text);
      const decoded = match && decodeEntity(match[0]);
      if (decoded) { shown = decoded; length = match[0].length; }
    }
    const start = own.map(k), end = own.map(k + length);
    for (const unit of shown) if (!/\s/.test(unit)) chars.push({ ch: unit, start, end });
    k += length;
  }
}

const CONTAINERS = new Set(['strong', 'em', 'del', 'link', 'codespan',
  'heading', 'paragraph', 'text', 'code', 'blockquote', 'list', 'list_item', 'table']);

function walk(token, region, chars, spans) {
  const own = locate(token.raw, region);
  const first = chars.length;
  switch (token.type) {
    case 'text':
      if (token.tokens) for (const child of token.tokens) walk(child, own, chars, spans);
      else emit(token.text, own, chars, true);
      break;
    case 'escape':   // "\*" shows as "*": keep the backslash with it
      chars.push({ ch: token.text, start: own.map(0), end: own.map(token.raw.length) });
      break;
    case 'codespan':
    case 'code':
      emit(token.text, own, chars, false);
      break;
    case 'table': {
      for (const cell of token.header) walkCell(cell, own, chars, spans);
      // Past the rest of the header row and the delimiter row.
      let newline = own.text.indexOf('\n', own.cursor);
      if (newline >= 0) newline = own.text.indexOf('\n', newline + 1);
      own.cursor = newline >= 0 ? newline + 1 : own.text.length;
      for (const row of token.rows) for (const cell of row) walkCell(cell, own, chars, spans);
      break;
    }
    case 'list':
      for (const item of token.items) walk(item, own, chars, spans);
      break;
    case 'image':
    case 'html':     // tags only, when inline; block-level html is handled whole
      break;
    default:
      for (const child of token.tokens || []) walk(child, own, chars, spans);
  }
  // A span of markup worth taking whole; a leaf text token is no such thing.
  if (chars.length > first && CONTAINERS.has(token.type) && (token.type !== 'text' || token.tokens)) {
    spans.push({ first, last: chars.length - 1, start: own.map(0), end: own.map(token.raw.length) });
  }
}

function walkCell(cell, region, chars, spans) {
  if (!cell.tokens || !cell.tokens.length) return;
  const own = locate(cell.text, region);
  for (const child of cell.tokens) walk(child, own, chars, spans);
}

function blockRange(block) {
  const range = document.createRange();
  range.setStartBefore(block.nodes[0]);
  range.setEndAfter(block.nodes[block.nodes.length - 1]);
  return range;
}

// Predict the block's characters and pair them with the rendered ones.
function analyse(block) {
  if (block.pairs) return;
  const chars = [], spans = [];
  if (block.token.type === 'html') {
    // Opaque: any part of it copies the whole block.
    for (const unit of block.rendered) if (!/\s/.test(unit)) chars.push({ ch: unit, start: block.start, end: block.end });
  } else {
    walk(block.token, { text: source, map: (i) => i, cursor: block.start }, chars, spans);
  }
  const text = blockRange(block).toString();
  const actual = [];
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) actual.push({ ch: text[i], offset: i });
  const pairs = new Array(actual.length).fill(-1);
  const matches = (a, p) => {
    const n = Math.min(3, actual.length - a, chars.length - p);
    if (n <= 0) return false;
    for (let k = 0; k < n; k++) if (actual[a + k].ch !== chars[p + k].ch) return false;
    return true;
  };
  for (let a = 0, p = 0; a < actual.length && p < chars.length;) {
    if (actual[a].ch === chars[p].ch) { pairs[a] = p; a++; p++; continue; }
    // Resync after a rare disagreement (an entity the two sides decode differently).
    let step = 0;
    for (let d = 1; d <= 16 && !step; d++) {
      if (matches(a + d, p)) { a += d; step = d; }
      else if (matches(a, p + d)) { p += d; step = d; }
    }
    if (!step) { a++; p++; }
  }
  Object.assign(block, { chars, spans, text, actual, pairs });
}

// Which predicted characters of `block` the selection covers, or null.
function coverage(block, range) {
  analyse(block);
  const whole = blockRange(block);
  let from = 0, to = block.text.length;
  if (range.compareBoundaryPoints(Range.START_TO_START, whole) > 0) {
    const head = whole.cloneRange();
    head.setEnd(range.startContainer, range.startOffset);
    from = head.toString().length;
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, whole) < 0) {
    const head = whole.cloneRange();
    head.setEnd(range.endContainer, range.endOffset);
    to = head.toString().length;
  }
  let first = -1, last = -1;
  for (let a = 0; a < block.actual.length && first < 0; a++) {
    if (block.actual[a].offset >= from && block.pairs[a] >= 0) first = block.pairs[a];
  }
  for (let a = block.actual.length - 1; a >= 0 && last < 0; a--) {
    if (block.actual[a].offset < to && block.pairs[a] >= 0) last = block.pairs[a];
  }
  return first >= 0 && last >= first ? { first, last } : null;
}

function sourceStart(block, { first, last }) {
  const chars = block.chars;
  let start = chars[first].start;
  for (const span of block.spans) if (span.first === first && span.last <= last) start = Math.min(start, span.start);
  if (block.token.type !== 'table') {
    // First text on its source line: take the line's marker along.
    const lineStart = source.lastIndexOf('\n', chars[first].start - 1) + 1;
    const previous = first ? chars[first - 1] : null;
    if ((!previous || previous.end <= lineStart) && source.slice(lineStart, chars[first].start).trim()) {
      start = Math.min(start, lineStart);
    }
  }
  return start;
}

function sourceEnd(block, { first, last }) {
  let end = block.chars[last].end;
  for (const span of block.spans) if (span.last === last && span.first >= first) end = Math.max(end, span.end);
  return end;
}

window.markmanSelectionMarkdown = () => {
  if (editor) return editor.selectionMarkdown();
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount || !blocks.length) return null;
  const range = selection.getRangeAt(0);
  const hit = blocks.filter((block) => block.nodes.some((node) => range.intersectsNode(node)));
  let head = null, tail = null;
  while (hit.length && !head) { head = coverage(hit[0], range); if (!head) hit.shift(); }
  while (hit.length && !tail) { tail = coverage(hit[hit.length - 1], range); if (!tail) hit.pop(); }
  if (!hit.length) return null;
  const firstBlock = hit[0], lastBlock = hit[hit.length - 1];
  const cell = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('td, th');
  const oneCell = firstBlock === lastBlock && firstBlock.token.type === 'table'
    && cell(range.startContainer) && cell(range.startContainer) === cell(range.endContainer);
  let start = firstBlock.token.type === 'table' && !oneCell ? firstBlock.start : sourceStart(firstBlock, head);
  let end = lastBlock.token.type === 'table' && !oneCell ? lastBlock.end : sourceEnd(lastBlock, tail);
  // Everything selected: the whole document, link definitions and all.
  if (firstBlock === blocks[0] && start <= firstBlock.start
      && lastBlock === blocks[blocks.length - 1] && end >= lastBlock.end) { start = 0; end = source.length; }
  const text = source.slice(start, end).replace(/^\n+/, '').replace(/\n+$/, '');
  return text || null;
};

document.addEventListener('copy', (event) => {
  if (editor) return;   // the editor puts Markdown on the clipboard itself
  let markdown = null;
  try { markdown = window.markmanSelectionMarkdown(); } catch (error) { console.error('markman copy', error); }
  if (markdown === null) return;   // nothing mappable: WebKit's own copy
  event.preventDefault();
  event.clipboardData.setData('text/plain', markdown);
});

// ---- Link labels ---------------------------------------------------------
//
// For following links from the keyboard, the way terminals do it: the shell
// asks for labels, every link in view gets a short one, and typing a label
// picks its link. The shell owns the keys and what a pick does; this side
// only draws, and says which link each label stands for.

const LABEL_LETTERS = 'sadfjklewcmpgh';   // home row first

function labelNames(count) {
  // All the same length, so no label is the beginning of another.
  let length = 1;
  while (LABEL_LETTERS.length ** length < count) length++;
  return Array.from({ length: count }, (_, index) => {
    let name = '';
    for (let i = 0, n = index; i < length; i++, n = Math.floor(n / LABEL_LETTERS.length)) {
      name = LABEL_LETTERS[n % LABEL_LETTERS.length] + name;
    }
    return name;
  });
}

window.markmanLinkLabels = {
  // Label the links in view. Returns [{label, href, raw}]: href is resolved
  // against the document, raw is the link as written.
  show() {
    this.hide();
    const inView = (rect) => rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
    const links = [];
    for (const anchor of document.querySelectorAll('#content a[href]')) {
      const rect = [...anchor.getClientRects()].find(inView);
      if (rect) links.push({ anchor, rect });
    }
    if (!links.length) return [];
    const names = labelNames(links.length);
    const layer = document.createElement('div');
    layer.id = 'markman-link-labels';
    links.forEach(({ rect }, index) => {
      const label = document.createElement('span');
      label.className = 'markman-link-label';
      label.textContent = names[index];
      label.style.left = `${rect.left + scrollX}px`;
      label.style.top = `${rect.top + scrollY}px`;
      layer.append(label);
    });
    document.body.append(layer);
    return links.map(({ anchor }, index) => (
      { label: names[index], href: anchor.href, raw: anchor.getAttribute('href') }));
  },
  // Fade the labels that no longer match what has been typed.
  filter(typed) {
    for (const label of document.querySelectorAll('.markman-link-label')) {
      label.classList.toggle('dim', !label.textContent.startsWith(typed));
    }
  },
  hide() {
    document.getElementById('markman-link-labels')?.remove();
  }
};

let toastTimer = 0;
window.markmanToast = (text) => {
  let toast = document.getElementById('markman-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'markman-toast';
    toast.setAttribute('role', 'status');
    document.body.append(toast);
  }
  toast.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.remove(), 2500);
};

// ---- Editing -------------------------------------------------------------
//
// The document in the editor. The shell is told when it has unsaved changes and
// when a link is to be opened; through window.markman it asks for the text to
// save, says that it was saved, and runs the commands of its menus.

const tell = (message) => window.webkit?.messageHandlers?.markman?.postMessage(message);
const keeper = window.webkit?.messageHandlers?.clipboard;
let dirty = false;

// HTML written in the document is shown, cleaned, and never run.
const rawHtml = (text) => DOMPurify.sanitize(marked.parse(text, { gfm: true }), PURIFY_OPTIONS);

const changed = () => {
  const now = editor.isDirty();
  if (now !== dirty) { dirty = now; tell({ dirty }); }
};

const editMarkdown = (markdown) => {
  const y = window.scrollY;
  if (editor) editor.setMarkdown(markdown);
  else editor = MarkdownEditor.create(document.getElementById('content'), {
    markdown, rawHtml, editable: true, copy: 'markdown', corrections,
    // what the mouse selects is copied; the shell keeps what the clipboard held before
    copyOnSelect: true, clipboardKeeper: keeper && ((what) => keeper.postMessage(what)),
    // ⌥⇧[ and ⌥⇧]: the last two words typed are a typo and its correction (or two
    // word endings). The editor has put the correction in; the shell has the list learn it.
    onLearn: (learned) => (learned.error ? window.markmanToast(learned.error) : tell({ learn: { key: learned.key, line: learned.line, cased: learned.cased } })),
    onChange: changed,
    onOpenLink: (href) => tell({ open: new URL(href, document.baseURI).href }),
  });
  dirty = false; tell({ dirty });
  // Avoid subpixel scroll rounding on every refresh when the position is unchanged.
  if (window.scrollY !== y) window.scrollTo(0, y);
};

window.renderMarkdown = (markdown) => {
  (editing ? editMarkdown : showMarkdown)(markdown);
  window.markman.renders++;
};

window.markman = {
  renders: 0,
  get editor() { return editor; },
  markdown: () => editor.getMarkdown(),
  saved() { editor.markSaved(); changed(); },
  run: (name) => editor.run(name),
  corrections(text) { corrections = text || ''; if (editor) editor.setCorrections(corrections); },
};
