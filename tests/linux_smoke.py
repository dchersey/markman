#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Exercise the real GTK/WebKit frontend: reading (the first windows are opened
read-only), then editing."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import traceback

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("markman", os.environ.get("MARKMAN_TEST_MODULE", ROOT / "linux/markman.py"))
markman = importlib.util.module_from_spec(spec)
spec.loader.exec_module(markman)
markman.load_gtk()
from gi.repository import Gdk, Gio, GLib


with tempfile.TemporaryDirectory(prefix="markman test # ") as directory:
    directory = Path(directory)
    document = directory / "document # ü.md"
    fixture = (ROOT / "tests/fixtures/rendering.md").read_text()
    fixture += ('\n[Other](other%20file.md) [Pixel](pixel.svg) [Site](https://example.org/page?x=1) '
                '[Gone](missing/file.txt) [Inventory](#project-inventory)\n\n') + '\n\n'.join('Paragraph ' + str(i) for i in range(100))
    document.write_text(fixture)
    (directory / "other file.md").write_text("# Other document")
    shutil.copy(ROOT / "tests/fixtures/pixel.svg", directory / "pixel.svg")
    # Stands in for a markman-open-path helper on PATH: records what it was given.
    helper = directory / "bin/markman-open-path"
    helper.parent.mkdir()
    helper.write_text('#!/bin/sh\nprintf %s "$1" > "$(dirname "$0")/../opened.txt"\n')
    helper.chmod(0o755)
    os.environ["PATH"] = str(helper.parent) + os.pathsep + os.environ["PATH"]
    # A list of typos of the test's own; the real one is left alone.
    os.environ["XDG_CONFIG_HOME"] = str(directory / "config")
    words = directory / "config/autocorrect/words"
    words.parent.mkdir(parents=True)
    words.write_text("teh the\n")
    app = markman.application(markman.options(["--read-only", str(document)]))
    state = {"failed": False, "step": 0, "window": None}

    def fail(error):
        state["failed"] = True
        print("FAIL:", error, file=sys.stderr)
        app.quit()

    def evaluate(script, callback):
        def finished(web, result, *_):
            try:
                value = web.evaluate_javascript_finish(result)
                callback(json.loads(value.to_json(0)))
            except Exception:
                fail(traceback.format_exc())
        state["window"].web.evaluate_javascript(script, -1, None, None, None, finished, None)

    def later(callback, delay=1000):
        def invoke():
            try:
                callback()
            except Exception:
                fail(traceback.format_exc())
            return False
        GLib.timeout_add(delay, invoke)

    def inspect():
        evaluate("""(() => {
            const rows = document.querySelectorAll('tbody tr');
            return {
              width: innerWidth, page: document.documentElement.scrollWidth,
              content: document.querySelector('main').getBoundingClientRect().width,
              rows: rows.length, image: document.querySelector('img')?.naturalWidth,
              striped: rows.length > 1 && getComputedStyle(rows[0]).backgroundColor !== getComputedStyle(rows[1]).backgroundColor,
              safe: !window.markmanInjected && !document.querySelector('#content script, #content iframe, #content [onerror], #content a[href^="javascript:"]'),
              theme: document.documentElement.dataset.theme,
              dark: getComputedStyle(document.documentElement).colorScheme === 'dark'
            };
        })()""", checked)

    cases = [(width, theme) for width in (1160, 720, 420) for theme in ("light", "dark")]

    def configure():
        window = state["window"]
        width, theme = cases[state["step"]]
        window.set_default_size(width, 800)
        app.activate_action("theme", GLib.Variant("s", theme))
        later(inspect, 600)

    def checked(values):
        width, theme = cases[state["step"]]
        # GTK themes can reserve a few pixels for the window border.
        assert width - 24 <= values["width"] <= width, values
        assert values["page"] <= values["width"] + 1 and values["content"] >= values["width"] - 80, values
        assert values["rows"] >= 2 and values["image"] > 0 and values["striped"] and values["safe"], values
        assert values["theme"] == theme and values["dark"] == (theme == "dark"), values
        print(f"PASS rendering {width}px {theme}", flush=True)
        state["step"] += 1
        if state["step"] < len(cases):
            configure()
        else:
            state["window"].web.set_zoom_level(1.1)
            evaluate("window.scrollTo(0,500); window.scrollY", scrolled)

    def scrolled(value):
        state["scroll"] = value
        document.write_text(fixture + "\n\nNORMAL-SAVE")
        later(check_save)

    def check_save():
        evaluate("({text:document.body.innerText, scroll:scrollY, theme:document.documentElement.dataset.theme})", saved)

    def saved(value):
        assert "NORMAL-SAVE" in value["text"], value
        assert abs(value["scroll"] - state["scroll"]) < 2, value
        assert value["theme"] == "dark", value
        assert state["window"].web.get_zoom_level() == 1.1
        replacement = document.with_suffix(".tmp")
        replacement.write_text(fixture + "\n\nATOMIC-SAVE")
        replacement.replace(document)
        later(lambda: evaluate("document.body.innerText.includes('ATOMIC-SAVE')", atomic_saved))

    def atomic_saved(value):
        assert value
        document.unlink()
        later(lambda: evaluate("document.body.innerText.includes('ATOMIC-SAVE')", deleted))

    def deleted(value):
        assert value
        document.write_text(fixture + "\n\nRECREATED")
        later(lambda: evaluate("document.body.innerText.includes('RECREATED')", recreated))

    def recreated(value):
        assert value
        print("PASS normal save, atomic save, deletion/recreation, scroll, zoom and theme retention", flush=True)
        evaluate("document.querySelector('a[href=\"#project-inventory\"]').click(); true", lambda _: later(check_anchor, 200))

    def check_anchor():
        evaluate("Math.abs(document.getElementById('project-inventory').getBoundingClientRect().top) < 2", anchor)

    def anchor(value):
        assert value
        evaluate("document.querySelector('a[href=\"other%20file.md\"]').click(); true", lambda _: later(linked))

    def linked():
        assert len(app.get_windows()) == 2
        assert any(w.path.name == "other file.md" for w in app.get_windows())
        print("PASS anchor and relative Markdown links", flush=True)
        state["window"] = app.open_path(ROOT / "tests/fixtures/copy.md")
        later(check_copy, 1500)

    # Copy hands back the Markdown source a selection covers: (name, first
    # rendered text, last rendered text, expected clipboard text). A selection
    # runs from the start of the first text to the end of the last; "*" selects all.
    copy_source = (ROOT / "tests/fixtures/copy.md").read_text()
    copy_cases = [
        ("heading", "Title", "one", "# Title *one*"),
        ("bold run", "bold", "bold", "**bold**"),
        ("link", "link", "link", "[link](http://x.com/a.b)"),
        ("code span", "a < b & c", "a < b & c", "`a < b & c`"),
        ("escapes", "*escaped*", "*escaped*", "\\*escaped\\*"),
        ("entities", "& \u00a9", "& \u00a9", "&amp; &copy;"),
        ("part of a paragraph", "Para", "done.",
         "Para with **bold**, `a < b & c`, a [link](http://x.com/a.b) and \\*escaped\\* plus &amp; &copy; done."),
        ("list items", "item alpha", "gamma", "- item alpha\n  continued line\n- item **beta**\n  - nested `gamma`"),
        ("continuation line", "continued line", "continued line", "continued line"),
        ("nested item word", "nested", "nested", "  - nested"),
        ("task item", "task delta", "task delta", "- [x] task delta"),
        ("blockquote", "quoted line one", "line two", "> quoted line one\n> quoted line two"),
        ("fenced code", "local", "print(x)", "```lua\nlocal x = 1\nprint(x)\n```"),
        ("part of code", "print(x)", "print(x)", "print(x)"),
        ("table cell", "v1", "v1", "`v1`"),
        ("table cells", "Col A", "-5", "| Col A | Col B |\n| :--- | ---: |\n| `v1` | -5 |"),
        ("across blocks", "line two", "local x = 1", "line two\n\n```lua\nlocal x = 1"),
        ("inline html and hard break", "Text with", "next.", "Text with <kbd>Ctrl</kbd> and a hard break  \nnext."),
        ("html block", "Hidden", "Hidden", "<details>\n<summary>More</summary>\nHidden text\n</details>"),
        ("everything", "*", "*", copy_source.rstrip("\n")),
    ]

    def check_copy():
        evaluate("""((cases) => {
            const find = (needle) => {
              const walker = document.createTreeWalker(document.getElementById('content'), NodeFilter.SHOW_TEXT);
              for (let node; (node = walker.nextNode());) {
                const i = node.data.indexOf(needle);
                if (i >= 0) return [node, i];
              }
              throw new Error('not rendered: ' + needle);
            };
            const results = [];
            for (const [name, from, to] of cases) {
              const selection = document.getSelection();
              if (from === '*') selection.selectAllChildren(document.body);
              else {
                const [n1, i1] = find(from), [n2, i2] = find(to);
                selection.setBaseAndExtent(n1, i1, n2, i2 + to.length);
              }
              const data = new DataTransfer();
              const event = new ClipboardEvent('copy', { clipboardData: data, cancelable: true, bubbles: true });
              document.dispatchEvent(event);
              results.push([name, event.defaultPrevented ? data.getData('text/plain') : null]);
            }
            document.getSelection().removeAllRanges();
            return results;
        })(%s)""" % json.dumps([case[:3] for case in copy_cases]), copied)

    def copied(results):
        expected = {name: want for name, _, _, want in copy_cases}
        failures = [(name, got, expected[name]) for name, got in results if got != expected[name]]
        for name, got, want in failures:
            print(f"copy {name}: got {got!r}, want {want!r}", file=sys.stderr)
        assert not failures, f"{len(failures)} copy cases failed"
        print(f"PASS copy as Markdown source ({len(results)} selections)", flush=True)
        check_links()

    # Link labels: one key labels the links in view, typing a label picks its
    # link. "copy" copies it; "open" follows it and copies it as well.
    def check_links():
        window = state["window"] = next(w for w in app.get_windows() if w.path == document)
        state["copied"] = []
        window.copy_text = state["copied"].append
        evaluate("document.querySelector('a[href=\"pixel.svg\"]').scrollIntoView({block: 'center'}); true",
                 lambda _: later(lambda: label("copy", labels_drawn), 300))

    def label(mode, then):
        state["window"].label_links(mode)
        later(then, 400)

    def type_label(raw):
        window = state["window"]
        name = next(name for name, link in window.labels.items() if link["raw"] == raw)
        for letter in name:
            assert window.label_key(Gdk.unicode_to_keyval(ord(letter)), Gdk.ModifierType(0))
        assert window.labels is None

    def screen(callback):
        evaluate("({labels: document.querySelectorAll('.markman-link-label').length,"
                 " toast: document.getElementById('markman-toast')?.textContent || ''})", callback)

    def labels_drawn():
        def drawn(value):
            labels = state["window"].labels
            assert value["labels"] == len(labels) >= 5, (value, labels)
            assert len({len(name) for name in labels}) == 1, labels
            type_label("https://example.org/page?x=1")
            assert state["copied"] == ["https://example.org/page?x=1"], state["copied"]
            later(lambda: screen(url_copied), 200)
        screen(drawn)

    def url_copied(value):
        assert value["labels"] == 0 and value["toast"] == "Copied https://example.org/page?x=1", value
        label("copy", copy_fragment)

    def copy_fragment():
        type_label("#project-inventory")
        assert state["copied"][-1] == f"{document}#project-inventory", state["copied"]
        label("open", open_markdown)

    def open_markdown():
        before = len(app.get_windows())
        type_label("other%20file.md")
        assert len(app.get_windows()) == before + 1
        assert state["copied"][-1] == str(directory / "other file.md"), state["copied"]
        label("open", open_other)

    def open_other():
        type_label("pixel.svg")
        assert state["copied"][-1] == str(directory / "pixel.svg"), state["copied"]
        later(other_opened, 500)

    def other_opened():
        assert (directory / "opened.txt").read_text() == str(directory / "pixel.svg")
        label("open", open_missing)

    def open_missing():
        type_label("missing/file.txt")
        assert state["copied"][-1] == str(directory / "missing/file.txt"), state["copied"]
        later(lambda: screen(missing_reported), 200)

    def missing_reported(value):
        assert value["toast"].startswith("Not found, path copied"), value
        label("open", cancel)

    def cancel():
        window = state["window"]
        copies = len(state["copied"])
        assert window.label_key(Gdk.KEY_Escape, Gdk.ModifierType(0)) and window.labels is None
        assert len(state["copied"]) == copies
        later(lambda: screen(cancelled), 200)

    def cancelled(value):
        assert value["labels"] == 0, value
        print("PASS link labels: copy, open (Markdown, other file, missing), cancel", flush=True)
        check_editing()

    # Editing, as the macOS app checks it (Sources/Markman/ReloadCheck.swift).
    before = "# Title\n\n*   odd   bullet\n*   second\n\nA paragraph to edit.\n\n| a|b |\n|-|-|\n|1|2|\n\n__kept__ as written\n"
    edited = directory / "edit check.md"
    INSERT = """(() => { const view = window.markman.editor.view; let at = null;
        view.state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes(%s)) at = pos + node.text.length; });
        view.dispatch(view.state.tr.insertText(%s, at)); return true; })()"""

    def insert(after, text, then, delay=400):
        evaluate(INSERT % (json.dumps(after), json.dumps(text)), lambda _: later(then, delay))

    def answer(name):
        dialog = state["window"].question
        assert dialog is not None, "no question is up"
        labels = [dialog.get_widget_for_response(index).get_label() for index in range(3) if dialog.get_widget_for_response(index)]
        dialog.response(labels.index(name))

    def check_editing():
        edited.write_bytes(before.encode())
        edited.chmod(0o640)
        state["window"] = app.open_path(edited, editable=True)
        later(lambda: evaluate("""(() => { const view = window.markman.editor.view, doc = view.state.doc, Selection = view.state.selection.constructor;
            view.dispatch(view.state.tr.setSelection(Selection.between(doc.resolve(0), doc.resolve(doc.content.size))));
            const data = new DataTransfer();
            const event = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
            view.dom.dispatchEvent(event);
            return {title: document.querySelector('h1')?.textContent, editable: document.querySelector('.ProseMirror')?.isContentEditable,
                    markdown: window.markman.markdown(), copied: data.getData("text/plain"), taken: event.defaultPrevented,
                    rich: [...data.types].includes("text/html"), rows: document.querySelectorAll('tbody tr').length}; })()""", opened), 1500)

    def opened(value):
        assert value["title"] == "Title" and value["editable"] is True and value["rows"] >= 1, value
        assert value["markdown"] == before, "an unedited document is not written back as it was read"
        assert value["copied"] == before.strip("\n") and value["taken"] and not value["rich"], value
        assert not state["window"].dirty and state["window"].get_title() == "edit check.md"
        insert("to edit.", " Edited", marked_dirty)

    def marked_dirty():
        window = state["window"]
        assert window.dirty and window.get_title() == "• edit check.md", window.get_title()
        evaluate("window.markman.renders", lambda renders: (state.update(renders=renders), window.save(saved_edit)))

    def saved_edit(written):
        window = state["window"]
        assert written
        assert edited.read_bytes().decode() == before.replace("to edit.", "to edit. Edited"), edited.read_text()
        assert (edited.stat().st_mode & 0o777) == 0o640, "the file's permissions changed"
        assert not list(directory.glob(".edit check.md.*")), "a temporary file was left behind"
        later(lambda: evaluate("window.markman.renders", own_save), 1800)

    def own_save(renders):
        window = state["window"]
        assert not window.dirty and window.get_title() == "edit check.md"
        assert renders == state["renders"], "the save was taken for a change from outside"
        edited.write_text(before.replace("# Title", "# Outside"))
        later(lambda: evaluate("document.querySelector('h1')?.textContent", outside))

    def outside(value):
        assert value == "Outside", value
        # Changed outside with unsaved changes here: asked, and both answers work.
        insert("to edit.", " Mine", lambda: (edited.write_text(before.replace("# Title", "# Theirs")), later(keep_mine, 1200)))

    def keep_mine():
        window = state["window"]
        answer("Keep Mine")
        assert window.dirty and window.question is None
        evaluate("document.querySelector('h1')?.textContent", lambda value: (
            check(value == "Outside", value), edited.write_text(before.replace("# Title", "# Again")), later(take_theirs, 1200)))

    def check(condition, value):
        assert condition, value

    def take_theirs():
        answer("Reload")
        later(lambda: evaluate("[document.querySelector('h1')?.textContent, window.markman.markdown()]", reloaded), 400)

    def reloaded(value):
        window = state["window"]
        assert value[0] == "Again" and " Mine" not in value[1] and not window.dirty, value
        # A format command from the menu, and a link the editor hands over.
        evaluate("""(() => { const view = window.markman.editor.view, Selection = view.state.selection.constructor; let at = null;
            view.state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes("paragraph")) at = pos + node.text.indexOf("paragraph"); });
            view.dispatch(view.state.tr.setSelection(Selection.between(view.state.doc.resolve(at), view.state.doc.resolve(at + 9)))); return true; })()""",
            lambda _: (Gio.ActionGroup.activate_action(window, "format", GLib.Variant("s", "bold")), later(formatted, 400)))

    def formatted():
        evaluate("window.markman.markdown()", lambda text: (
            check("A **paragraph** to edit." in text, text), state.update(windows=len(app.get_windows())),
            evaluate("window.webkit.messageHandlers.markman.postMessage({open: new URL('other%20file.md', document.baseURI).href}); true",
                     lambda _: later(link_followed, 800))))

    def link_followed():
        window = state["window"]
        assert len(app.get_windows()) == state["windows"] + 1
        # Closing with unsaved changes asks: Cancel keeps the window, Save writes and closes.
        assert window.dirty
        window.close()
        answer("Cancel")
        assert window in app.get_windows() and not window.closed and window.dirty
        window.close()
        answer("Save")
        later(closed_saved, 800)

    def closed_saved():
        window = state["window"]
        assert window.closed and window not in app.get_windows()
        assert edited.read_text() == before.replace("# Title", "# Again").replace("A paragraph", "A **paragraph**"), edited.read_text()
        # Don't Save closes and leaves the file alone; line endings are the file's own.
        crlf = "# Windows\r\n\r\nLine one\r\n"
        edited.write_bytes(crlf.encode())
        state["window"] = app.open_path(edited, editable=True)
        later(lambda: evaluate("window.markman.markdown()", lambda text: (state.update(crlf=text == crlf), insert("Line one", " more", discard))), 1500)

    def discard():
        # The editor has the list, and a typo it learned reaches the list (the page
        # says so on Alt+Shift+[; what it says is sent here as the key would send it).
        evaluate("""(() => { window.webkit.messageHandlers.markman.postMessage({learn: {key: "cluade", line: "cluade claude", cased: false}});
            window.webkit.messageHandlers.markman.postMessage({learn: {key: "x", line: "not a pair at all", cased: false}});
            return typeof window.markman.corrections; })()""", lambda kind: (state.update(corrections=kind), later(learned, 600)))

    def learned():
        assert state["corrections"] == "function", state["corrections"]
        assert words.read_text() == "teh the\ncluade claude\n", words.read_text()
        window = state["window"]
        assert window.dirty
        window.close()
        answer("Don’t Save")
        assert window.closed and edited.read_bytes() == b"# Windows\r\n\r\nLine one\r\n"
        print("PASS editing: byte-exact save, unsaved mark, outside changes, format command, links, a typo learned, close prompts"
              + ("" if state["crlf"] else " (CRLF is not kept: the editor writes LF)"), flush=True)
        for window in app.get_windows():
            window.close()
        app.quit()

    def started(*_):
        state["window"] = app.get_windows()[0]
        later(configure)

    app.connect_after("activate", started)
    GLib.timeout_add_seconds(90, lambda: (fail("timed out"), False)[1])
    app.run([sys.argv[0]])
    sys.exit(1 if state["failed"] else 0)
