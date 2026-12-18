New in 0.2.1: a to-do put off for later (`- [>]`) or for some day (`- [~]`) is shown
as that, in its own colour, and written back as it was. 0.2.0 wrote such a mark back
as ordinary text when the list it is in was edited. Typing `[>] ` or `[~] ` at the
start of a line makes one; a click on its box reopens it.

Markman edits since 0.2.0. On macOS the document is edited where it is read: it stays
styled while you type, its Markdown signs never show, and **⌘S** saves it. What you
did not touch is written back to the file byte for byte, so a small edit is a small
diff. The Linux prototype shows the document without editing it for now.

- **⌘]** / **⌘[** take a line through text, bullet, to-do, quote and code block.
- **Tab** / **⇧Tab** indent and outdent list items, and walk the cells of a table.
- **⌘=** / **⌘-** make a heading and change its level.
- **⌘B**, **⌘I**, **⌘E**, **⌘K**: bold, italic, code, link.
- **⌘↩** / **⇧⌘↩** add a table row below or a column to the right.
- Numbered lists renumber themselves; web addresses become links; a click opens a link.
- Headings, list markers, to-do boxes and links are coloured.
- Zoom has moved to **⌥⌘=** / **⌥⌘-** (**⌘0** still resets it).

Also new in 0.2.0:

- **Copy** gives the selected part of the *Markdown source*, not the rendered text:
  headings keep their `#`, list items their markers, links their targets.
- Linux: **Ctrl+Shift+O** labels the links in view and opens the one whose label you
  type; **Ctrl+Shift+U** copies it. **Alt+Shift+L** or **Ctrl+Shift+C** copies the
  document's path, and **Alt+↑** / **Alt+↓** scroll a page.
- A program that hands Markman a file to edit for it can have it saved when its
  window closes, and hear that it closed (README, "Working copies from other programs").

A window with unsaved changes shows the mark and asks before it closes; if another
program changes the file meanwhile, Markman asks which version to keep. Both
versions still reload a document after an outside save, preserving scroll
position, zoom, and appearance.

## Linux — Arch / Omarchy

Download **Markman-linux.tar.gz** below, then run from your download directory:

```sh
sudo pacman -S --needed gtk4 python-gobject webkitgtk-6.0
tar -xzf Markman-linux.tar.gz
cd Markman-linux
./scripts/install-linux.sh
~/.local/bin/markman examples/wide-table.md
```

The installer adds Markman to your application launcher and “Open With” menu.
Add `~/.local/bin` to your PATH to use `markman file.md` from any directory.
Run `markman` with no file for the file picker. Use Ctrl+O to open, Ctrl+R to
reload, Ctrl+W to close, and Ctrl++ / Ctrl+- / Ctrl+0 for zoom. The window menu
offers System, Light, and Dark appearance. The command stays in the foreground;
append `&` to keep using the terminal.

This archive contains Python and web assets, so no compilation is required.
It uses your distribution's GTK4/WebKitGTK packages and includes all corresponding
source and licenses. A local Arch PKGBUILD is included under `packaging/arch`.
The Linux version is an initial prototype; rendering and reload are tested
automatically, and native Wayland launch has been verified on Omarchy.

## macOS — Apple Silicon

Download **Markman-macos-arm64.zip** below, unzip it, and move `Markman.app` to
`/Applications` or `~/Applications`. Requires macOS 13 or newer. The app is
Developer ID signed and Apple notarized. The archive includes the optional
`bin/markman` terminal launcher.

## Verification and source

`SHA256SUMS` contains the checksums for all three archives.
`markman-VERSION-source.tar.gz` contains the matching source for both frontends,
including vendored dependency sources and build scripts.
