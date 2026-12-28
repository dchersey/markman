// SPDX-License-Identifier: GPL-3.0-only
// Listed typos, corrected as they are typed, and learned from what was typed.
//
// The list is text, one correction to a line:
//   typo correction        the last word is the correction, so the typo may hold
//   th e the               spaces ("th e" -> "the")
//   typo -> correction     with an arrow, when the correction has spaces
//   BUt But                a typo written with a capital is matched exactly
//   -tino -tion            with hyphens: a word ENDING ("informatino")
//   # a comment
//
// A word is letters, digits and apostrophes, so "t8hink think" is one typo and "8teh"
// is not "teh". A typo has a letter in it: a number alone is never corrected.
//
// Only a space corrects: when it follows text that ends in a listed typo (the
// longest one, starting at the start of a word), the typo is replaced. A typo that
// began with a capital gets a correction that does. Backspace straight after puts
// back what was typed.
import { InputRule, inputRules } from "prosemirror-inputrules";
import { schema } from "./schema.js";

const WORD = "[A-Za-z0-9']+";
const WORDS = /^[A-Za-z0-9' ]+$/;
const LETTER = /[A-Za-z]/;
const ENDING = new RegExp(`^\\s*-(${WORD})\\s+-(${WORD})\\s*$`);
const LAST_TWO = new RegExp(`(${WORD}) (${WORD})( ?)$`);
const TYPED = new RegExp(`(${WORD}(?: ${WORD})*) $`);
const trim = (text) => text.trim().replace(/\s+/g, " ");
const capital = (text) => text.slice(0, 1).toUpperCase() + text.slice(1);

/** Reads a list (see above). */
export function readCorrections(text) {
  const list = { words: new Map(), exact: new Map(), endings: new Map() };
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const ending = ENDING.exec(line);
    if (ending) { list.endings.set(ending[1].toLowerCase(), ending[2].toLowerCase()); continue; }
    const arrow = line.indexOf("->");
    const pair = arrow >= 0 ? [line.slice(0, arrow), line.slice(arrow + 2)] : (/^(.*)\s+(\S+)\s*$/.exec(line) || []).slice(1);
    if (pair.length !== 2) continue;
    const typo = trim(pair[0]), right = trim(pair[1]);
    if (!typo || !right || !WORDS.test(typo) || !LETTER.test(typo)) continue;
    (/[A-Z]/.test(typo) ? list.exact : list.words).set(typo, right);
  }
  return list;
}

/**
 * What a space after `typed` corrects: `{ length, text }`, the last `length`
 * characters of `typed` becoming `text`; or null. `typed` is words (letters, digits
 * and apostrophes) with single spaces between them.
 */
export function correct(list, typed) {
  if (!typed || typed.endsWith(" ")) return null;
  const low = typed.toLowerCase();
  const starts = (text, length) => length === text.length || text[text.length - length - 1] === " ";
  let found = null, right = null, asWritten = false;
  for (const [typo, fix] of list.exact) {
    if (typed.endsWith(typo) && starts(typed, typo.length) && (!found || typo.length > found.length)) [found, right, asWritten] = [typo, fix, true];
  }
  for (const [typo, fix] of list.words) {
    if (low.endsWith(typo) && starts(low, typo.length) && (!found || typo.length > found.length)) [found, right, asWritten] = [typed.slice(-typo.length), fix, false];
  }
  if (found) return { length: found.length, text: !asWritten && /^[A-Z]/.test(found) ? capital(right) : right };
  // no listed word: the longest listed ending of the last word, if it has more before it
  const word = /[^ ]+$/.exec(low)[0];
  for (const [wrong, fix] of list.endings) {
    if (wrong.length < word.length && word.endsWith(wrong) && (!found || wrong.length > found.length)) [found, right] = [wrong, fix];
  }
  return found ? { length: found.length, text: right } : null;
}

/**
 * A correction learned from the text before the caret, whose last two words are a
 * typo and what it should have been ("cluade claude"); with `ending`, the ends of
 * words ("tino tion"). Gives `{ key, line, cased, length, text }`: the list's line
 * and the typo it replaces there (compared exactly when `cased`), and the text the
 * last `length` characters become. Or `{ error }`, words for the person typing.
 */
export function learnFrom(before, ending = false) {
  const pair = LAST_TWO.exec(before);
  if (!pair) return { error: ending ? "Type the two endings as words, then press the key." : "Type the typo, a space and the correction, then press the key." };
  const [all, typo, written, space] = pair;
  const twice = { error: `"${typo}" twice: nothing to learn.` };
  if (typo === written) return twice;
  if (!LETTER.test(typo)) return { error: `"${typo}" is a number: nothing to learn.` };
  // only the capitals differ ("BUt But"): learned as written, matched exactly
  const cased = !ending && typo.toLowerCase() === written.toLowerCase();
  const began = !cased && /^[A-Z]/.test(typo);
  const right = ending ? written.toLowerCase() : began ? written.slice(0, 1).toLowerCase() + written.slice(1) : written;
  const low = cased ? typo : typo.toLowerCase();
  if (ending && low === right) return twice;
  return {
    key: (ending ? "-" : "") + low,
    line: ending ? `-${low} -${right}` : `${low} ${right}`,
    cased,
    length: all.length,
    text: ending ? "" : (began ? capital(right) : right) + space,
  };
}

/** A list with a learned line in it, in place of the line for the same typo. */
export function withLearned(list, learned) {
  const one = readCorrections(learned.line);
  const next = { words: new Map(list.words), exact: new Map(list.exact), endings: new Map(list.endings) };
  if (!learned.cased) next.words.delete(learned.key);
  for (const kind of ["words", "exact", "endings"]) for (const [typo, fix] of one[kind]) next[kind].set(typo, fix);
  return next;
}

// The text of the block before the caret, a character for whatever is not text.
export const textBefore = ($from) => $from.parent.textBetween(Math.max(0, $from.parentOffset - 500), $from.parentOffset, null, "\ufffc");

/** The plugin: a space after a listed typo corrects it. `current()` gives the list. */
export function corrections(current) {
  return inputRules({
    rules: [new InputRule(TYPED, (state, match, _start, end) => {
      const list = current();
      if (!list) return null;
      // what was typed last, from the start of a word
      let typed = match[1];
      if (typed.length > 60) { typed = typed.slice(-60); typed = typed.slice(typed.indexOf(" ") + 1); }
      const fix = correct(list, typed);
      // (code is as it was written, in a line as in a block)
      if (!fix || state.doc.rangeHasMark(end - fix.length, end, schema.marks.code)) return null;
      return state.tr.insertText(fix.text + " ", end - fix.length, end);
    })],
  });
}
