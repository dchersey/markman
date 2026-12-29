// SPDX-License-Identifier: GPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, TextSelection } from "prosemirror-state";
import { Slice } from "prosemirror-model";
import { history, undo } from "prosemirror-history";
import { chainCommands, splitBlock } from "prosemirror-commands";
import { tableEditing } from "prosemirror-tables";
import { parseMarkdown } from "../src/parse.js";
import { fragmentMarkdown, serializeDoc } from "../src/serialize.js";
import { autolink } from "../src/typing.js";
import * as c from "../src/commands.js";

// A document under edit, without a screen: commands run on its state.
class Doc {
  constructor(markdown, options = {}) {
    const read = parseMarkdown(markdown, options);
    this.source = read.source;
    this.state = EditorState.create({ doc: read.doc, plugins: [history(), tableEditing(), autolink] });
  }
  /** Puts the caret after the first occurrence of `text` (or selects from it to `until`). */
  at(text, until) {
    const find = (needle, end) => {
      let found = null;
      this.state.doc.descendants((node, pos) => {
        if (found === null && node.isText && node.text.includes(needle)) found = pos + node.text.indexOf(needle) + (end ? needle.length : 0);
      });
      assert.notEqual(found, null, `"${needle}" is in the document`);
      return found;
    };
    const anchor = find(text, !until), head = until ? find(until, true) : anchor;
    this.state = this.state.apply(this.state.tr.setSelection(TextSelection.create(this.state.doc, anchor, head)));
    return this;
  }
  run(command) {
    const done = command(this.state, (tr) => { this.state = this.state.apply(tr); });
    assert.ok(done, "the command applies here");
    return this;
  }
  type(text) { this.state = this.state.apply(this.state.tr.insertText(text)); return this; }
  get markdown() {
    const written = serializeDoc(this.state.doc, this.source);
    this.source = written.source;
    return written.text;
  }
}

test("an edit to one block leaves every other block as it was written", () => {
  const before = "# Title\n\n*   odd   bullet\n*   second\n\nfirst para\nwrapped line\n\n| a|b |\n|-|-|\n|1|2|\n\n__bold__ and _em_ end\n";
  const doc = new Doc(before).at("first para").type(" EDITED");
  assert.equal(doc.markdown, before.replace("first para", "first para EDITED"));
});

test("undoing an edit gives the file back exactly", () => {
  const before = "*   odd   bullet\n*   second\n\n__bold__ text\n";
  const doc = new Doc(before).at("odd").type("XX").at("bold").type("YY");
  doc.run(undo).run(undo);
  assert.equal(doc.markdown, before);
});

test("an edit saved and then undone is written as the block was first read", () => {
  const before = "intro\n\n__bold__ text\n\nend\n";
  const doc = new Doc(before).at("bold").type("YY");
  assert.equal(doc.markdown, "intro\n\n**boldYY** text\n\nend\n");
  doc.run(undo);
  assert.equal(doc.markdown, before);
});

test("editing one item of a list leaves the other items as they were written", () => {
  const before = "*   one   spaced\n*   two   spaced\n*   three\n";
  const doc = new Doc(before).at("three").type("!");
  assert.equal(doc.markdown, "*   one   spaced\n*   two   spaced\n* three!\n");
});

test("a new item inside a numbered list renumbers the ones after it", () => {
  const doc = new Doc("1. one\n2. two\n3. three\n").at("one").run(c.enter).type("new");
  assert.equal(doc.markdown, "1. one\n2. new\n3. two\n4. three\n");
});

test("numbering past nine keeps what an item holds inside it", () => {
  const items = Array.from({ length: 9 }, (_, i) => `${i + 1}. item ${i + 1}`).join("\n");
  const doc = new Doc(items + "\n   - nested under nine\n").at("item 1").run(c.enter).type("new");
  const out = doc.markdown;
  assert.match(out, /\n10\. item 9\n    - nested under nine\n$/);
  assert.equal(new Doc(out).state.doc.firstChild.lastChild.childCount, 2);
});

test("a heading is made text by the first press, either way, and the round goes on from there", () => {
  for (const direction of [1, -1]) {
    const doc = new Doc("# Title\n\n### Head\n\nafter\n").at("Head").run(c.cycleKind(direction));
    assert.equal(doc.markdown, "# Title\n\nHead\n\nafter\n");
    assert.equal(doc.run(c.cycleKind(direction)).markdown, direction > 0 ? "# Title\n\n- Head\n\nafter\n" : "# Title\n\n```\nHead\n```\n\nafter\n");
  }
  // in a quote it is the quote's text, and stays in it
  const said = new Doc("> ## Head\n").at("Head").run(c.cycleKind(1));
  assert.equal(said.markdown, "> Head\n");
  // every heading of a selection, and one undo takes it back
  const both = new Doc("## One\n\n### Two\n\nafter\n").at("One", "Two").run(c.cycleKind(1));
  assert.equal(both.markdown, "One\n\nTwo\n\nafter\n");
  assert.equal(both.run(undo).markdown, "## One\n\n### Two\n\nafter\n");
});

test("the kind of a line goes round: text, bullet, number, to-do, quote, code, text", () => {
  const doc = new Doc("line\n").at("line");
  const seen = [];
  for (let i = 0; i < 6; i++) seen.push(doc.run(c.cycleKind(1)).markdown);
  assert.deepEqual(seen, ["- line\n", "1. line\n", "- [ ] line\n", "> line\n", "```\nline\n```\n", "line\n"]);
  const back = [];
  for (let i = 0; i < 6; i++) back.push(doc.run(c.cycleKind(-1)).markdown);
  assert.deepEqual(back, ["```\nline\n```\n", "> line\n", "- [ ] line\n", "1. line\n", "- line\n", "line\n"]);
});

test("a selection of lines changes kind together, and becomes one code block", () => {
  const doc = new Doc("one\n\ntwo\n\nthree\n").at("one", "two");
  assert.equal(doc.run(c.cycleKind(1)).markdown, "- one\n- two\n\nthree\n");
  assert.equal(doc.run(c.cycleKind(1)).markdown, "1. one\n2. two\n\nthree\n");
  assert.equal(doc.run(c.cycleKind(1)).markdown, "- [ ] one\n- [ ] two\n\nthree\n");
  doc.run(c.cycleKind(1));
  // (in the code an empty line parts them, as in the file: made text again, they are two)
  assert.equal(doc.run(c.cycleKind(1)).markdown, "```\none\n\ntwo\n```\n\nthree\n");
  assert.equal(doc.run(c.cycleKind(1)).markdown, "one\n\ntwo\n\nthree\n");
  // and they go on changing together
  assert.equal(doc.run(c.cycleKind(1)).markdown, "- one\n- two\n\nthree\n");
});

test("the lines of a paragraph stay together through every kind, both ways round", () => {
  const caret = (doc) => { const { $from } = doc.state.selection; return $from.parent.textBetween(0, $from.parentOffset, "\n", "\n"); };
  const doc = new Doc("One two  \nBuckle my shoe\n\nafter\n").at("Buckle");
  const round = ["- One two  \n  Buckle my shoe\n", "1. One two  \n   Buckle my shoe\n", "- [ ] One two  \n  Buckle my shoe\n", "> One two  \n> Buckle my shoe\n", "```\nOne two\nBuckle my shoe\n```\n", "One two  \nBuckle my shoe\n"];
  for (const written of round) {
    assert.equal(doc.run(c.cycleKind(1)).markdown, written + "\nafter\n");
    // (the caret is where it was in the words)
    assert.equal(caret(doc), "One two\nBuckle");
  }
  for (const written of [...round].reverse().slice(1).concat(round.at(-1))) {
    assert.equal(doc.run(c.cycleKind(-1)).markdown, written + "\nafter\n");
    assert.equal(caret(doc), "One two\nBuckle");
  }
  // from one kind straight to another
  for (const [kind, written] of [["bullet", round[0]], ["code", round[4]], ["quote", round[3]], ["code", round[4]], ["bullet", round[0]]]) {
    assert.equal(doc.run(c.toggleKind(kind)).markdown, written + "\nafter\n");
  }
  // where every newline of the file is a line break, they are written as newlines
  const breaks = new Doc("One two\nBuckle my shoe\n", { breaks: true }).at("Buckle");
  assert.equal(breaks.run(c.toggleKind("code")).markdown, "```\nOne two\nBuckle my shoe\n```\n");
  assert.equal(breaks.run(c.toggleKind("quote")).markdown, "> One two\n> Buckle my shoe\n");
  assert.equal(breaks.run(c.toggleKind("bullet")).markdown, "- One two\n  Buckle my shoe\n");
});

test("code with an empty line in it is two paragraphs as text, and the same code again", () => {
  const code = "```\na\nb\n\nc\n```\n\nafter\n";
  const doc = new Doc(code).at("b").run(c.cycleKind(1));
  assert.equal(doc.markdown, "a  \nb\n\nc\n\nafter\n");
  // (both are selected: what is done next is done to both)
  assert.equal(doc.run(c.cycleKind(1)).markdown, "- a  \n  b\n- c\n\nafter\n");
  assert.equal(doc.run(c.cycleKind(-1)).run(c.cycleKind(-1)).markdown, code);
  assert.equal(new Doc(code).at("b").run(c.cycleKind(-1)).run(c.cycleKind(1)).markdown, code);
});

test("a line break in the first line of a list item is written, and read back", () => {
  const written = "- One two  \n  Buckle my shoe\n- [ ] three  \n  four\n";
  const doc = new Doc(written).at("shoe").type("!");
  assert.equal(doc.markdown, written.replace("shoe", "shoe!"));
  assert.equal(new Doc("- One two\n").at("two").run(c.lineBreak).type("Buckle").markdown, "- One two  \n  Buckle\n");
  // an item with no words yet is its sign alone
  assert.equal(new Doc("- a\n").at("a").run(c.enter).markdown, "- a\n-\n");
});

test("a bullet in a star list stays a star bullet when it becomes a to-do", () => {
  assert.equal(new Doc("* a\n* b\n").at("b").run(c.toggleKind("todo")).markdown, "* a\n* [ ] b\n");
});

test("bullets or numbers are the whole list's; a to-do's box is the line's", () => {
  const doc = new Doc("* a\n* b\n* c\n").at("b");
  assert.equal(doc.run(c.toggleKind("number")).markdown, "1. a\n2. b\n3. c\n");
  // a to-do in it: the box on that line only, and for the list the file's own bullets
  assert.equal(doc.run(c.toggleKind("todo")).markdown, "* a\n* [ ] b\n* c\n");
  // numbered again, the box is gone
  assert.equal(doc.run(c.toggleKind("number")).markdown, "1. a\n2. b\n3. c\n");
  // only the list the caret is in
  const two = new Doc("- outer\n  - inner\n  - more\n").at("inner").run(c.toggleKind("number"));
  assert.equal(two.markdown, "- outer\n  1. inner\n  2. more\n");
});

test("an indented item is in a list of its own: it counts from 1, and changes kind alone", () => {
  // Tab in a numbered list: the item starts a count under the one above; the rest close up
  const doc = new Doc("1. a\n2. b\n3. c\n4. d\n").at("b").run(c.tab).at("c").run(c.tab);
  assert.equal(doc.markdown, "1. a\n   1. b\n   2. c\n2. d\n");
  // bullets for the indented items only
  assert.equal(doc.at("b").run(c.toggleKind("bullet")).markdown, "1. a\n   - b\n   - c\n2. d\n");
  // and numbers again, from 1
  assert.equal(doc.run(c.toggleKind("number")).markdown, "1. a\n   1. b\n   2. c\n2. d\n");
  // the outer list changed, the items under it keep theirs
  assert.equal(doc.at("a").run(c.toggleKind("bullet")).markdown, "- a\n  1. b\n  2. c\n- d\n");
  // a to-do among the indented ones leaves the outer list alone
  assert.equal(doc.at("c").run(c.toggleKind("todo")).markdown, "- a\n  - b\n  - [ ] c\n- d\n");
});

test("each kind of list has a key that makes it, and makes it text again", () => {
  for (const [kind, written] of [["bullet", "- line\n"], ["number", "1. line\n"], ["todo", "- [ ] line\n"]]) {
    const doc = new Doc("line\n").at("line");
    assert.equal(doc.run(c.toggleKind(kind)).markdown, written);
    assert.equal(doc.run(c.toggleKind(kind)).markdown, "line\n");
  }
  // from a heading, a quote or code, straight to the list
  assert.equal(new Doc("## Head\n").at("Head").run(c.toggleKind("number")).markdown, "1. Head\n");
  assert.equal(new Doc("> said\n").at("said").run(c.toggleKind("bullet")).markdown, "- said\n");
  // one undo takes back the whole change
  const doc = new Doc("1. a\n2. b\n").at("b").run(c.toggleKind("todo"));
  assert.equal(doc.markdown, "- a\n- [ ] b\n");
  assert.equal(doc.run(undo).markdown, "1. a\n2. b\n");
});

test("text becomes a heading at the level of the one above, and grows and shrinks", () => {
  const doc = new Doc("### Above\n\ntext\n").at("text").run(c.headingMore);
  assert.equal(doc.markdown, "### Above\n\n### text\n");
  assert.equal(doc.run(c.headingMore).markdown, "### Above\n\n## text\n");
  assert.equal(doc.run(c.headingLess).run(c.headingLess).markdown, "### Above\n\n#### text\n");
  doc.run(c.headingLess).run(c.headingLess);
  assert.equal(doc.run(c.headingLess).markdown, "### Above\n\ntext\n");
  assert.equal(new Doc("text\n").at("text").run(c.headingMore).markdown, "## text\n");
});

test("a line that is no heading becomes one with either key, a level under the title", () => {
  // (the title's level is not where a line starts: once more for that)
  assert.equal(new Doc("# Title\n\ntext\n").at("text").run(c.headingMore).markdown, "# Title\n\n## text\n");
  assert.equal(new Doc("# Title\n\ntext\n").at("text").run(c.headingMore).run(c.headingMore).markdown, "# Title\n\n# text\n");
  assert.equal(new Doc("text\n").at("text").run(c.headingLess).markdown, "## text\n");
  assert.equal(new Doc("### Above\n\ntext\n").at("text").run(c.headingLess).markdown, "### Above\n\n### text\n");
  assert.equal(new Doc("text\n").at("text").run(c.headingLess).run(c.headingLess).markdown, "### text\n");
});

test("a bullet, a number or a to-do becomes a heading, out of its list", () => {
  const list = "# Title\n\n- Level 1\n  - one\n  - two\n- Level 2\n  - three\n- Level 3\n  - four\n";
  const doc = new Doc(list).at("Level 1").run(c.headingMore);
  // what was under it is under the heading; the lists that meet are one
  assert.equal(doc.markdown, "# Title\n\n## Level 1\n\n- one\n- two\n- Level 2\n  - three\n- Level 3\n  - four\n");
  // the caret is where it was in the words; one undo takes it back
  assert.equal(doc.state.selection.$from.parent.textContent, "Level 1");
  assert.equal(doc.state.selection.$from.parentOffset, 7);
  assert.equal(doc.run(undo).markdown, list);
  // the next one is at the level of the heading above it; the list is parted around it
  doc.at("Level 1").run(c.headingMore).at("Level 2").run(c.headingLess);
  assert.equal(doc.markdown, "# Title\n\n## Level 1\n\n- one\n- two\n\n## Level 2\n\n- three\n- Level 3\n  - four\n");
  assert.equal(doc.run(c.headingLess).markdown.split("\n")[7], "### Level 2");
  // a number and a to-do; the numbers go on where the list was parted
  assert.equal(new Doc("1. a\n2. b\n3. c\n").at("b").run(c.headingMore).markdown, "1. a\n\n## b\n\n3. c\n");
  assert.equal(new Doc("- [ ] a\n- [x] b\n").at("b").run(c.headingMore).markdown, "- [ ] a\n\n## b\n");
  assert.equal(new Doc("> - said\n").at("said").run(c.headingMore).markdown, "> ## said\n");
});

test("an item indented under another comes all the way out, a level further down", () => {
  const list = "- Top\n  - Level 1\n    - one\n  - Level 2\n    - two\n\n  text under Top\n- Next\n";
  const doc = new Doc(list).at("Level 1").run(c.headingMore);
  assert.equal(doc.markdown, "- Top\n\n## Level 1\n\n- one\n- Level 2\n  - two\n\ntext under Top\n\n- Next\n");
  assert.equal(doc.state.selection.$from.parent.textContent, "Level 1");
  assert.equal(doc.state.selection.$from.parentOffset, 7);
  // under a heading of the second level, an indented item is of the third
  assert.equal(new Doc("## Part\n\n- a\n  - b\n").at("b").run(c.headingMore).markdown, "## Part\n\n- a\n\n### b\n");
  // the last of the items under another
  assert.equal(new Doc("- a\n  - b\n  - c\n- d\n").at("c").run(c.headingLess).markdown, "- a\n  - b\n\n## c\n\n- d\n");
  // text under an item's line stays under the item
  assert.equal(new Doc("- [ ] card\n\n  about it\n").at("about").run(c.headingMore).markdown, "- [ ] card\n\n  ## about it\n");
});

test("the items of a selection become headings together, the outermost of them", () => {
  const list = "# Title\n\n- Level 1\n  - one\n- Level 2\n  - two\n- Level 3\n  - three\n";
  const doc = new Doc(list).at("Level 1", "three").run(c.headingMore);
  assert.equal(doc.markdown, "# Title\n\n## Level 1\n\n- one\n\n## Level 2\n\n- two\n\n## Level 3\n\n- three\n");
  // the selection is what it was: the same keys go on with all of them
  assert.equal(doc.run(c.headingLess).markdown, "# Title\n\n### Level 1\n\n- one\n\n### Level 2\n\n- two\n\n### Level 3\n\n- three\n");
  // a selection that begins further in: the outermost item it touches
  assert.equal(new Doc("- a\n  - b\n- c\n  - d\n").at("b", "c").run(c.headingMore).markdown, "- a\n  - b\n\n## c\n\n- d\n");
});

test("Tab and Shift-Tab move a list item in and out", () => {
  const doc = new Doc("- a\n- b\n- c\n").at("b").run(c.tab);
  assert.equal(doc.markdown, "- a\n  - b\n- c\n");
  assert.equal(doc.run(c.backTab).markdown, "- a\n- b\n- c\n");
});

test("Tab and Shift-Tab work wherever the caret is in the line", () => {
  // (`at` puts the caret after the word: the end of the line)
  const doc = new Doc("- one\n- two words here\n").at("two").run(c.tab);
  assert.equal(doc.markdown, "- one\n  - two words here\n");
  assert.equal(doc.at("here").run(c.backTab).markdown, "- one\n- two words here\n");
});

test("Shift-Tab leaves an item that is under no other an item, with what is under it", () => {
  const written = "- [!] plan\n  - [ ] step\n  - note\n- [ ] other\n";
  const doc = new Doc(written).at("plan").run(c.backTab);
  assert.equal(doc.markdown, written);
  assert.equal(doc.at("other").run(c.backTab).markdown, written);
});

test("Tab puts text that follows a list under the list's last item, and Shift-Tab takes it out", () => {
  const doc = new Doc("- [!] first\n\ntext after\n\n- [ ] step\n- note\n").at("after").run(c.tab);
  // the lists the text stood between are one list again
  assert.equal(doc.markdown, "- [!] first\n\n  text after\n- [ ] step\n- note\n");
  // an item goes under the one above it, wherever the caret is in its line
  assert.equal(doc.at("step").run(c.tab).at("note").run(c.tab).markdown, "- [!] first\n\n  text after\n  - [ ] step\n  - note\n");
  // out again: the text stands after the item, and takes what followed it there along
  assert.equal(doc.at("after").run(c.backTab).markdown, "- [!] first\n\ntext after\n\n- [ ] step\n- note\n");
  // text with no list before it has nothing to go under
  const plain = new Doc("one\n\ntwo\n").at("two").run(c.tab);
  assert.equal(plain.markdown, "one\n\ntwo\n");
});

test("text taken out from under an item in the middle of a list parts the list", () => {
  const doc = new Doc("1. a\n\n   under a\n\n2. b\n\n3. c\n").at("under").run(c.backTab);
  assert.equal(doc.markdown, "1. a\n\nunder a\n\n2. b\n\n3. c\n");
  assert.equal(doc.run(c.tab).markdown, "1. a\n\n   under a\n\n2. b\n\n3. c\n");
});

test("the first item of a list that follows another list goes under that list's last item", () => {
  const doc = new Doc("- a\n\n1. one\n2. two\n").at("one").run(c.tab);
  assert.equal(doc.markdown, "- a\n  1. one\n\n1. two\n");
  assert.equal(doc.at("two").run(c.tab).markdown, "- a\n  1. one\n  2. two\n");
});

test("under an item's own line, a line is a line of its own: its kind changes alone", () => {
  // the to-do key on text under a to-do makes a to-do under it, and leaves the one above alone
  const doc = new Doc("- [!] plan\n\n  more about it\n- [ ] other\n").at("about").run(c.toggleKind("todo"));
  assert.equal(doc.markdown, "- [!] plan\n  - [ ] more about it\n- [ ] other\n");
  // and text again, still under it
  assert.equal(doc.run(c.toggleKind("todo")).markdown, "- [!] plan\n\n  more about it\n- [ ] other\n");
  // Enter in it starts another paragraph under the item, not another item
  assert.equal(doc.at("about it").run(chainCommands(c.enter, splitBlock)).type("next").markdown, "- [!] plan\n\n  more about it\n\n  next\n- [ ] other\n");
});

test("a line made a list beside a list of its kind joins it", () => {
  const doc = new Doc("- [!] first\n\nwas an item\n\n- [ ] step\n").at("was").run(c.toggleKind("todo"));
  assert.equal(doc.markdown, "- [!] first\n- [ ] was an item\n- [ ] step\n");
  assert.equal(doc.at("step").run(c.tab).markdown, "- [!] first\n- [ ] was an item\n  - [ ] step\n");
  // an item made text is text where it stood: under the item it was under
  assert.equal(doc.run(c.toggleKind("todo")).markdown, "- [!] first\n- [ ] was an item\n\n  step\n");
  // and one that is under no other stands between the parts of its list
  assert.equal(new Doc("1. a\n2. b\n3. c\n").at("b").run(c.toggleKind("number")).markdown, "1. a\n\nb\n\n3. c\n");
});

test("a to-do in a list with empty lines between its items has its box, not the box's signs as words", () => {
  const doc = new Doc("- [!] a\n\n- [ ] Test\n\n- [x] Done\n\n- With bullet\n");
  const items = [];
  doc.state.doc.descendants((node) => { if (node.type.name === "list_item") items.push(`${node.attrs.task}:${node.textContent}`); });
  assert.deepEqual(items, ["ready:a", "open:Test", "done:Done", "null:With bullet"]);
  // edited, it is written with one box
  assert.equal(doc.at("Test").type("s").markdown, "- [!] a\n\n- [ ] Tests\n\n- [x] Done\n\n- With bullet\n");
});

test("Enter twice after a to-do starts another, open", () => {
  assert.equal(new Doc("- [/] doing\n").at("doing").run(c.enter).run(c.enter).type("next").markdown, "- [/] doing\n- [ ] next\n");
});

test("a to-do box toggles, and can be dropped", () => {
  const doc = new Doc("- [ ] a\n");
  assert.equal(doc.run(c.toggleTask(1, false)).markdown, "- [x] a\n");
  assert.equal(doc.run(c.toggleTask(1, true)).markdown, "- [-] a\n");
  assert.equal(doc.run(c.toggleTask(1, true)).markdown, "- [ ] a\n");
});

const table = "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n";

test("a row is added below, in the middle and at the end", () => {
  assert.equal(new Doc(table).at("1").run(c.rowBelow).type("n").markdown, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| n   |     |\n| 3   | 4   |\n");
  assert.equal(new Doc(table).at("4").run(c.rowBelow).type("n").markdown, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n|     | n   |\n");
  assert.equal(new Doc(table).at("a").run(c.rowBelow).type("n").markdown, "| a   | b   |\n| --- | --- |\n| n   |     |\n| 1   | 2   |\n| 3   | 4   |\n");
});

test("a column is added to the right, in the middle and at the end", () => {
  assert.equal(new Doc(table).at("1").run(c.columnRight).type("n").markdown, "| a   |     | b   |\n| --- | --- | --- |\n| 1   | n   | 2   |\n| 3   |     | 4   |\n");
  assert.equal(new Doc(table).at("b").run(c.columnRight).type("n").markdown, "| a   | b   | n   |\n| --- | --- | --- |\n| 1   | 2   |     |\n| 3   | 4   |     |\n");
});

test("Tab walks the cells and adds a row after the last; Enter goes down", () => {
  // Tab selects what the next cell holds, so typing replaces it
  const doc = new Doc(table).at("3").run(c.tab).type("!");
  assert.match(doc.markdown, /\| 3   \| !   \|/);
  assert.equal(doc.run(c.tab).type("n").markdown, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | !   |\n| n   |     |\n");
  assert.match(new Doc(table).at("1").run(c.enter).type("!").markdown, /\| !3  \| 4   \|/);
});

test("Backspace in an empty row or column takes it away", () => {
  const doc = new Doc(table).at("4").run(c.rowBelow).run(c.tableBackspace);
  assert.equal(doc.markdown, table);
  assert.equal(new Doc(table).at("2").run(c.columnRight).run(c.tableBackspace).markdown, table);
});

test("alignment and a bar inside a cell survive an edit", () => {
  const before = "| l | r |\n|:--|--:|\n| a \\| b | 2 |\n";
  assert.equal(new Doc(before).at("2").type("!").markdown, "| l      | r   |\n| :----- | --: |\n| a \\| b | 2!  |\n");
});

test("a line written as a table row becomes a table", () => {
  const doc = new Doc("| name | size |\n").at("size |").run(c.enter).type("x");
  assert.equal(doc.markdown, "| name | size |\n| ---- | ---- |\n| x    |      |\n");
});

test("three backticks and Enter start a code block", () => {
  assert.equal(new Doc("x\n").at("x", "x").type("```js").run(c.enter).type("let a").markdown, "```js\nlet a\n```\n");
});

test("a web address becomes a link once the caret has left it, written back bare", () => {
  const doc = new Doc("see \n").at("see").type(" https://example.org/a");
  assert.equal(doc.state.doc.firstChild.lastChild.marks.length, 0);
  doc.type(" now");
  const link = doc.state.doc.firstChild.child(1);
  assert.equal(link.marks[0].attrs.href, "https://example.org/a");
  assert.equal(doc.markdown, "see https://example.org/a now\n");
});

test("a link is made, changed and removed", () => {
  const doc = new Doc("read this now\n").at("this", "this").run(c.setLink("https://example.org"));
  assert.equal(doc.markdown, "read [this](https://example.org) now\n");
  doc.at("thi").run(c.setLink("https://other.example"));
  assert.equal(doc.markdown, "read [this](https://other.example) now\n");
  assert.equal(doc.at("thi").run(c.setLink("")).markdown, "read this now\n");
});

test("bold and italic are written with the file's signs", () => {
  const doc = new Doc("plain words here\n").at("words", "words").run(c.bold);
  assert.equal(doc.markdown, "plain **words** here\n");
  assert.equal(doc.run(c.italic).markdown, "plain ***words*** here\n");
});

test("where every newline is a line break, they stay newlines", () => {
  const before = "one\ntwo\nthree\n";
  const doc = new Doc(before, { breaks: true }).at("three").type("!");
  assert.equal(doc.markdown, "one\ntwo\nthree!\n");
});

test("text that looks like Markdown is written so that it stays text", () => {
  const doc = new Doc("x\n").at("x").type(" 2 * 3 * 4 and # and [a](b) <b>");
  const again = new Doc(doc.markdown);
  assert.equal(again.state.doc.textContent, "x 2 * 3 * 4 and # and [a](b) <b>");
  assert.equal(new Doc("x\n").at("x", "x").type("# not a heading").markdown, "\\# not a heading\n");
  assert.equal(new Doc("x\n").at("x", "x").type("1. not a list").markdown, "1\\. not a list\n");
});

test("a copied selection is Markdown: part of a line keeps emphasis and link targets", async () => {
  const { fragmentMarkdown } = await import("../src/serialize.js");
  const doc = new Doc("# Title\n\nPlain **bold words** and a [link](https://example.org/a) here.\n\n* one\n* two\n");
  const copied = (from, until) => {
    doc.at(from, until);
    return fragmentMarkdown(doc.state.selection.content().content, doc.source);
  };
  assert.equal(copied("bold", "words"), "**bold words**");
  assert.equal(copied("Plain", "bold"), "Plain **bold**");
  assert.equal(copied("link", "link"), "[link](https://example.org/a)");
  assert.equal(copied("and a", "here"), "and a [link](https://example.org/a) here");
  // across blocks: each with its marker, in the file's own style
  assert.equal(copied("Title", "Plain"), "# Title\n\nPlain");
  assert.equal(copied("one", "two"), "* one\n* two");
});

test("what is copied from within one line is its words, wherever the line is", async () => {
  const { sliceMarkdown } = await import("../src/serialize.js");
  const doc = new Doc("# The Title\n\n- first **bold** item\n  - under it\n- [ ] a to-do\n\n> quoted words\n\n```\nlet a = *b*;\nlet c;\n```\n\n| h1 | h2 |\n|---|---|\n| cell one | cell two |\n");
  const copied = (from, until) => {
    doc.at(from, until);
    return sliceMarkdown(doc.state.selection.content(), doc.source);
  };
  assert.equal(copied("first", "first"), "first");
  assert.equal(copied("irst", "bold"), "irst **bold**");
  assert.equal(copied("first", "item"), "first **bold** item");
  assert.equal(copied("under it", "under it"), "under it");
  assert.equal(copied("a to-do", "a to-do"), "a to-do");
  assert.equal(copied("quoted", "quoted"), "quoted");
  assert.equal(copied("Title", "Title"), "Title");
  assert.equal(copied("The", "Title"), "The Title");
  assert.equal(copied("a = *b*", "a = *b*"), "a = *b*");
  assert.equal(copied("let a", "let c;"), "let a = *b*;\nlet c;");
  assert.equal(copied("cell", "one"), "cell one");
  // more than a line: blocks, each with its marker
  assert.equal(copied("first", "under it"), "- first **bold** item\n  - under it");
  assert.equal(copied("bold", "to-do"), "- **bold** item\n  - under it\n- [ ] a to-do");
  assert.equal(copied("The", "first"), "# The Title\n\n- first");
  assert.equal(copied("quoted", "let a"), "> quoted words\n\n```\nlet a\n```");

  // the line itself is told apart from what it is in, so that a paste can take the words alone
  const { lineOf } = await import("../src/serialize.js");
  doc.at("irst", "bold");
  assert.equal(lineOf(doc.state.selection.content()).type.name, "paragraph");
  doc.at("let a", "let c;");
  assert.equal(lineOf(doc.state.selection.content()).type.name, "code_block");
  doc.at("first", "under it");
  assert.equal(lineOf(doc.state.selection.content()), null);
  // (a whole block, closed at both ends, is a block)
  assert.equal(lineOf(doc.state.doc.slice(0, doc.state.doc.firstChild.nodeSize)), null);
});

test("an address is judged as a browser would read it", async () => {
  const { safeUrl } = await import("../src/schema.js");
  for (const bad of ["javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)", " JaVaScRiPt:alert(1)", "j\ra\tv\nascript:x", "data:text/html,x", "vbscript:x", "file:///etc/passwd"]) {
    assert.equal(safeUrl(bad), false, JSON.stringify(bad));
  }
  for (const good of ["https://example.org/a", "http://x.com", "mailto:a@b.c", "tel:+1", "other file.md", "#section", "../a/b.png", "markman-local:///a.png", "", "a:b/c".slice(2)]) {
    assert.equal(safeUrl(good), true, JSON.stringify(good));
  }
});

test("to-dos put off ([>], [~]) are read, kept as written, and reopened by a click", () => {
  const text = "- [>] later\n- [~] some day\n- [-] dropped\n- [ ] open\n";
  const doc = new Doc(text);
  const tasks = [];
  doc.state.doc.descendants((node) => { if (node.type.name === "list_item") tasks.push(node.attrs.task); });
  assert.deepEqual(tasks, ["later", "someday", "obsolete", "open"]);
  assert.equal(serializeDoc(doc.state.doc, doc.source).text, text);
  // an edit to the list writes each item's mark back, not an escaped "[>]"
  let at = null;
  doc.state.doc.descendants((node, pos) => { if (at === null && node.type.name === "list_item" && node.attrs.task === "open") at = pos; });
  assert.equal(doc.run(c.toggleTask(at, false)).markdown, "- [>] later\n- [~] some day\n- [-] dropped\n- [x] open\n");
  at = null;
  doc.state.doc.descendants((node, pos) => { if (at === null && node.type.name === "list_item" && node.attrs.task === "later") at = pos; });
  assert.equal(doc.run(c.toggleTask(at, false)).markdown, "- [ ] later\n- [~] some day\n- [-] dropped\n- [x] open\n");
});

test("planned to-dos ([!] ready, [/] in progress, [?] testing) are read and kept; a click ticks them, a plan click moves them on", () => {
  const text = "- [!] ready\n- [/] in progress\n- [?] testing\n- [ ] open\n- [x] done\n";
  const doc = new Doc(text);
  const tasks = () => { const all = []; doc.state.doc.descendants((node) => { if (node.type.name === "list_item") all.push(node.attrs.task); }); return all; };
  const at = (task) => { let pos = null; doc.state.doc.descendants((node, p) => { if (pos === null && node.type.name === "list_item" && node.attrs.task === task) pos = p; }); return pos; };
  assert.deepEqual(tasks(), ["ready", "doing", "testing", "open", "done"]);
  assert.equal(serializeDoc(doc.state.doc, doc.source).text, text);
  // planned a step further: open → ready → in progress → testing → open
  assert.equal(doc.run(c.toggleTask(at("open"), false, true)).markdown, "- [!] ready\n- [/] in progress\n- [?] testing\n- [!] open\n- [x] done\n");
  assert.equal(doc.run(c.toggleTask(at("testing"), false, true)).markdown, "- [!] ready\n- [/] in progress\n- [ ] testing\n- [!] open\n- [x] done\n");
  assert.equal(doc.run(c.toggleTask(at("doing"), false, true)).markdown, "- [!] ready\n- [?] in progress\n- [ ] testing\n- [!] open\n- [x] done\n");
  assert.equal(doc.run(c.toggleTask(at("ready"), false, true)).markdown, "- [/] ready\n- [?] in progress\n- [ ] testing\n- [!] open\n- [x] done\n");
  // a plain click on any of them ticks it; on a done one it is open again
  assert.equal(doc.run(c.toggleTask(at("testing"), false)).markdown, "- [/] ready\n- [x] in progress\n- [ ] testing\n- [!] open\n- [x] done\n");
  assert.equal(doc.run(c.toggleTask(at("doing"), false)).markdown, "- [x] ready\n- [x] in progress\n- [ ] testing\n- [!] open\n- [x] done\n");
  assert.equal(doc.run(c.toggleTask(at("ready"), false)).markdown, "- [x] ready\n- [x] in progress\n- [ ] testing\n- [x] open\n- [x] done\n");
  assert.deepEqual(tasks(), ["done", "done", "open", "done", "done"]);
  assert.equal(doc.run(c.toggleTask(at("done"), false)).markdown, "- [ ] ready\n- [x] in progress\n- [ ] testing\n- [x] open\n- [x] done\n");
});

test("a to-do being tested keeps its mark through an edit, under a bullet or a number", () => {
  assert.equal(new Doc("- [?] check it\n  - [ ] step\n").at("check").type("ed").markdown, "- [?] checked it\n  - [ ] step\n");
  assert.equal(new Doc("1. [?] number\n").at("number").type("ed").markdown, "1. [?] numbered\n");
});

// ── an editor without to-dos or tables (the `without` option) ───────────────────────

test("without to-dos, a box at the start of an item is words, and is written back as it was", () => {
  const before = "- [ ] buy **milk**\n- [x] done\n\n1. [!] ready\n";
  const doc = new Doc(before, { without: ["todo"] });
  const tasks = [];
  doc.state.doc.descendants((node) => { if (node.type.name === "list_item") tasks.push([node.attrs.task, node.textContent]); });
  assert.deepEqual(tasks, [[null, "[ ] buy milk"], [null, "[x] done"], [null, "[!] ready"]]);
  assert.equal(doc.markdown, before);
  doc.at("milk").type("!");
  assert.equal(doc.markdown, before.replace("**milk**", "**milk!**"));
});

test("without to-dos, the kinds of a line go round without one", () => {
  const kinds = c.KINDS.filter((kind) => kind !== "todo");
  const doc = new Doc("a line\n", { without: ["todo"] }).at("a line");
  const seen = [];
  for (let i = 0; i < kinds.length; i++) { doc.run(c.cycleKind(1, kinds)); seen.push(c.kindAt(doc.state.selection.$from)); }
  assert.deepEqual(seen, ["bullet", "number", "quote", "code", "text"]);
  doc.run(c.cycleKind(-1, kinds));
  assert.equal(c.kindAt(doc.state.selection.$from), "code");
});

test("without tables, the lines of one are a paragraph and stay as written", () => {
  const before = "before\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\nafter\n";
  for (const breaks of [false, true]) {
    const doc = new Doc(before, { without: ["table"], breaks });
    const types = [];
    doc.state.doc.forEach((node) => types.push(node.type.name));
    assert.deepEqual(types, ["paragraph", "paragraph", "paragraph"]);
    assert.match(doc.state.doc.child(1).textContent, /^\| a \| b \|/);
    assert.equal(doc.markdown, before);
    doc.at("| 1").type("0");
    const again = parseMarkdown(doc.markdown, { without: ["table"], breaks }).doc;
    assert.equal(again.childCount, 3);
    assert.match(again.child(1).textContent, /\| 10 \| 2 \|$/);
  }
});

// What a paste gives: the Markdown read as the editor reads a clipboard's text.
function pasted(doc, markdown) {
  const read = parseMarkdown(markdown).doc, edge = (node) => (node.type.name === "paragraph" ? 1 : 0);
  const slice = c.pastedUnderTodo(new Slice(read.content, edge(read.firstChild), edge(read.lastChild)), doc.state);
  doc.state = doc.state.apply(doc.state.tr.replaceSelection(slice));
  return doc;
}

test("Enter in a to-do starts a line under it, not another to-do", () => {
  const doc = new Doc("- [ ] buy milk\n- [ ] call home\n").at("buy milk").run(c.enter).type("from the farm");
  assert.equal(doc.markdown, "- [ ] buy milk\n\n  from the farm\n- [ ] call home\n");
  // and so does Enter in that line
  doc.run(c.enter).type("two litres");
  assert.equal(doc.markdown, "- [ ] buy milk\n\n  from the farm\n\n  two litres\n- [ ] call home\n");
  // what is written reads back as it was written
  assert.equal(new Doc(doc.markdown).at("two litres").type("!").markdown, doc.markdown.replace("litres", "litres!"));

  // in the middle of the line, what follows the caret goes under it
  assert.equal(new Doc("- [ ] buy milk and eggs\n").at("buy milk").run(c.enter).markdown, "- [ ] buy milk\n\n  and eggs\n");
  // a to-do that is planned, or done, is no different
  assert.equal(new Doc("- [!] one card\n").at("one card").run(c.enter).type("detail").markdown, "- [!] one card\n\n  detail\n");
  // before a list it already has under it
  assert.equal(new Doc("- [ ] top\n  - sub\n").at("top").run(c.enter).type("between").markdown, "- [ ] top\n\n  between\n  - sub\n");
});

test("under a to-do, Enter in an empty line makes the next to-do, and Shift-Tab takes a line out", () => {
  const doc = new Doc("- [!] buy milk\n- [ ] call home\n").at("buy milk").run(c.enter).run(c.enter).type("feed cat");
  // (the next to-do is an open one, whatever the one before it is)
  assert.equal(doc.markdown, "- [!] buy milk\n- [ ] feed cat\n- [ ] call home\n");
  // an empty line between two lines under a to-do: what follows goes with the new one
  const middle = new Doc("- [ ] a\n\n  one\n\n  two\n").at("one").run(c.enter).run(c.enter);
  assert.equal(middle.type("b").markdown, "- [ ] a\n\n  one\n- [ ] b\n\n  two\n");

  const out = new Doc("- [ ] buy milk\n- [ ] call home\n").at("buy milk").run(c.enter).type("a note").run(c.outdent);
  assert.equal(out.markdown, "- [ ] buy milk\n\na note\n\n- [ ] call home\n");
});

test("Enter in a bullet, a number, or a bullet under a to-do still makes the next item", () => {
  assert.equal(new Doc("- plain item\n").at("plain item").run(c.enter).type("second").markdown, "- plain item\n- second\n");
  assert.equal(new Doc("1. one\n").at("one").run(c.enter).type("two").markdown, "1. one\n2. two\n");
  assert.equal(new Doc("- [ ] top\n  - sub\n").at("sub").run(c.enter).type("sub two").markdown, "- [ ] top\n  - sub\n  - sub two\n");
});

test("Enter in a to-do that is a step of another item makes the next step", () => {
  // under a to-do
  const steps = new Doc("- [!] card\n  - [ ] first step\n").at("first step").run(c.enter).type("second step");
  assert.equal(steps.markdown, "- [!] card\n  - [ ] first step\n  - [ ] second step\n");
  // under a bullet, and a step that is done is followed by an open one
  const bullet = new Doc("- about it\n  - [x] first step\n").at("first step").run(c.enter).type("second step");
  assert.equal(bullet.markdown, "- about it\n  - [x] first step\n  - [ ] second step\n");
  // in the middle of its line, what follows the caret is the next step
  assert.equal(new Doc("1. one\n   - [ ] this and that\n").at("this").run(c.enter).markdown, "1. one\n   - [ ] this\n   - [ ] and that\n");
  // a step with no words yet is left as any empty item is: it comes out a level
  const out = new Doc("- [ ] card\n  - [ ] step\n").at("step").run(c.enter).run(c.enter).type("next card");
  assert.equal(out.markdown, "- [ ] card\n  - [ ] step\n- [ ] next card\n");
  assert.equal(new Doc("- about it\n  - [ ] step\n").at("step").run(c.enter).run(c.enter).type("next").markdown, "- about it\n  - [ ] step\n- next\n");
  // a line written under a step is split as any line is
  const more = new Doc("- [ ] card\n  - [ ] step\n\n    more about it\n").at("more about it").run(c.enter).type("and more");
  assert.equal(more.markdown, "- [ ] card\n  - [ ] step\n\n    more about it\n\n    and more\n");
  // the to-do the steps are of is still written about
  assert.equal(new Doc("- [ ] card\n  - [ ] step\n").at("card").run(c.enter).type("why").markdown, "- [ ] card\n\n  why\n  - [ ] step\n");

  // where the whole text is what is under a to-do, every to-do is a step
  const part = (state, dispatch) => c.todoEnter(true)(state, dispatch) || c.splitItem(state, dispatch);
  assert.equal(new Doc("- [ ] first step\n").at("first step").run(part).type("second step").markdown, "- [ ] first step\n- [ ] second step\n");
  assert.equal(new Doc("- [ ] step\n\n  about it\n").at("about it").run(part).type("more").markdown, "- [ ] step\n\n  about it\n\n  more\n");
});

test("Enter in a to-do that is done makes the next to-do", () => {
  const done = new Doc("- [ ] buy milk\n- [x] call home\n").at("call home").run(c.enter).type("write back");
  assert.equal(done.markdown, "- [ ] buy milk\n- [x] call home\n- [ ] write back\n");
  // between two others, and the next one is open whatever follows
  assert.equal(new Doc("- [x] one\n- [x] three\n").at("one").run(c.enter).type("two").markdown, "- [x] one\n- [ ] two\n- [x] three\n");
  // what was written under the done one stays under it
  const kept = new Doc("- [x] call home\n\n  they were out\n  - [x] try the mobile\n- [ ] after\n").at("call home").run(c.enter).type("write back");
  assert.equal(kept.markdown, "- [x] call home\n\n  they were out\n  - [x] try the mobile\n- [ ] write back\n- [ ] after\n");
  // in the middle of its line, what follows the caret is the next to-do
  assert.equal(new Doc("- [x] this and that\n").at("this").run(c.enter).markdown, "- [x] this\n- [ ] and that\n");
  // a line under a done to-do is still the done one's
  const under = new Doc("- [x] call home\n\n  they were out\n").at("they were out").run(c.enter).type("twice");
  assert.equal(under.markdown, "- [x] call home\n\n  they were out\n\n  twice\n");
  // a to-do that is not done is written about, as before: open, and planned
  assert.equal(new Doc("- [ ] call home\n").at("call home").run(c.enter).type("why").markdown, "- [ ] call home\n\n  why\n");
  assert.equal(new Doc("- [!] call home\n").at("call home").run(c.enter).type("why").markdown, "- [!] call home\n\n  why\n");
});

test("what is pasted in a to-do or under it stays under the to-do", () => {
  const todos = "- [ ] buy milk\n- [ ] call home\n", at = () => new Doc(todos).at("buy milk");
  assert.equal(pasted(at(), "- one\n- two\n").markdown, "- [ ] buy milk\n  - one\n  - two\n- [ ] call home\n");
  assert.equal(pasted(at(), "- [ ] one\n- [ ] two\n").markdown, "- [ ] buy milk\n  - [ ] one\n  - [ ] two\n- [ ] call home\n");
  assert.equal(pasted(at(), "first\n\nsecond\n").markdown, "- [ ] buy milkfirst\n\n  second\n- [ ] call home\n");
  assert.equal(pasted(at(), "# Heading\n\ntext\n").markdown, "- [ ] buy milk\n\n  # Heading\n\n  text\n- [ ] call home\n");
  // in a line under it
  const under = new Doc("- [ ] buy milk\n\n  more\n- [ ] call home\n").at("more");
  assert.equal(pasted(under, "- one\n- two\n").markdown, "- [ ] buy milk\n\n  more\n  - one\n  - two\n- [ ] call home\n");
  // (which reads back as it was written)
  assert.equal(new Doc(under.markdown).at("call home").type("!").markdown, under.markdown.replace("home", "home!"));

  // Items copied in this editor come open at both ends (with their list, or without
  // it): they would have carried on the list the to-do is in.
  const from = new Doc("- one\n- two\n").state.doc;
  for (const parents of [true, false]) {
    const copied = from.slice(3, from.content.size - 3, parents), doc = at();
    doc.state = doc.state.apply(doc.state.tr.replaceSelection(c.pastedUnderTodo(copied, doc.state)));
    assert.equal(doc.markdown, "- [ ] buy milk\n  - one\n  - two\n- [ ] call home\n");
  }
  // words copied out of an item are words for the line
  const words = from.slice(3, 6, true), line = at();
  line.state = line.state.apply(line.state.tr.replaceSelection(c.pastedUnderTodo(words, line.state)));
  assert.equal(line.markdown, "- [ ] buy milkone\n- [ ] call home\n");

  // elsewhere a paste is what it was
  assert.equal(pasted(new Doc("text before\n").at("before"), "- one\n- two\n").markdown, "text before\n\n- one\n- two\n");
  assert.equal(pasted(new Doc("- item\n").at("item"), "- one\n- two\n").markdown, "- item\n  - one\n  - two\n");
});

test("a selection takes the markers of the items it passes, and of the one it begins with from its first word", () => {
  const list = "- one\n- two\n  - under two\n- three\n\nafter\n\n1. first\n2. second\n";
  const taken = (doc) => c.itemsTaken(doc.state).map((item) => (item.first ? "*" : "") + doc.state.doc.nodeAt(item.from).firstChild.textContent + (item.last ? "." : "")).join(" ");
  assert.equal(taken(new Doc(list).at("one", "three")), "*one two under two three.");
  assert.equal(taken(new Doc(list).at("two", "under two")), "*two under two.");
  assert.equal(taken(new Doc(list).at("under two", "after")), "*under two three");
  assert.equal(taken(new Doc(list).at("first", "second")), "*first second.");
  assert.equal(taken(new Doc("- [ ] buy milk\n- [ ] call home\n").at("buy", "home")), "*buy milk call home.");
  // from inside the line, the item it begins in keeps its marker
  assert.equal(taken(new Doc(list).at("ne", "three")), "two under two three.");
  assert.equal(taken(new Doc(list).at("after", "second")), "first second.");
  // one line alone, or a caret, takes none
  assert.equal(taken(new Doc(list).at("one", "one")), "");
  assert.equal(taken(new Doc(list).at("one")), "");

  // and what is copied says so: every item has its marker, the first too
  const doc = new Doc(list).at("one", "three");
  assert.equal(fragmentMarkdown(doc.state.selection.content().content, doc.source), "- one\n- two\n  - under two\n- three");
});

test("Backspace before the first letter of a heading makes it text; a heading under a to-do is read and written", () => {
  const start = (doc, text) => { doc.at(text); const at = doc.state.selection.from - text.length; doc.state = doc.state.apply(doc.state.tr.setSelection(TextSelection.create(doc.state.doc, at))); return doc; };
  assert.equal(start(new Doc("# Title\n\ntext\n"), "Title").run(c.headingToText).markdown, "Title\n\ntext\n");
  assert.equal(start(new Doc("before\n\n### Deep\n"), "Deep").run(c.headingToText).markdown, "before\n\nDeep\n");
  // anywhere else in it, and in text, the key is not this command's
  const inside = new Doc("# Title\n").at("Tit");
  assert.equal(c.headingToText(inside.state), false);
  assert.equal(c.headingToText(start(new Doc("plain\n"), "plain").state), false);
  // a heading with no words yet is one all the same
  const empty = new Doc("text\n");
  empty.state = empty.state.apply(empty.state.tr.setBlockType(1, 1, empty.state.schema.nodes.heading, { level: 1 }).delete(1, 5));
  assert.equal(empty.state.doc.firstChild.type.name, "heading");
  empty.run(c.headingToText);
  assert.equal(empty.state.doc.firstChild.type.name, "paragraph");

  // what is under a to-do can begin with a heading
  const under = "- [ ] the card\n\n  # About it\n\n  and more\n- [ ] next\n";
  assert.equal(new Doc(under).at("more").type("!").markdown, under.replace("more", "more!"));
  assert.equal(new Doc(under).at("About it").type("!").markdown, under.replace("About it", "About it!"));
});

test("Tab puts every selected line that follows a list under its last item, and Shift-Tab takes them out", () => {
  const written = "- [ ] card\n\n## Heading\n\ntext one\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nlast line\n";
  const doc = new Doc(written).at("Heading", "last line").run(c.tab);
  assert.ok(doc.markdown.split("\n").slice(1).every((line) => line === "" || line.startsWith("  ")), doc.markdown);
  // what was selected is selected still: the same key takes it all out again
  assert.equal(doc.state.doc.textBetween(doc.state.selection.from, doc.state.selection.to, " ").startsWith("Heading"), true);
  assert.equal(doc.run(c.backTab).markdown, written);
  assert.equal(doc.run(c.tab).at("Heading", "last line").run(c.backTab).markdown, written);
});

test("Tab over lines selected into a table moves the lines, not the cell", () => {
  const doc = new Doc("- [ ] card\n\ntext one\n\n| a | b |\n| - | - |\n| 1 | 2 |\n").at("text one", "1").run(c.tab);
  assert.ok(doc.markdown.split("\n").slice(1).every((line) => line === "" || line.startsWith("  ")), doc.markdown);
});

test("lines selected from a to-do's own line on go under it; the to-do stays where it is", () => {
  const doc = new Doc("- [ ] card\n\ntext\n\nmore\n").at("card", "more").run(c.tab);
  assert.equal(doc.markdown, "- [ ] card\n\n  text\n\n  more\n");
});

test("several selected items go in and out together", () => {
  const doc = new Doc("- a\n- b\n- c\n").at("b", "c").run(c.tab);
  assert.equal(doc.markdown, "- a\n  - b\n  - c\n");
  assert.equal(doc.at("b", "c").run(c.backTab).markdown, "- a\n- b\n- c\n");
  // items that are under no other stay items
  assert.equal(doc.at("a", "c").run(c.backTab).markdown, "- a\n- b\n- c\n");
});

test("Shift-Tab over an item's list and the text after it takes them out, and leaves the item an item", () => {
  const doc = new Doc("- [ ] outer\n  - inner\n\n  para\n").at("inner", "para").run(c.backTab);
  assert.equal(doc.markdown, "- [ ] outer\n\n- inner\n\npara\n");
  // and with the item's own line selected too, the item is what the key is for: it is under no other, and stays
  const whole = new Doc("- [ ] outer\n  - inner\n\n  para\n").at("outer", "para").run(c.backTab);
  assert.equal(whole.markdown, "- [ ] outer\n  - inner\n\n  para\n");
});

test("selected text with no list before it has nothing to go under", () => {
  const doc = new Doc("one\n\ntwo\n\nthree\n").at("one", "three").run(c.tab);
  assert.equal(doc.markdown, "one\n\ntwo\n\nthree\n");
  assert.equal(doc.run(c.backTab).markdown, "one\n\ntwo\n\nthree\n");
});
