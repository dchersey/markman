# Markman

<img src="assets/Markman.png" width="128" alt="Markman: an ivory M wearing a blue baseball cap, beside a blue down arrow">

A small Markdown viewer and editor for macOS, with a Linux prototype. Open a file from your terminal in a native window, with the entire window available for reading, and edit it in place: what you see is the styled document, never its Markdown signs. No print-width column or account.

## Linux prototype (Arch / Omarchy)

Download **Markman-linux.tar.gz** from [Releases](https://github.com/dchersey/markman/releases/latest),
extract it, and run the included installer:

```sh
sudo pacman -S --needed gtk4 python-gobject webkitgtk-6.0
tar -xzf Markman-linux.tar.gz
cd Markman-linux
./scripts/install-linux.sh
~/.local/bin/markman examples/wide-table.md
```

The download includes the application and corresponding source. No compilation
is needed. The installer adds a launcher and “Open With” entry for your user.

The Linux frontend uses Python, GTK4 and WebKitGTK 6.0. It shares the Mac app's
bundled renderer, styles and sanitization; no JavaScript package installation is
needed. On Arch:

```sh
sudo pacman -S --needed gtk4 python-gobject webkitgtk-6.0
./bin/markman examples/wide-table.md
./bin/markman --theme dark tests/fixtures/rendering.md
./bin/markman --css /path/to/theme.css document.md
```

With no file, Markman shows a file picker. Multiple paths open separate windows.
The Linux command stays in the foreground; append `&` to keep using the terminal.
Relative images, heading links and links to other Markdown files work. Web and
email links open in the system's default application. Files reload after saves,
including atomic replacement and deletion/recreation, preserving scroll, zoom
and appearance. Missing or temporarily unreadable files keep their last preview.

Use **Ctrl+O** to open, **Ctrl+S** to save, **Ctrl+R** to reload, **Ctrl+W** to
close, **Ctrl+Alt+= / Ctrl+Alt+-** to zoom and **Ctrl+0** to reset. Click into the
text to edit it (see Editing below). Arrow keys, Page Up/Down,
Space, Home and End scroll; **Alt+Up / Alt+Down** page, like Option+arrow on a
Mac. **Ctrl+C** copies the selection as Markdown source (see Reading below).
**Alt+Shift+L** or **Ctrl+Shift+C** copies the document's path. If an
executable named `markman-copy-path` is on `PATH`, Markman passes it the
absolute path and copies what it prints instead, so the path can be rewritten,
for example relative to a project.

Links can be followed from the keyboard, with the keys terminals such as foot
use for the links on screen. **Ctrl+Shift+O** puts a short label on every link
in view; typing a label opens that link and also copies it to the clipboard,
since a link is often opened to be quoted next. **Ctrl+Shift+U** labels the
same way and only copies. Escape, or any key that is not part of a label,
leaves the labels. What a pick opens: a web or email link in the default
application, a Markdown file in a new Markman window, a heading link by
scrolling to it, and a folder or any other file in the desktop's default
application for it. What is copied is the URL, or the absolute path of the file
or folder (a missing path is copied and reported, not opened). If an executable
named `markman-open-path` is on `PATH`, Markman passes it the folder or
non-Markdown file instead of asking the desktop, so those can open however you
prefer. Clicking a link is unchanged: it opens web, email, heading and Markdown
links and copies nothing.

The window menu offers Copy path, Open a link, Copy a link and
System / Light / Dark appearance. System follows the appearance WebKit receives
from the desktop; it does not import an Omarchy theme's custom palette.

Install the command, icon, application launcher and “Open With” entry for your user:

```sh
./scripts/install-linux.sh
```

The default prefix is `~/.local`; put `~/.local/bin` on your PATH to run `markman`
anywhere. Re-run the installer after changing the checkout. It does not change
the default application for Markdown files. `PREFIX` and `DESTDIR` are supported
for packaging. A local Arch package can be built from this checkout:

```sh
cd packaging/arch
makepkg
sudo pacman -U markman-*.pkg.tar.*
```

This PKGBUILD packages the current checkout and is a prototype recipe, not an
AUR source package. GTK4 uses the available Wayland display on Omarchy; no
Hyprland configuration is required.

For automated Linux checks:

```sh
sudo pacman -S --needed xorg-server-xvfb desktop-file-utils
./scripts/test-linux.sh
```

The test uses a temporary X display and the real WebKit engine to check light
and dark rendering at three widths, sanitization, local images, heading and
Markdown links, automatic reload, and scroll/zoom/theme retention. Linux CI runs
the same test. Native Wayland behavior and the desktop file picker also need
interactive testing on the target desktop.

## Install a macOS release

The release workflow produces an Apple Silicon build for macOS 13 or newer,
signed with Developer ID and notarized by Apple. Download
`Markman-macos-arm64.zip` from [Releases](https://github.com/dchersey/markman/releases)
once a release has been published, unzip it, and move `Markman.app` to
`/Applications` (or `~/Applications`).

The archive also includes `bin/markman`. To install that launcher, run from the
unzipped folder:

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 bin/markman "$HOME/.local/bin/markman"
export PATH="$HOME/.local/bin:$PATH"
markman /path/to/document.md
```

Add that PATH setting to your shell profile to keep it across terminal sessions.
The launcher finds the app in Applications, or beside its `bin` folder before
installation. Set `MARKMAN_APP=/path/to/Markman.app` to use another location.
Intel Macs can build from source with the instructions below.

## Build the macOS app from source

Running Markman requires macOS 13+. Building requires Xcode 26 or newer
(including its Icon Composer compiler) and its Swift toolchain. Select that
Xcode installation with `xcode-select` before building.

```sh
git clone https://github.com/dchersey/markman.git
cd markman
./scripts/build.sh
./bin/markman examples/wide-table.md
./bin/markman --theme light /path/to/document.md
./bin/markman --theme dark first.md second.md
```

The launcher builds on first use if needed, opens the app, and immediately returns your terminal prompt. Paths with spaces work when quoted. With no file, it shows a file picker. Add this checkout's `bin` directory to your PATH to run `markman` anywhere:

```sh
export PATH="$(pwd)/bin:$PATH"
```

Run that command from the checkout; add the resulting absolute path to your shell profile to keep it across terminal sessions.

The packaged app is `.build/Markman.app`. It can also be opened in Finder or copied to Applications. Re-run the build script after changing source files.

## Reading

- Content and tables use the available window width, with small edge padding.
- Table cells wrap long text and code. Alternating rows have subtle shading. Tables too wide for a small window scroll within the document instead of clipping columns.
- GitHub-style tables, task lists, fenced code, blockquotes, links, and images render offline. Remote images still need network access.
- Relative local images and links to other Markdown files work. Web links open in your browser.
- Open documents reload automatically about a second after a save, preserving scroll position, zoom, and theme. Atomic saves and deleting/recreating the file are supported; an unavailable file keeps its last readable preview.
- **Copy** (⌘C, Ctrl+C on Linux) puts the selected part of the *Markdown source* on the clipboard, not the rendered text: headings keep their `#`, list items their markers, links their targets, code its fence. A selection that covers a whole bold run, link, list item or fenced block takes the markup with it; a part of a table copies as the whole table, a single cell as that cell's source. Select all and copy to get the document verbatim.
- **⌘O** opens files, **⌘R** forces a reload, **⌘W** closes the window.
- **⌥⌘=** zooms in, **⌥⌘-** zooms out, **⌘0** resets zoom.
- Choose **View → System / Light / Dark** to change appearance. The default follows macOS.

## Editing

Click into the text and type. The document stays styled while you edit; the file on disk stays Markdown, and **the parts you do not touch are written back byte for byte** (your bullet characters, table spacing and line wrapping are left alone). Nothing is written until you save with **⌘S**; the window shows the unsaved mark, and closing or quitting asks first. If another program changes the file while you have unsaved changes, Markman asks which to keep.

| Key | Does |
| --- | --- |
| **⌘]** / **⌘[** | The line's style, forward / back: text → bullet → number → to-do → quote → code block → text. In a heading the first press, either way, makes it text, and the next goes on from there. A selection changes every line in it. A paragraph of several lines (⇧↩) stays together through all of them: one item, one quote, the lines of one code block, and one paragraph again. |
| **⌘L** / **⌘N** / **⌘T** | A bulleted list, a numbered list, a to-do; again, and the line is text. Bullets or numbers are the list's: every item at that level changes, and items indented under one are a list of their own, counted from 1. A to-do's box is the line's. A numbered list under a numbered item is shown lettered (a, b, c), the one under that in roman numerals; the file keeps `1.` `2.` `3.`, since Markdown has no lettered list. |
| **Tab** / **⇧Tab** | Indent / outdent the line, wherever the caret is in it. Tab puts a list item under the item above it, and text that follows a list under the list's last item; ⇧Tab takes them out again. An item that is under no other stays an item (⌘L, ⌘N or ⌘T make it text). With several lines selected, all of them go: the headings, text, tables and lists selected after a list go under its last item together, and come out together. In a table: next / previous cell (Tab in the last cell adds a row). |
| **↩** | A new line. In a list: the next item. In a to-do, or in a line under one: another line under that to-do, to say more about it; what is written or pasted there stays the to-do's until ⇧Tab takes it out. ↩ in an empty line under a to-do makes the next to-do. A to-do that is done is not written about: ↩ in its line makes the next to-do, after what is already under it. A to-do indented under another item is a step of it: ↩ in a step makes the next step, and ↩ in a step with no words yet takes it out a level. |
| **⌘=** / **⌘-** | A line becomes a heading with either key, then larger / smaller; smaller than the smallest is text again. It starts at the level of the heading above it, and not at the first level, which is the title's (**⌘=** once more gives that). A bullet, a number or a to-do becomes a heading too: it comes out of its list, a level further down for each level it was indented, and what was under it stays as a list under the heading. With several items selected, the outermost of them become headings together. Backspace before a heading's first letter makes it text. |
| **⌘B** / **⌘I** / **⌘E** | Bold / italic / code |
| **⌘K** | Make, change or remove a link |
| **⌘↩** / **⇧⌘↩** | In a table: a row below / a column to the right. Backspace in a row or column whose cells are all empty removes it. |
| **⇧↩** | A line break inside a paragraph |
| **⌥⇧[** / **⌥⇧]** | Learn a typo from the last two words typed; from two word endings (see Autocorrect) |

- Numbered lists number themselves: insert, remove or move an item and the rest follow.
- Markdown typed by hand still works: `# `, `- `, `1. `, `[] `, `> `, three backticks, `**bold**`, and a line like `| a | b |` followed by Return makes a table.
- A web address you type or paste becomes a link. A click on a link opens it; ⌥-click puts the caret in it.
- Click a to-do box to tick it; ⌥-click marks it dropped (`[-]`). A to-do put off for later (`[>]`) or for some day (`[~]`) is shown as that and kept as written; a click reopens it.
- A to-do can be planned: ready (`[!]`), in progress (`[/]`) and being tested (`[?]`), each shown in a colour of its own (a tinted box, a half-filled one, a filled one). ⇧-click plans a to-do a step further (open, ready, in progress, testing, open again); a plain click on any of them ticks it.
- HTML, reference definitions and front matter are shown and kept exactly, but are not edited here.
- Headings, list markers, to-do boxes and links are coloured; a `--css` stylesheet can set `--md-heading-1` … `--md-heading-4`, `--md-marker` and `--md-link`.

Copying from the editor gives Markdown as well: whole blocks with their markers, part of a line with its emphasis and the targets of its links, and nothing but plain text on the clipboard. What you copy and paste back into Markman goes in exactly as it was.

What you select with the mouse is copied as you select it, with no key pressed, as in a terminal; a selection made with the keys is not. Pasting over the selection you have just made puts in what was copied before it, in Markman or in any other program, and leaves that on the clipboard: copy, select what it is to replace, paste. (What a password manager marks as not to be kept is not kept for this.)

What is selected within one line is copied as its words, wherever the line is: a word of a list item comes without the item's marker, a word of a heading without its `#`. A selection that begins with the first word of a list item and goes on past its line takes the item's marker with it, as it does those of the items after: the marker is shown as selected, the first one too, and so are the boxes of to-dos.

A selection being dragged follows the pointer out of the text as well: out past the beginning of a line it takes the line from its first letter, whatever the pointer is over by then (a browser leaves it where the pointer last was inside), and above or below the text it reaches the beginning or the end of everything.

On Linux the keys are the same with **Ctrl** for ⌘ and **Alt** for ⌥: **Ctrl+S** saves, **Ctrl+]** changes the line's style, and so on; the window's menu lists them under **Format**. An unsaved document has a **•** before its name in the title. Zoom moved to **Ctrl+Alt+=** and **Ctrl+Alt+-**, since Ctrl+= and Ctrl+- make headings. `markman --read-only file.md` shows a document without editing it. Working copies from other programs (below) are macOS only. Autocorrect (below) works on Linux too, with **Alt+Shift+[** and **Alt+Shift+]** to learn.

### Autocorrect

If `~/.config/autocorrect/words` exists, the typos listed in it are corrected as you type. A line of the file is one correction:

```
teh the               the last word is the correction, so a typo may hold spaces
th e the
dont -> do not        with an arrow, when the correction has spaces
BUt But               a typo written with a capital is matched exactly
-tino -tion           with hyphens: the ENDING of a word ("informatino")
# a comment
```

Only a space corrects: when it follows text that ends in a listed typo (the longest one, from the start of a word), the typo is replaced. A typo typed with a capital gets a correction with one. A word is letters, digits and apostrophes, so `t8hink think` corrects `t8hink` and a digit in front of a typo makes it another word; a typo needs a letter, so a number alone is never changed. **Backspace** straight after puts back what you typed. Code, in a line or a block, is left as written. The list is read each time a document is opened or reloaded.

The list learns from what you type. After a typo and its correction, **⌥⇧[** takes the last two words as the pair (`cluade claude`): the correction takes their place in the text, the list gets the line in place of any it had for that typo, and every open document corrects it from then on. **⌥⇧]** takes the two words as word endings (`tino tion` is learned as `-tino -tion`). Two words that differ only in their capitals (`BUt But`) are learned as written and matched exactly. A list that does not exist yet is made.

Where another program keeps the list (one that shares it between machines, say) it can do the learning: if `~/.config/autocorrect/learn` is a program, Markman runs it with the typo, the line and, for a typo that is matched exactly, the word `cased`, and leaves the file to it.

A program that embeds the editor can leave out what it has no use for: `without: ["todo", "table"]` (either or both). The keys of what is left out do nothing, what is typed or pasted as one stays words, and Markdown that writes one is read as its words and written back as it was.

A program that shows only what is written under one to-do (a card's text, say) passes `steps: true`: every to-do in that text is then a step, and ↩ in one makes the next.

With `headingFirst: true` a document with nothing in it starts with the line of a top-level heading, where one with a title would have it: what is typed first is the heading, ↩ goes on in text, and a key for another kind of line (or Backspace, for text) makes the line that. While the line is empty and all there is, the Markdown is still nothing.

With `copyOnSelect: true` a selection made with the mouse is copied as it is made, with no key pressed, as in a terminal; one made with the keys is not. Pasting over the selection you have just made would then put it where it already is, so it puts in what was copied before it, and leaves that on the clipboard: copy, select what it is to replace, paste. By itself the editor knows what was copied before only when it was copied in the same page, with the window in front ever since. (A page that writes to the clipboard itself, from a button say, calls `MarkdownEditor.clipboardChanged()` when it does.) A program around the page that can read the clipboard does better: given as `clipboardKeeper`, a function, it is told `"hold"` as the mouse goes down in the editor, `"copied"` when the selection is on the clipboard, and `"paste"` when Paste was asked for over that very selection; it is then to put back what the clipboard held at `"hold"` and paste it, and the editor pastes nothing (`Sources/Markman/ClipboardKeeper.swift` is Markman's). The embedding page gives the colour of its selection as `--md-select`, for the markers the editor paints as selected.

The editor itself (`editor/`, for programs that embed it) takes the list as its `corrections` option, and with an `onLearn` function has the two learning keys: it replaces the words in the text and hands the list's new line to the function (`{ key, line, cased }`, or `{ error }` with words for the person typing when there was nothing to learn from).

### Working copies from other programs

A program that hands Markman a file to edit on its behalf (a notes app opening one note, say) can say so, and hear when you are done:

- A file carrying the extended attribute `org.hersey.markman.autosave` is that program's working copy: closing its window, or quitting Markman, saves it without asking. The attribute's value is the program's own name for the copy, up to 256 bytes: `xattr -w org.hersey.markman.autosave my-copy-1 file.md`.
- When the window of such a copy closes, Markman posts the distributed notification `org.hersey.markman.closed`, whose object is that value. Any program can listen to these, so no path is sent, and other documents are not announced.

## Themes

Three built-in appearances need no configuration. For personal styling:

```sh
markman --theme light --css /path/to/theme.css document.md
```

Custom CSS is applied after the default styles. For example:

```css
:root { --stripe: #f3f5f8; --link: #3566a0; }
body { font-size: 17px; }
th, td { padding: 12px 16px; }
```

The stylesheet is `Sources/Markman/Resources/viewer.css`. Theme selection applies to the current launch; it is not saved between launches.

## Verification

```sh
./scripts/test.sh
```

This builds the app, checks command-line errors, and opens temporary native WebKit windows to verify table width, alternating rows, local images, and HTML sanitization at 1160, 720, and 420 pixels, in light and dark themes. The final screenshot is written to `/tmp/markman-smoke.png`.

You can run the same layout checks on a document containing a table with at least two body rows:

```sh
.build/Markman.app/Contents/MacOS/markman --smoke-test --theme light /path/to/document.md
```

## Scope and dependencies

Search, syntax coloring, Mermaid, and math rendering are not implemented.

Rendering uses bundled [Marked 18.0.13](https://github.com/markedjs/marked) and [DOMPurify 3.2.7](https://github.com/cure53/DOMPurify), and the editor (`editor/`, built into `Sources/Markman/Resources/editor.js`) is built on [ProseMirror](https://prosemirror.net); their licenses are included beside the vendored code. Document HTML is sanitized and document scripts are blocked. There are no runtime CDN or package-manager requests. The app uses native AppKit and WebKit, not Electron.

## License

Markman is licensed under the [GNU General Public License, version 3](LICENSE)
(SPDX: `GPL-3.0-only`). It comes without warranty.

Third-party components retain their original licenses. Marked is MIT-licensed
and retains an additional BSD-style Markdown notice; DOMPurify is used under
its Apache-2.0 option. Both are compatible with GPLv3. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the review, attribution,
and distribution details, and [vendor/README.md](vendor/README.md) for matching
upstream sources and rebuild instructions.

## Signed GitHub releases

See [docs/RELEASING.md](docs/RELEASING.md) for the signing secrets, release
commands, and verification procedure. `.github/workflows/ci.yml` builds and
tests changes to `main` and pull requests. `.github/workflows/release.yml`
builds, signs, notarizes, and publishes stable `vMAJOR.MINOR.PATCH` tags.
