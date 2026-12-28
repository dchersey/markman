// SPDX-License-Identifier: GPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, TextSelection } from "prosemirror-state";
import { undoInputRule } from "prosemirror-inputrules";
import { parseMarkdown } from "../src/parse.js";
import { serializeDoc } from "../src/serialize.js";
import { typing } from "../src/typing.js";
import { correct, corrections, learnFrom, readCorrections, withLearned } from "../src/correct.js";

const LIST = `# a comment
teh the
th e the
cluade claude
BUt But
dont -> do not
wierd  weird
-tino -tion
-mnet -ment
not a typo: 1x 2y
`;
const list = readCorrections(LIST);
const after = (typed) => { const fix = correct(list, typed); return fix ? typed.slice(0, typed.length - fix.length) + fix.text : typed; };

test("a list is read: words, exact ones, endings, arrows; comments and odd lines are left out", () => {
  assert.deepEqual([...list.words], [["teh", "the"], ["th e", "the"], ["cluade", "claude"], ["dont", "do not"], ["wierd", "weird"]]);
  assert.deepEqual([...list.exact], [["BUt", "But"]]);
  assert.deepEqual([...list.endings], [["tino", "tion"], ["mnet", "ment"]]);
  assert.deepEqual(readCorrections(""), readCorrections(null));
  assert.equal(readCorrections("teh the\r\nadn and\r\n").words.get("adn"), "and");
});

test("a listed typo at the end of what was typed is corrected, from the start of a word", () => {
  assert.equal(after("teh"), "the");
  assert.equal(after("so teh"), "so the");
  assert.equal(after("ateh"), "ateh");           // not the start of a word
  assert.equal(after("teh "), "teh ");           // a second space corrects nothing
  assert.equal(after("the"), "the");
  assert.equal(after("dont"), "do not");
  assert.equal(after(""), "");
});

test("the longest listed typo wins, spaces and all", () => {
  assert.equal(after("with th e"), "with the");
  const both = readCorrections("e a\nth e the\n");
  assert.deepEqual(correct(both, "th e"), { length: 4, text: "the" });
});

test("a typo that began with a capital gets a correction that does; an exact one is as listed", () => {
  assert.equal(after("Teh"), "The");
  assert.equal(after("TEH"), "The");
  assert.equal(after("Cluade"), "Claude");
  assert.equal(after("BUt"), "But");
  assert.equal(after("but"), "but");             // listed with capitals: only as written
});

test("a listed ending corrects the end of a longer word, when no word is listed", () => {
  assert.equal(after("informatino"), "information");
  assert.equal(after("Agreemnet"), "Agreement");
  assert.equal(after("tino"), "tino");           // the whole word is not an ending of it
  const word = readCorrections("-tino -tion\nstatino station\n");
  assert.deepEqual(correct(word, "Statino"), { length: 7, text: "Station" });
});

test("the last two words are learned as a typo and its correction", () => {
  assert.deepEqual(learnFrom("ask cluade claude"), { key: "cluade", line: "cluade claude", cased: false, length: 13, text: "claude" });
  // the space typed after the correction is kept
  assert.deepEqual(learnFrom("cluade claude "), { key: "cluade", line: "cluade claude", cased: false, length: 14, text: "claude " });
  // typed with a capital: learned without, and written back with it
  assert.deepEqual(learnFrom("Cluade Claude"), { key: "cluade", line: "cluade claude", cased: false, length: 13, text: "Claude" });
  // only the capitals differ: learned as written, matched exactly
  assert.deepEqual(learnFrom("BUt But"), { key: "BUt", line: "BUt But", cased: true, length: 7, text: "But" });
  assert.match(learnFrom("same same").error, /twice/);
  assert.match(learnFrom("one").error, /typo/);
  assert.match(learnFrom("word, word").error, /typo/);
});

test("a digit is part of a word: a typo with one in it is listed, learned and corrected whole", () => {
  const digits = readCorrections("teh the\nt8hink think\n911 912\n-8ng -ing\n");
  assert.deepEqual([...digits.words], [["teh", "the"], ["t8hink", "think"]]);   // a number alone is no typo
  const fixed = (typed) => { const fix = correct(digits, typed); return fix ? typed.slice(0, typed.length - fix.length) + fix.text : typed; };
  assert.equal(fixed("I t8hink"), "I think");
  assert.equal(fixed("T8hink"), "Think");
  assert.equal(fixed("in 2024 teh"), "in 2024 the");
  assert.equal(fixed("call 911"), "call 911");
  assert.equal(fixed("room 8teh"), "room 8teh");    // one word, and not a listed one
  assert.equal(fixed("go8ng"), "going");
  // learned whole, not from the digit on ("hink think")
  assert.deepEqual(learnFrom("I t8hink think "), { key: "t8hink", line: "t8hink think", cased: false, length: 13, text: "think " });
  assert.deepEqual(learnFrom("x 8ng ing", true), { key: "-8ng", line: "-8ng -ing", cased: false, length: 7, text: "" });
  assert.match(learnFrom("call 911 912").error, /number/);
  assert.match(learnFrom("x 00 000", true).error, /number/);
});

test("word endings are learned, and both are taken out of the text", () => {
  assert.deepEqual(learnFrom("x tino tion", true), { key: "-tino", line: "-tino -tion", cased: false, length: 9, text: "" });
  assert.deepEqual(learnFrom("Tino TION ", true), { key: "-tino", line: "-tino -tion", cased: false, length: 10, text: "" });
  assert.match(learnFrom("tion TION", true).error, /twice/);
  assert.match(learnFrom("", true).error, /endings/);
});

test("what is learned corrects at once, in place of the line for the same typo", () => {
  let next = withLearned(list, learnFrom("hte the"));
  assert.deepEqual(correct(next, "hte"), { length: 3, text: "the" });
  next = withLearned(next, learnFrom("teh tea"));
  assert.deepEqual(correct(next, "teh"), { length: 3, text: "tea" });
  next = withLearned(next, learnFrom("abotu about"));
  next = withLearned(next, learnFrom("x mnet ment", true));
  assert.equal(next.words.size, list.words.size + 2);
  assert.equal(list.words.get("teh"), "the");    // the list it was made from is as it was
});

// The plugin, given a space as a keyboard would give it.
function type(markdown, before, text = " ") {
  const read = parseMarkdown(markdown);
  const plugins = [typing, corrections(() => list)];
  let state = EditorState.create({ doc: read.doc, plugins });
  let at = null;
  state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes(before)) at = pos + node.text.indexOf(before) + before.length; });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));
  const view = { get state() { return state; }, dispatch(tr) { state = state.apply(tr); }, composing: false };
  const handled = plugins.some((plugin) => plugin.props.handleTextInput && plugin.props.handleTextInput(view, at, at, text));
  if (!handled) view.dispatch(state.tr.insertText(text));
  return { handled, get markdown() { return serializeDoc(state.doc, read.source).text; }, undo() { undoInputRule(state, view.dispatch); return this; } };
}

test("in the editor a space corrects; Backspace straight after puts back what was typed", () => {
  const typed = type("I saw teh\n", "teh");
  assert.equal(typed.markdown, "I saw the \n");
  assert.equal(typed.handled, true);
  assert.equal(typed.undo().markdown, "I saw teh \n");   // with the space that was typed
  // in the middle of a line, and with marks around
  assert.equal(type("so teh**bold** end\n", "teh").markdown, "so the **bold** end\n");
  assert.equal(type("a *wierd* day\n", "wierd").markdown, "a *weird*  day\n");   // the space typed is typed
  assert.equal(type("the informatino\n\nnext\n", "informatino").markdown.split("\n")[0], "the information ");
  // other keys, and other places, correct nothing
  assert.equal(type("I saw teh\n", "teh", ".").handled, false);
  assert.equal(type("```\nteh\n```\n", "teh").handled, false);
  assert.equal(type("so `teh`\n", "teh").handled, false);
  assert.equal(type("fine words\n", "words").handled, false);
  // a digit in front makes it another word
  assert.equal(type("room 8teh\n", "8teh").handled, false);
  assert.equal(type("in 2024 teh\n", "teh").markdown, "in 2024 the \n");
});
