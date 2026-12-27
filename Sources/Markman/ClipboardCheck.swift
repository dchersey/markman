// SPDX-License-Identifier: GPL-3.0-only
import AppKit

/// Opens a document, selects a word as the mouse would, and asks for Paste from the
/// menu: what the clipboard held before the selection goes in, and is on the clipboard
/// again. This uses the real clipboard, and puts back what it held: it is run by hand
/// (`markman --clipboard-test`), not with the other checks.
@MainActor
func checkClipboard() async throws {
    let board = NSPasteboard.general
    let was = (board.pasteboardItems ?? []).map { item in item.types.compactMap { type in item.data(forType:type).map { (type, $0) } } }
    defer {
        board.clearContents()
        board.writeObjects(was.map { kinds in
            let item = NSPasteboardItem()
            for (type, data) in kinds { item.setData(data, forType:type) }
            return item
        })
    }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at:directory, withIntermediateDirectories:true)
    defer { try? FileManager.default.removeItem(at:directory) }
    let file = directory.appendingPathComponent("clipboard-check.md")
    try "First words here.\n\nSecond line.\n\nThird and last.\n".write(to:file, atomically:true, encoding:.utf8)
    let document = try DocumentWindow(file:file, options:Options())
    document.showWindow(nil)
    defer { document.close() }
    NSApp.activate(ignoringOtherApps:true)
    document.window?.makeKeyAndOrderFront(nil)
    func wait(_ what: String, _ condition: () async -> Bool) async throws {
        for _ in 0..<60 { if await condition() { return }; try await Task.sleep(for:.milliseconds(100)) }
        throw Failure("Clipboard: timed out waiting for \(what)")
    }
    func js(_ script: String) async -> Any? { try? await document.web.evaluateJavaScript(script) }
    func markdown() async -> String { (await js("window.markman.markdown()")) as? String ?? "" }
    try await wait("the document to show") {
        guard document.ready else { return false }
        return (await js("!!document.querySelector('.ProseMirror')")) as? Bool == true
    }
    document.window?.makeFirstResponder(document.web)
    // What the mouse does to select a word: down, the selection, up.
    func select(_ word: String) async {
        _ = await js("""
        (() => { const view = window.markman.editor.view, word = \(String(reflecting:word)); let at = null;
          view.state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes(word)) at = pos + node.text.indexOf(word); });
          view.focus();
          view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
          view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, at, at + word.length)));
          document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
          return true; })()
        """)
    }
    func paste() throws {
        guard let edit = NSApp.mainMenu?.items.compactMap(\.submenu).first(where: { $0.title == "Edit" }),
              let index = edit.items.firstIndex(where: { $0.title == "Paste" })
        else { throw Failure("Clipboard: no Paste in the Edit menu") }
        edit.performActionForItem(at:index)
    }

    // Copied in another program; a word selected here; Paste over it.
    board.clearContents()
    board.setString("held words", forType:.string)
    await select("Second")
    try await wait("the selection to be on the clipboard") { board.string(forType:.string) == "Second" }
    try await Task.sleep(for:.milliseconds(200))
    try paste()
    try await wait("what was copied before to replace the selection") { await markdown() == "First words here.\n\nheld words line.\n\nThird and last.\n" }
    guard board.string(forType:.string) == "held words" else { throw Failure("Clipboard: what was pasted is not on the clipboard again") }

    // The same again somewhere else: it is still what Paste gives.
    await select("Third")
    try await wait("the second selection to be on the clipboard") { board.string(forType:.string) == "Third" }
    try await Task.sleep(for:.milliseconds(200))
    try paste()
    try await wait("it to go in a second place") { await markdown() == "First words here.\n\nheld words line.\n\nheld words and last.\n" }

    // A Paste at a caret is a paste like any other.
    _ = await js("(() => { const view = window.markman.editor.view; view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, 1))); return true; })()")
    try paste()
    try await wait("a plain paste") { await markdown() == "held wordsFirst words here.\n\nheld words line.\n\nheld words and last.\n" }

    // What a password manager marks as not to be kept is not kept: Paste over the
    // selection then changes nothing.
    board.clearContents()
    let secret = NSPasteboardItem()
    secret.setString("not to be kept", forType:.string)
    secret.setString("", forType:NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
    board.writeObjects([secret])
    let before = await markdown()
    await select("last")
    try await wait("the third selection to be on the clipboard") { board.string(forType:.string) == "last" }
    try await Task.sleep(for:.milliseconds(200))
    try paste()
    try await Task.sleep(for:.milliseconds(600))
    guard await markdown() == before, board.string(forType:.string) == "last" else { throw Failure("Clipboard: what was marked as not to be kept was kept, and pasted") }

    print("Native clipboard passed: a selection is copied, Paste over it puts in what was copied before and leaves it on the clipboard, twice over; a plain Paste; nothing marked as secret is kept.")
}
