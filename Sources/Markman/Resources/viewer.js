// SPDX-License-Identifier: GPL-3.0-only
// Markman's page: the document, shown in the editor (editor.js). The native shell
// calls renderMarkdown with the file's text, and window.markman to save and to run
// the commands of its menus.
(() => {
  const options = window.markmanOptions || {};
  const tell = (message) => window.webkit?.messageHandlers?.markman?.postMessage(message);
  let editor = null, dirty = false;

  // HTML written in the document is shown, cleaned, and never run.
  const rawHtml = (text) => DOMPurify.sanitize(marked.parse(text, { gfm: true }), {
    FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'base'],
    FORBID_ATTR: ['style', 'srcset'],
    ADD_DATA_URI_TAGS: ['img']
  });

  const changed = () => {
    const now = editor.isDirty();
    if (now !== dirty) { dirty = now; tell({ dirty }); }
  };

  window.renderMarkdown = (markdown) => {
    const y = window.scrollY;
    if (editor) editor.setMarkdown(markdown);
    else editor = MarkdownEditor.create(document.getElementById('content'), {
      markdown, rawHtml, editable: options.editable !== false,
      onChange: changed,
      onOpenLink: (href) => tell({ open: new URL(href, document.baseURI).href }),
    });
    window.markman.renders++;
    dirty = false; tell({ dirty });
    // Avoid subpixel scroll rounding on every refresh when the position is unchanged.
    if (window.scrollY !== y) window.scrollTo(0, y);
  };

  window.markman = {
    renders: 0,
    get editor() { return editor; },
    markdown: () => editor.getMarkdown(),
    saved() { editor.markSaved(); changed(); },
    run: (name) => editor.run(name),
  };
})();
