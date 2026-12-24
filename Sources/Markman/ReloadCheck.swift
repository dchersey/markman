// SPDX-License-Identifier: GPL-3.0-only
import AppKit

@MainActor
func checkAutomaticReload() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at:directory, withIntermediateDirectories:true)
    defer { try? FileManager.default.removeItem(at:directory) }
    let file = directory.appendingPathComponent("reload-check.md")
    let body = String(repeating:"\n\nA paragraph that keeps this document tall enough to test the reading position.", count:100)
    try ("# Before" + body).write(to:file, atomically:true, encoding:.utf8)
    let document = try DocumentWindow(file:file, options:Options())
    document.showWindow(nil)
    defer { document.close() }
    func waitForHeading(_ text: String) async throws {
        for _ in 0..<60 {
            if document.ready,
               let heading = try? await document.web.evaluateJavaScript("document.querySelector('h1')?.textContent"),
               heading as? String == text { return }
            try await Task.sleep(for:.milliseconds(100))
        }
        throw Failure("Automatic reload did not render heading: \(text)")
    }
    try await waitForHeading("Before")
    document.web.pageZoom = 1.2
    _ = try await document.web.evaluateJavaScript("document.documentElement.dataset.theme = 'dark'; window.scrollTo(0,500)")
    let initialY = try await document.web.evaluateJavaScript("window.scrollY") as? Double ?? 0
    try ("# After in-place save" + body).write(to:file, atomically:false, encoding:.utf8)
    try await waitForHeading("After in-place save")
    try ("# After atomic save" + body).write(to:file, atomically:true, encoding:.utf8)
    try await waitForHeading("After atomic save")
    let y = try await document.web.evaluateJavaScript("window.scrollY") as? Double ?? 0
    let theme = try await document.web.evaluateJavaScript("document.documentElement.dataset.theme") as? String
    guard initialY > 400, abs(y - initialY) < 2, theme == "dark", document.web.pageZoom == 1.2 else {
        throw Failure("Automatic reload changed reading state: scroll=\(y), theme=\(theme ?? "missing")")
    }
    document.close()
    guard document.watcher == nil else { throw Failure("Closed document retained its watcher") }
    print("Native automatic reload passed: in-place and atomic saves, scroll, zoom, theme, and close cleanup.")
}

/// Opens a document, edits one paragraph in it, saves, and checks that only that
/// paragraph changed in the file and that the save is not taken for an outside change.
@MainActor
func checkEditing() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at:directory, withIntermediateDirectories:true)
    defer { try? FileManager.default.removeItem(at:directory) }
    // (the check has a list of typos of its own, and leaves the real one alone)
    Typos.shared.folder = directory.appendingPathComponent("autocorrect")
    try FileManager.default.createDirectory(at:Typos.shared.folder, withIntermediateDirectories:true)
    try "teh the\n".write(to:Typos.shared.list, atomically:true, encoding:.utf8)
    let file = directory.appendingPathComponent("edit-check.md")
    let before = "# Title\n\n*   odd   bullet\n*   second\n\nA paragraph to edit.\n\n| a|b |\n|-|-|\n|1|2|\n\n__kept__ as written\n"
    try before.write(to:file, atomically:true, encoding:.utf8)
    let document = try DocumentWindow(file:file, options:Options())
    document.showWindow(nil)
    defer { document.close() }
    func wait(_ what: String, _ condition: () async -> Bool) async throws {
        for _ in 0..<80 { if await condition() { return }; try await Task.sleep(for:.milliseconds(100)) }
        throw Failure("Editing: timed out waiting for \(what)")
    }
    func js(_ script: String) async -> Any? { try? await document.web.evaluateJavaScript(script) }
    try await wait("the document to show") {
        guard document.ready else { return false }
        return (await js("document.querySelector('h1')?.textContent")) as? String == "Title"
    }
    guard (await js("document.querySelector('.ProseMirror')?.isContentEditable")) as? Bool == true else { throw Failure("Editing: the document is not editable") }
    guard (await js("window.markman.markdown()")) as? String == before else { throw Failure("Editing: an unedited document is not written back as it was read") }

    // Copy puts Markdown on the clipboard, and no rich text.
    let copied = await js("""
    (() => { const view = window.markman.editor.view, doc = view.state.doc, Selection = view.state.selection.constructor;
      view.dispatch(view.state.tr.setSelection(Selection.between(doc.resolve(0), doc.resolve(doc.content.size))));
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
      view.dom.dispatchEvent(event);
      return JSON.stringify([data.getData("text/plain"), event.defaultPrevented, [...data.types].includes("text/html")]); })()
    """) as? String
    let whole = before.trimmingCharacters(in:.newlines)
    guard let copied, let answer = try? JSONSerialization.jsonObject(with:Data(copied.utf8)) as? [Any],
          answer.count == 3, answer[0] as? String == whole, answer[1] as? Bool == true, answer[2] as? Bool == false
    else { throw Failure("Editing: copying the whole document did not give its Markdown alone: \(copied ?? "nothing")") }

    _ = await js("""
    (() => { const view = window.markman.editor.view; let at = null;
      view.state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes("to edit.")) at = pos + node.text.length; });
      view.dispatch(view.state.tr.insertText(" Edited", at)); return true; })()
    """)
    try await wait("the unsaved mark") { document.dirty && document.window?.isDocumentEdited == true }

    let renders = (await js("window.markman.renders")) as? Int ?? -1
    let saved: Bool = await withCheckedContinuation { continuation in document.save { continuation.resume(returning:$0) } }
    guard saved else { throw Failure("Editing: the save failed") }
    let after = try String(contentsOf:file, encoding:.utf8)
    guard after == before.replacingOccurrences(of:"to edit.", with:"to edit. Edited") else { throw Failure("Editing: the file is not the original with one paragraph changed:\n\(after)") }
    try await wait("the unsaved mark to clear") { !document.dirty && document.window?.isDocumentEdited == false }

    // Markman's own save must not come back as a reload.
    try await Task.sleep(for:.milliseconds(1800))
    guard (await js("window.markman.renders")) as? Int == renders else { throw Failure("Editing: the save was taken for a change from outside") }

    // A change from outside, with nothing unsaved here, still reloads.
    try before.replacingOccurrences(of:"# Title", with:"# Outside").write(to:file, atomically:true, encoding:.utf8)
    try await wait("the outside change to show") { (await js("document.querySelector('h1')?.textContent")) as? String == "Outside" }
    // Another program's working copy (a file with the mark): closing saves it without
    // asking, and the closing is announced with the file's path.
    let copy = directory.appendingPathComponent("handed over.md")
    try "# Copy\n\nHanded over.\n".write(to:copy, atomically:true, encoding:.utf8)
    DocumentWindow.mark(copy, as:"check-copy-7")
    let handed = try DocumentWindow(file:copy, options:Options())
    handed.showWindow(nil)
    final class Heard: @unchecked Sendable { var path: String?; var count = 0 }
    let heard = Heard()
    let observer = DistributedNotificationCenter.default().addObserver(forName:DocumentWindow.closedNote, object:nil, queue:.main) { note in
        heard.path = note.object as? String
        heard.count += 1
    }
    defer { DistributedNotificationCenter.default().removeObserver(observer) }
    func js2(_ script: String) async -> Any? { try? await handed.web.evaluateJavaScript(script) }
    try await wait("the handed-over copy to show") {
        guard handed.ready else { return false }
        return (await js2("document.querySelector('h1')?.textContent")) as? String == "Copy"
    }
    guard handed.autosave else { throw Failure("Editing: the mark on a handed-over file was not seen") }
    _ = await js2("""
    (() => { const view = window.markman.editor.view; let at = null;
      view.state.doc.descendants((node, pos) => { if (at === null && node.isText && node.text.includes("Handed over.")) at = pos + node.text.length; });
      view.dispatch(view.state.tr.insertText(" Changed", at)); return true; })()
    """)
    try await wait("the copy's unsaved mark") { handed.dirty }
    handed.window?.performClose(nil)
    try await wait("the copy to be saved by closing") { (try? String(contentsOf:copy, encoding:.utf8)) == "# Copy\n\nHanded over. Changed\n" }
    try await wait("the window to close and say so") { handed.window?.isVisible != true && heard.path == "check-copy-7" }
    guard DocumentWindow.mark(of:copy) == "check-copy-7" else { throw Failure("Editing: the saved copy lost its mark") }
    // a document nobody handed over closes without a word (the first document stays
    // open meanwhile: closing the last window ends the program)
    let plain = directory.appendingPathComponent("plain.md")
    try "# Plain\n".write(to:plain, atomically:true, encoding:.utf8)
    let ordinary = try DocumentWindow(file:plain, options:Options())
    ordinary.showWindow(nil)
    try await wait("the ordinary document to show") { ordinary.ready }
    ordinary.close()
    try await Task.sleep(for:.milliseconds(500))
    guard heard.count == 1 else { throw Failure("Editing: the closing of an ordinary document was announced (\(heard.count) heard)") }
    // A typo learned from the last two words typed (Option+Shift+[): the correction
    // takes their place, the list has the line, and it is corrected from then on.
    let learning = directory.appendingPathComponent("learning.md")
    try "cluade claude\n".write(to:learning, atomically:true, encoding:.utf8)
    let learner = try DocumentWindow(file:learning, options:Options())
    learner.showWindow(nil)
    defer { learner.close() }
    func js3(_ script: String) async -> Any? { try? await learner.web.evaluateJavaScript(script) }
    try await wait("the document to learn in to show") {
        guard learner.ready else { return false }
        return (await js3("window.markman.markdown()")) as? String == "cluade claude\n"
    }
    // (the key as the keyboard sends it: the bracket's code, with Option and Shift)
    let press = """
    (() => { const view = window.markman.editor.view, Selection = view.state.selection.constructor;
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      const key = new KeyboardEvent("keydown", { key: "”", code: "BracketLeft", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(key, "keyCode", { get: () => 219 });
      view.dom.dispatchEvent(key); return window.markman.markdown(); })()
    """
    guard (await js3(press)) as? String == "claude\n" else { throw Failure("Editing: the learning key did not put the correction in") }
    try await wait("the list to learn the typo") { Typos.shared.read() == "teh the\ncluade claude\n" }
    try await wait("the learning to be said") { (await js3("document.getElementById('markman-toast')?.textContent")) as? String == "Learned: cluade is claude" }
    // another open document corrects it now: a space after the typo
    let typed = """
    (() => { const view = window.markman.editor.view, Selection = view.state.selection.constructor;
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      const type = (text) => { const { from, to } = view.state.selection;
        if (!view.someProp("handleTextInput", (f) => f(view, from, to, text))) view.dispatch(view.state.tr.insertText(text, from, to)); };
      type(" cluade"); type(" "); return window.markman.markdown(); })()
    """
    try await Task.sleep(for:.milliseconds(300))
    guard let after = (await js(typed)) as? String, after.hasSuffix(" claude \n") else { throw Failure("Editing: a document that was open did not correct the learned typo") }
    // with nothing to learn from, the key says what it wants and the list stays
    _ = await js3(press)
    try await wait("the key to say there is nothing to learn") { ((await js3("document.getElementById('markman-toast')?.textContent")) as? String)?.contains("Type the typo") == true }
    guard Typos.shared.read() == "teh the\ncluade claude\n" else { throw Failure("Editing: the list changed with nothing to learn") }
    print("Native editing passed: copy gives Markdown, edit, unsaved mark, save leaves other blocks as written, no self-reload, outside change reloads; a handed-over copy saves on close and the close is announced; a typo is learned from the last two words, and corrected from then on.")
}
