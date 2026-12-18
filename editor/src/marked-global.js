// SPDX-License-Identifier: GPL-3.0-only
// In the built editor, marked is the copy its host has already loaded (Markman's
// marked.js): the bundle does not carry a second one.
export const marked = {
  lexer: (...args) => globalThis.marked.lexer(...args),
  Lexer: { lexInline: (...args) => globalThis.marked.Lexer.lexInline(...args) },
};
