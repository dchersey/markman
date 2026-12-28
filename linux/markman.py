#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""GTK4 shell for Markman's shared Markdown renderer and editor."""
import argparse
import json
import mimetypes
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
RESOURCES = ROOT / "Sources/Markman/Resources"
MARKDOWN_SUFFIXES = {".md", ".markdown", ".mdown", ".mkd"}
# The editor's commands (editor/src/index.js, COMMANDS) as the menu offers them. The
# keys are the editor's own: it reads them from the page, so none is bound here.
FORMAT = (
    (("Next line style", "kind-next", "Ctrl+]"), ("Previous line style", "kind-previous", "Ctrl+[")),
    (("Heading, or larger heading", "heading-more", "Ctrl+="), ("Smaller heading, or text", "heading-less", "Ctrl+-")),
    (("Bold", "bold", "Ctrl+B"), ("Italic", "italic", "Ctrl+I"), ("Code", "code", "Ctrl+E"),
     ("Strikethrough", "strike", "Ctrl+Shift+X"), ("Link…", "link", "Ctrl+K")),
    (("Indent", "indent", "Tab"), ("Outdent", "outdent", "Shift+Tab")),
    (("Add table row below", "row-below", "Ctrl+Enter"), ("Add table column to the right", "column-right", "Ctrl+Shift+Enter")),
)


def read_text(path):
    """The file as it is written: line endings are the document's, not Python's."""
    with open(path, encoding="utf-8", newline="") as file:
        return file.read()


def write_text(path, text):
    """Puts `text` in the file's place in one step. A link is written through, not
    replaced by a file, and the file keeps its permissions."""
    target = Path(os.path.realpath(path))
    handle, name = tempfile.mkstemp(prefix="." + target.name + ".", dir=target.parent)
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(text.encode("utf-8"))
            file.flush()
            os.fsync(file.fileno())
        try:
            shutil.copymode(target, name)
        except OSError:
            os.chmod(name, 0o666 & ~read_umask())
        os.replace(name, target)
    except BaseException:
        try:
            os.unlink(name)
        except OSError:
            pass
        raise


def read_umask():
    mask = os.umask(0)
    os.umask(mask)
    return mask


def options(argv=None):
    parser = argparse.ArgumentParser(prog="markman", description="Markman: a full-width Markdown viewer and editor",
        epilog="Ctrl+S saves. The menu lists the editing keys.")
    parser.add_argument("--theme", choices=("system", "light", "dark"), default="system")
    parser.add_argument("--css", type=Path, help="additional stylesheet")
    parser.add_argument("--read-only", action="store_true", help="show the document without editing it")
    parser.add_argument("--validate-only", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("files", nargs="*", type=Path)
    args = parser.parse_args(argv)
    try:
        args.css = args.css.expanduser().read_text(encoding="utf-8") if args.css else ""
        args.files = [path.expanduser().absolute() for path in args.files]
        for path in args.files:
            read_text(path)
    except (OSError, UnicodeError) as error:
        parser.error(str(error))
    return args


def load_gtk():
    global Gdk, Gio, GLib, Gtk, WebKit
    try:
        import gi
        gi.require_version("Gtk", "4.0")
        gi.require_version("Gdk", "4.0")
        gi.require_version("WebKit", "6.0")
        from gi.repository import Gdk, Gio, GLib, Gtk, WebKit
    except (ImportError, ValueError) as error:
        raise SystemExit("markman: install gtk4, python-gobject and webkitgtk-6.0\n" + str(error))


def application(args):
    """Create types after dependency checks, allowing --help without GTK."""
    # --- Autocorrect: the list of typos (README, "Autocorrect"), as in the Mac app ---

    TYPOS = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "autocorrect"

    def typos():
        try:
            return (TYPOS / "words").read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return ""

    def learnable(key, line, cased):
        # a word is letters, digits and apostrophes ("t8hink think"); the typo has a letter
        found = re.fullmatch(r"(-?)([A-Za-z0-9']+) (-?)([A-Za-z0-9']+)", line)
        if len(line.encode()) > 80 or not found:
            return False
        dash, typo, other, right = found.groups()
        if dash != other or typo == right or not re.search(r"[A-Za-z]", typo):
            return False
        if dash == "-":
            return not cased and line == line.lower() and key == "-" + typo
        if cased:
            return typo.lower() == right.lower() and key == typo
        return typo == typo.lower() and key == typo

    def learn_typo(key, line, cased):
        """The list learns `line` in place of the line for `key`. A program at
        `learn` beside the list is asked to do it, if there is one. Whether it was learned."""
        if not learnable(key, line, cased):
            return False
        helper = TYPOS / "learn"
        if os.access(helper, os.X_OK) and helper.is_file():
            try:
                done = subprocess.run([str(helper), key, line] + (["cased"] if cased else []),
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, timeout=20)
                return done.returncode == 0
            except (OSError, subprocess.SubprocessError):
                return False
        kept = []
        for old in typos().split("\n"):
            found = None if "->" in old or re.fullmatch(r"\s*#.*", old) else re.fullmatch(r"\s*(.*?)\s+\S+\s*", old)
            if found:
                typo = " ".join(found.group(1).split())
                if (typo if cased else typo.lower()) == key:
                    continue
            kept.append(old)
        while kept and kept[-1] == "":
            kept.pop()
        try:
            TYPOS.mkdir(parents=True, exist_ok=True)
            # Written in place: the list may be a link, or a file another machine
            # reads over a share, and a rename would leave that one with the old file.
            with open(os.path.realpath(TYPOS / "words"), "w", encoding="utf-8") as file:
                file.write("\n".join(kept + [line]) + "\n")
            return True
        except OSError:
            return False

    class Document(Gtk.ApplicationWindow):
        def __init__(self, app, path, editable=None):
            self.path = path
            self.markdown = read_text(path)
            self.signature = self.file_signature()
            self.ready = False
            self.closed = False
            self.editable = not args.read_only if editable is None else editable
            self.dirty = False      # the page has changes that are not in the file
            self.question = None    # the dialog that is up, if one is
            self.discard = False    # close without asking: the answer was given
            self.labels = None      # label -> link while link labels are up
            super().__init__(application=app, title=path.name, default_width=1160, default_height=800)
            self.set_size_request(360, 280)
            self.set_icon_name("io.github.dchersey.Markman")
            header = Gtk.HeaderBar()
            open_button = Gtk.Button(icon_name="document-open-symbolic", tooltip_text="Open (Ctrl+O)")
            open_button.connect("clicked", lambda *_: app.pick_files(self))
            header.pack_start(open_button)
            menu = Gio.Menu()
            if self.editable:
                menu.append("Save", "win.save")
                formats = Gio.Menu()
                for group in FORMAT:
                    section = Gio.Menu()
                    for title, command, key in group:
                        item = Gio.MenuItem.new(f"{title}  ({key})", None)
                        item.set_action_and_target_value("win.format", GLib.Variant("s", command))
                        section.append_item(item)
                    formats.append_section(None, section)
                menu.append_submenu("Format", formats)
            for title, action in (("Copy path", "win.copy-path"), ("Open a link", "win.link-open"),
                                  ("Copy a link", "win.link-copy"), ("Reload", "win.reload"), ("Zoom in", "win.zoom-in"),
                                  ("Zoom out", "win.zoom-out"), ("Reset zoom", "win.zoom-reset")):
                menu.append(title, action)
            themes = Gio.Menu()
            for theme in ("system", "light", "dark"):
                themes.append(theme.title(), f"app.theme::{theme}")
            menu.append_section("Appearance", themes)
            header.pack_end(Gtk.MenuButton(icon_name="open-menu-symbolic", menu_model=menu))
            self.set_titlebar(header)
            manager = WebKit.UserContentManager()
            # What the page tells the window: whether it has unsaved changes, and
            # which link was clicked (the editor opens no link by itself).
            manager.register_script_message_handler("markman", None)
            manager.connect("script-message-received::markman", self.told)
            # Without editor.js the page shows the document as HTML (viewer.js).
            for name in ("marked.js", "purify.js") + (("editor.js",) if self.editable else ()) + ("viewer.js",):
                manager.add_script(WebKit.UserScript.new(
                    (RESOURCES / name).read_text(encoding="utf-8"),
                    WebKit.UserContentInjectedFrames.TOP_FRAME,
                    WebKit.UserScriptInjectionTime.END, None, None))
            self.web = WebKit.WebView(web_context=app.context, user_content_manager=manager)
            self.web.get_settings().set_enable_html5_database(False)
            self.web.get_settings().set_enable_html5_local_storage(False)
            self.web.connect("load-changed", self.loaded)
            self.web.connect("decide-policy", self.navigate)
            self.web.connect("permission-request", lambda _, request: (request.deny(), True)[1])
            self.web.connect("web-process-terminated", lambda *_: self.error("The web process stopped. Reopen this document."))
            self.set_child(self.web)
            # Mac keyboards have no Page keys; Option+arrow pages there, so
            # Alt+Up/Down page here. Plain arrows and Page keys are WebKit's own.
            # While link labels are up, every key belongs to them.
            keys = Gtk.EventControllerKey(propagation_phase=Gtk.PropagationPhase.CAPTURE)
            keys.connect("key-pressed", self.key_pressed)
            self.add_controller(keys)
            self.web.grab_focus()
            for name, callback in {
                "copy-path": lambda *_: self.copy_path(),
                "link-open": lambda *_: self.label_links("open"),
                "link-copy": lambda *_: self.label_links("copy"),
                "reload": lambda *_: self.reload_asked(),
                "save": lambda *_: self.save(),
                "close": lambda *_: self.close(),
                "zoom-in": lambda *_: self.zoom(1.1),
                "zoom-out": lambda *_: self.zoom(1 / 1.1),
                "zoom-reset": lambda *_: self.web.set_zoom_level(1),
            }.items():
                action = Gio.SimpleAction.new(name, None)
                action.connect("activate", callback)
                self.add_action(action)
            self.lookup_action("save").set_enabled(self.editable)
            action = Gio.SimpleAction.new("format", GLib.VariantType.new("s"))
            action.connect("activate", lambda _, name: self.run(name.get_string()))
            action.set_enabled(self.editable)
            self.add_action(action)
            css = ((RESOURCES / "editor.css").read_text(encoding="utf-8") + "\n" if self.editable else "")
            css += (RESOURCES / "viewer.css").read_text(encoding="utf-8") + "\n" + args.css
            # A user stylesheet avoids parsing custom CSS as HTML.
            manager.add_style_sheet(WebKit.UserStyleSheet.new(css,
                WebKit.UserContentInjectedFrames.TOP_FRAME, WebKit.UserStyleLevel.USER, None, None))
            self.base_uri = "markman-local://document" + path.parent.as_uri()[7:] + "/"
            self.web.load_html(
                '<!doctype html><html data-theme="' + app.theme + '"><head><meta charset="utf-8">'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
                'img-src markman-local: data: https: http:; style-src \'unsafe-inline\'; '
                'script-src \'none\'; base-uri \'none\'; form-action \'none\'">'
                '</head><body><main id="content"></main></body></html>', self.base_uri)
            self.timer = GLib.timeout_add(750, self.reload)
            self.connect("close-request", self.closing)

        def file_signature(self):
            stat = self.path.stat()
            return (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)

        def error(self, message):
            if self.closed:
                return
            dialog = Gtk.MessageDialog(transient_for=self, modal=True,
                message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE,
                text="Markman", secondary_text=str(message))
            dialog.connect("response", lambda widget, *_: widget.destroy())
            dialog.present()

        def evaluate(self, script, callback=None):
            def finished(web, result, *_):
                try:
                    value = web.evaluate_javascript_finish(result)
                    if callback:
                        callback(value)
                except GLib.Error as error:
                    self.error(error.message)
            self.web.evaluate_javascript(script, -1, None, None, None, finished, None)

        def loaded(self, _, event):
            if event == WebKit.LoadEvent.FINISHED and not self.ready:
                self.ready = True
                self.render()

        def render(self):
            self.end_labels()
            self.evaluate("window.markman?.corrections?.(" + json.dumps(typos()) + "); window.renderMarkdown("
                          + json.dumps(self.markdown) + ")")

        def reload(self, force=False):
            try:
                signature = self.file_signature()
                if force or signature != self.signature:
                    text = read_text(self.path)
                    self.signature = signature
                    if self.dirty and not force:
                        if text != self.markdown:
                            self.changed_outside(text)
                    elif text != self.markdown or force:
                        self.markdown = text
                        self.set_dirty(False)
                        if self.ready:
                            self.render()
            except (OSError, UnicodeError) as error:
                # Keep the last readable preview during atomic saves/deletion.
                if force:
                    self.error(error)
            return GLib.SOURCE_CONTINUE

        # --- Editing ---------------------------------------------------------------

        def told(self, _manager, value):
            try:
                message = json.loads(value.to_json(0))
            except (TypeError, ValueError):
                return
            if not isinstance(message, dict):
                return
            if isinstance(message.get("dirty"), bool):
                self.set_dirty(message["dirty"])
            if isinstance(message.get("open"), str):
                self.follow(message["open"])
            if isinstance(message.get("learn"), dict):
                self.learn(message["learn"])

        def learn(self, learned):
            """A typo and its correction, learned in the editor from the last two
            words typed: the list gets the line, and every open document corrects
            from the list as it then is."""
            key, line, cased = learned.get("key"), learned.get("line"), learned.get("cased") is True
            if not isinstance(key, str) or not isinstance(line, str):
                return
            done = learn_typo(key, line, cased)
            pair = line.split(" ")
            said = "Learned: %s is %s" % (pair[0], pair[1]) if done and len(pair) == 2 else "The list of typos could not be changed."
            self.evaluate("window.markmanToast(" + json.dumps(said) + ")")
            if done:
                for window in self.get_application().get_windows():
                    if isinstance(window, Document) and window.ready and not window.closed:
                        window.evaluate("window.markman?.corrections?.(" + json.dumps(typos()) + ")")

        def set_dirty(self, value):
            self.dirty = value
            self.set_title(("• " if value else "") + self.path.name)

        def run(self, command):
            if self.ready and self.editable:
                self.evaluate("window.markman.run(" + json.dumps(command) + "), true")

        def save(self, then=None):
            """Writes the document as it stands to its file. `then` hears whether it was written."""
            if not (self.ready and self.editable):
                return
            def read_back(value):
                try:
                    if not value.is_string():
                        raise OSError("The document could not be read back from the page")
                    text = value.to_string()
                    write_text(self.path, text)
                    # Markman wrote this itself: it is not a change from outside.
                    self.markdown, self.signature = text, self.file_signature()
                except OSError as error:
                    self.error(error)
                    if then:
                        then(False)
                    return
                self.set_dirty(False)
                self.evaluate("window.markman.saved(), true")
                if then:
                    then(True)
            self.evaluate("window.markman.markdown()", read_back)

        def ask(self, text, detail, buttons, answered):
            """One question at a time, over this window. `answered` hears the button's
            name; a dialog closed any other way answers with the last one."""
            if self.question or self.closed:
                return False
            dialog = Gtk.MessageDialog(transient_for=self, modal=True, message_type=Gtk.MessageType.QUESTION,
                buttons=Gtk.ButtonsType.NONE, text=text, secondary_text=detail)
            for index, name in enumerate(buttons):
                dialog.add_button(name, index)
            dialog.set_default_response(0)
            def response(widget, index):
                self.question = None
                widget.destroy()
                answered(buttons[index] if 0 <= index < len(buttons) else buttons[-1])
            dialog.connect("response", response)
            self.question = dialog
            dialog.present()
            return True

        def reload_asked(self):
            if not self.dirty:
                self.reload(force=True)
                return
            self.ask(f"Reload “{self.path.name}” from disk?", "The changes you have not saved will be lost.",
                     ("Reload", "Cancel"), lambda answer: answer == "Reload" and self.reload(force=True))

        def changed_outside(self, text):
            """The file changed on disk while there are unsaved changes here."""
            def answered(answer):
                if answer == "Reload":
                    self.markdown = text
                    self.set_dirty(False)
                    if self.ready:
                        self.render()
            self.ask(f"“{self.path.name}” was changed by another program.",
                     "You have changes here that are not saved. Reloading loses them; keeping yours means "
                     "your next save replaces the other program’s.", ("Keep Mine", "Reload"), answered)

        def closing(self, *_):
            if self.dirty and not self.discard:
                def answered(answer):
                    if answer == "Save":
                        self.save(lambda saved: saved and self.close())
                    elif answer == "Don’t Save":
                        self.discard = True
                        self.close()
                self.ask(f"Do you want to save the changes made to “{self.path.name}”?",
                         "Your changes will be lost if you don’t save them.", ("Save", "Don’t Save", "Cancel"), answered)
                return True
            return self.cleanup()

        def copy_path(self):
            # An executable named markman-copy-path on PATH may rewrite the
            # path first (e.g. relative to a project); otherwise copy it as is.
            text = str(self.path)
            helper = shutil.which("markman-copy-path")
            if helper:
                try:
                    result = subprocess.run([helper, text], capture_output=True, text=True, timeout=2)
                    if result.returncode == 0 and result.stdout.strip():
                        text = result.stdout.strip()
                except (OSError, subprocess.SubprocessError):
                    pass
            self.copy_text(text)

        def copy_text(self, text):
            self.get_clipboard().set(text)

        def toast(self, text):
            self.evaluate("window.markmanToast(" + json.dumps(text) + ")")

        # Links from the keyboard, as terminals offer them: one key labels the
        # links in view, and typing a label picks its link. "open" follows the
        # link and also copies it, since a link is often opened to be quoted
        # next; "copy" only copies.
        def label_links(self, mode):
            if not self.ready:
                return
            self.end_labels()
            def labelled(value):
                links = json.loads(value.to_json(0))
                if not links:
                    self.toast("No links in view")
                    return
                self.labels = {link["label"]: link for link in links}
                self.label_mode, self.typed = mode, ""
            self.evaluate("window.markmanLinkLabels.show()", labelled)

        def end_labels(self):
            if self.labels is not None:
                self.labels = None
                self.evaluate("window.markmanLinkLabels.hide()")

        def label_key(self, keyval, state):
            if keyval in (Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R, Gdk.KEY_Alt_L,
                          Gdk.KEY_Alt_R, Gdk.KEY_Super_L, Gdk.KEY_Super_R, Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
                          Gdk.KEY_Caps_Lock, Gdk.KEY_ISO_Level3_Shift):
                return False
            held = state & Gtk.accelerator_get_default_mod_mask() & ~Gdk.ModifierType.SHIFT_MASK
            letter = chr(Gdk.keyval_to_unicode(keyval)).lower() if Gdk.keyval_to_unicode(keyval) else ""
            typed = self.typed + letter
            if held or not letter or not any(label.startswith(typed) for label in self.labels):
                self.end_labels()           # Escape, or any key that is not part of a label
            elif typed in self.labels:
                link, mode = self.labels[typed], self.label_mode
                self.end_labels()
                self.pick_link(link, mode)
            else:
                self.typed = typed
                self.evaluate("window.markmanLinkLabels.filter(" + json.dumps(typed) + ")")
            return True

        def link_target(self, raw, uri):
            """What a link points at: ("fragment", id) within this document,
            ("path", Path) for a local file or folder, else ("url", text)."""
            target = urlsplit(uri)
            base = urlsplit(self.base_uri)
            if raw.startswith("~/"):
                return "path", Path(unquote(urlsplit(raw).path)).expanduser()
            if target.scheme == "markman-local" and target.netloc == "document":
                if target.fragment and target.path == base.path:
                    return "fragment", unquote(target.fragment)
                return "path", Path(unquote(target.path))
            if target.scheme == "file":
                return "path", Path(unquote(target.path))
            return "url", raw if urlsplit(raw).scheme else uri

        def pick_link(self, link, mode):
            kind, value = self.link_target(link.get("raw") or "", link["href"])
            if mode == "copy":
                text = f"{self.path}#{value}" if kind == "fragment" else str(value)
                self.copy_text(text)
                self.toast("Copied " + text)
            elif kind == "fragment":
                self.scroll_to(value)
            elif kind == "url":
                self.copy_text(value)
                if urlsplit(value).scheme in ("http", "https", "mailto"):
                    Gio.AppInfo.launch_default_for_uri_async(value, None, None, self.launched)
                else:
                    self.toast("Copied " + value)
            else:
                self.copy_text(str(value))
                if not value.exists():
                    self.toast("Not found, path copied: " + str(value))
                elif value.is_file() and value.suffix.lower() in MARKDOWN_SUFFIXES:
                    self.get_application().open_path(value, self)
                else:
                    self.open_other(value)

        def open_other(self, path):
            # An executable named markman-open-path on PATH may decide how a
            # folder or a file that is not Markdown opens; otherwise the
            # desktop's default application for it does.
            helper = shutil.which("markman-open-path")
            try:
                if helper:
                    Gio.Subprocess.new([helper, str(path)],
                        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE)
                else:
                    Gio.AppInfo.launch_default_for_uri_async(path.as_uri(), None, None, self.launched)
            except GLib.Error as error:
                self.error(error.message)

        def scroll_to(self, fragment):
            self.evaluate("document.getElementById(" + json.dumps(fragment) + ")?.scrollIntoView()")

        def key_pressed(self, _, keyval, _keycode, state):
            if self.labels is not None:
                return self.label_key(keyval, state)
            mods = state & Gtk.accelerator_get_default_mod_mask()
            if mods != Gdk.ModifierType.ALT_MASK or keyval not in (Gdk.KEY_Up, Gdk.KEY_Down):
                return False
            sign = "-" if keyval == Gdk.KEY_Up else ""
            self.evaluate(f"window.scrollBy(0, {sign}window.innerHeight * 0.9)")
            return True

        def zoom(self, factor):
            self.web.set_zoom_level(max(0.5, min(3, self.web.get_zoom_level() * factor)))

        def navigate(self, _, decision, kind):
            if kind not in (WebKit.PolicyDecisionType.NAVIGATION_ACTION, WebKit.PolicyDecisionType.NEW_WINDOW_ACTION):
                return False
            action = decision.get_navigation_action()
            uri = action.get_request().get_uri()
            if action.get_navigation_type() != WebKit.NavigationType.LINK_CLICKED:
                if not self.ready and uri == self.base_uri:
                    decision.use()
                else:
                    decision.ignore()
                return True
            decision.ignore()
            self.follow(uri)
            return True

        def follow(self, uri):
            """Where a link leads: a heading here, another Markdown file in a window
            of its own, the web in the browser."""
            target = urlsplit(uri)
            base = urlsplit(self.base_uri)
            if target.fragment and (target.scheme, target.netloc, target.path) == (base.scheme, base.netloc, base.path):
                self.scroll_to(unquote(target.fragment))
            elif target.scheme == "markman-local" and target.netloc == "document":
                path = Path(unquote(target.path))
                if path.suffix.lower() in MARKDOWN_SUFFIXES:
                    self.get_application().open_path(path, self)
            elif target.scheme in ("http", "https", "mailto"):
                Gio.AppInfo.launch_default_for_uri_async(uri, None, None, self.launched)

        def launched(self, _, result):
            try:
                Gio.AppInfo.launch_default_for_uri_finish(result)
            except GLib.Error as error:
                self.error(error.message)

        def cleanup(self, *_):
            self.closed = True
            GLib.source_remove(self.timer)
            return False

    class Markman(Gtk.Application):
        def __init__(self):
            super().__init__(application_id="io.github.dchersey.Markman", flags=Gio.ApplicationFlags.NON_UNIQUE)
            self.theme = args.theme

        def do_startup(self):
            Gtk.Application.do_startup(self)
            self.context = WebKit.WebContext.new()
            self.context.register_uri_scheme("markman-local", self.local_image)
            action = Gio.SimpleAction.new("open", None)
            action.connect("activate", lambda *_: self.pick_files(self.get_active_window()))
            self.add_action(action)
            action = Gio.SimpleAction.new_stateful("theme", GLib.VariantType.new("s"), GLib.Variant("s", self.theme))
            action.connect("activate", self.change_theme)
            self.add_action(action)
            # Alt+Shift+L matches Omarchy's Copy URL shortcut in Chromium.
            # Ctrl+Shift+O / U are the keys terminals use to open or copy a
            # link on screen (foot's defaults).
            for name, keys in {"app.open": ["<Control>o"], "win.reload": ["<Control>r"],
                "win.copy-path": ["<Alt><Shift>l", "<Control><Shift>c"],
                "win.link-open": ["<Control><Shift>o"], "win.link-copy": ["<Control><Shift>u"],
                "win.close": ["<Control>w"], "win.save": ["<Control>s"],
                # Ctrl+= and Ctrl+- are the editor's (headings), as ⌘= and ⌘- are on the Mac.
                "win.zoom-in": ["<Control><Alt>equal", "<Control><Alt>plus"],
                "win.zoom-out": ["<Control><Alt>minus"], "win.zoom-reset": ["<Control>0"]}.items():
                self.set_accels_for_action(name, keys)

        def local_image(self, request):
            try:
                uri = urlsplit(request.get_uri())
                path = Path(unquote(uri.path))
                mime = mimetypes.guess_type(path)[0]
                if uri.netloc != "document" or not mime or not mime.startswith("image/"):
                    raise ValueError("Only images may be embedded from local files")
                data = path.read_bytes()
                stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(data))
                request.finish(stream, len(data), mime)
            except (OSError, ValueError) as error:
                request.finish_error(GLib.Error.new_literal(Gio.io_error_quark(), str(error), Gio.IOErrorEnum.FAILED))

        def do_activate(self):
            if args.files:
                for path in args.files:
                    self.open_path(path)
            else:
                self.pick_files(None)

        def open_path(self, path, parent=None, editable=None):
            try:
                window = Document(self, path, editable)
                window.present()
                return window
            except (OSError, UnicodeError) as error:
                dialog = Gtk.MessageDialog(transient_for=parent, modal=True,
                    message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE,
                    text="Unable to open document", secondary_text=str(error))
                self.hold()
                def dismiss(widget, *_):
                    widget.destroy()
                    self.release()
                dialog.connect("response", dismiss)
                dialog.present()

        def pick_files(self, parent):
            picker = Gtk.FileChooserNative.new("Open Markdown", parent, Gtk.FileChooserAction.OPEN, "Open", "Cancel")
            picker.set_select_multiple(True)
            markdown = Gtk.FileFilter(name="Markdown documents")
            for suffix in MARKDOWN_SUFFIXES:
                markdown.add_pattern("*" + suffix)
            picker.add_filter(markdown)
            all_files = Gtk.FileFilter(name="All files")
            all_files.add_pattern("*")
            picker.add_filter(all_files)
            self.hold()
            def response(widget, result):
                if result == Gtk.ResponseType.ACCEPT:
                    files = widget.get_files()
                    for index in range(files.get_n_items()):
                        path = files.get_item(index).get_path()
                        if path:
                            self.open_path(Path(path), parent)
                widget.destroy()
                self.release()
            picker.connect("response", response)
            picker.show()

        def change_theme(self, action, value):
            self.theme = value.get_string()
            action.set_state(value)
            for window in self.get_windows():
                if isinstance(window, Document):
                    window.evaluate("document.documentElement.dataset.theme = " + json.dumps(self.theme))

    return Markman()


def main():
    args = options()
    if args.validate_only:
        return 0
    load_gtk()
    if not Gtk.init_check() or Gdk.Display.get_default() is None:
        raise SystemExit("markman: no graphical display is available")
    return application(args).run([sys.argv[0]])


if __name__ == "__main__":
    sys.exit(main())
