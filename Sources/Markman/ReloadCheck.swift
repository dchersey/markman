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
    print("Native editing passed: edit, unsaved mark, save leaves other blocks as written, no self-reload, outside change reloads.")
}
