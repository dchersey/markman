// SPDX-License-Identifier: GPL-3.0-only
import AppKit
import WebKit
import UniformTypeIdentifiers

struct Options {
    var files: [URL] = []
    var theme = "system"
    var css: String = ""
    var smokeTest = false
    var validateOnly = false
    var reloadTest = false
    var editTest = false
    var clipboardTest = false
    static func parse() throws -> Options {
        var result = Options()
        var args = Array(CommandLine.arguments.dropFirst())
        var positional = false
        while !args.isEmpty {
            let arg = args.removeFirst()
            if !positional && arg == "--" { positional = true; continue }
            if !positional && ["--help", "-h"].contains(arg) {
                print("""
                Usage: markman [--theme system|light|dark] [--css path] [file.md ...]
                Opens Markdown in a native, full-width macOS window, to read and to edit.
                No file: show the file picker. Use -- before paths beginning with -.
                Shortcuts: ⌘O open · ⌘S save · ⌘R reload · ⌥⌘+/⌥⌘- zoom · ⌘0 reset · ⌘W close
                Editing: see the Format menu.
                """)
                exit(0)
            }
            if !positional && arg == "--reload-test" { result.reloadTest = true; continue }
            if !positional && arg == "--edit-test" { result.editTest = true; continue }
            if !positional && arg == "--clipboard-test" { result.clipboardTest = true; continue }
            if !positional && arg == "--validate-only" { result.validateOnly = true; continue }
            if !positional && arg == "--smoke-test" { result.smokeTest = true; continue }
            if !positional && ["--theme", "--css"].contains(arg) {
                guard !args.isEmpty else { throw Failure("Missing value for \(arg)") }
                let value = args.removeFirst()
                if arg == "--theme" {
                    guard ["light", "dark", "system"].contains(value) else { throw Failure("Unknown theme: \(value)") }
                    result.theme = value
                } else { result.css = try String(contentsOfFile: NSString(string:value).expandingTildeInPath, encoding:.utf8) }
            } else {
                guard positional || !arg.hasPrefix("-") else { throw Failure("Unknown option: \(arg)") }
                let url = URL(fileURLWithPath: NSString(string:arg).expandingTildeInPath).standardizedFileURL
                _ = try String(contentsOf:url, encoding:.utf8)
                result.files.append(url)
            }
        }
        return result
    }
}
struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
func resource(_ name: String) -> String {
    let packaged = Bundle.main.resourceURL!.appendingPathComponent("Resources/\(name)")
    let url = FileManager.default.fileExists(atPath:packaged.path) ? packaged : Bundle.module.resourceURL!.appendingPathComponent("Resources/\(name)")
    return try! String(contentsOf:url, encoding:.utf8)
}

// Serve local images through WebKit's supported scheme API, without granting
// a generated HTML page blanket filesystem read access.
final class LocalImageHandler: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let file = URL(fileURLWithPath:url.path)
        guard let type = UTType(filenameExtension:file.pathExtension), type.conforms(to:.image) else {
            task.didFailWithError(Failure("Only images may be embedded from local files")); return
        }
        do {
            let data = try Data(contentsOf:file)
            task.didReceive(URLResponse(url:url, mimeType:type.preferredMIMEType ?? "application/octet-stream", expectedContentLength:data.count, textEncodingName:nil))
            task.didReceive(data)
            task.didFinish()
        } catch { task.didFailWithError(error) }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// What the page tells the window: whether there are unsaved changes, which link
/// was clicked, and a typo learned from what was typed. Held weakly, so a closed
/// window is let go.
@MainActor
final class PageMessages: NSObject, WKScriptMessageHandler {
    weak var window: DocumentWindow?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String:Any] else { return }
        if let dirty = body["dirty"] as? Bool { window?.setDirty(dirty) }
        if let open = body["open"] as? String, let url = URL(string:open) { window?.follow(url) }
        if let learned = body["learn"] as? [String:Any] { window?.learn(learned) }
    }
}

@MainActor
final class DocumentWindow: NSWindowController, WKNavigationDelegate, NSWindowDelegate {
    let web: WKWebView
    let file: URL
    let options: Options
    var markdown: String
    var ready = false
    var dirty = false
    var asking = false
    /// The file is another program's working copy (it carries the mark below): it is
    /// saved when its window closes or Markman quits, without asking.
    var autosave = false
    /// The mark's value: what the other program calls this copy.
    var handle: String?
    static let autosaveMark = "org.hersey.markman.autosave"
    /// Posted when the window of such a copy has closed; its object is the mark's value.
    /// Other documents are not announced, and no path is: any program can listen.
    static let closedNote = Notification.Name("org.hersey.markman.closed")
    static func marked(_ file: URL) -> Bool { mark(of:file) != nil }
    static func mark(of file: URL) -> String? {
        let size = getxattr(file.path, autosaveMark, nil, 0, 0, 0)
        guard size >= 0, size <= 256 else { return nil }
        var bytes = [UInt8](repeating:0, count:max(size, 1))
        let read = getxattr(file.path, autosaveMark, &bytes, size, 0, 0)
        guard read >= 0 else { return nil }
        return String(decoding:bytes.prefix(read), as:UTF8.self)
    }
    static func mark(_ file: URL, as handle: String) {
        let bytes = Array(handle.utf8)
        setxattr(file.path, autosaveMark, bytes, bytes.count, 0, 0)
    }
    var smokeStep = 0
    var watcher: DocumentWatcher?
    init(file: URL, options: Options) throws {
        self.file = file
        self.options = options
        handle = Self.mark(of:file)
        autosave = handle != nil
        markdown = try String(contentsOf:file, encoding:.utf8)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(LocalImageHandler(), forURLScheme:"markman-local")
        let messages = PageMessages()
        config.userContentController.add(messages, name:"markman")
        config.userContentController.add(ClipboardKeeper.shared, name:ClipboardKeeper.name)
        // Only our bundled scripts execute; Markdown HTML is sanitized before insertion.
        for name in ["marked.js", "purify.js", "editor.js", "viewer.js"] {
            config.userContentController.addUserScript(WKUserScript(source:resource(name), injectionTime:.atDocumentEnd, forMainFrameOnly:true))
        }
        web = WKWebView(frame:.zero, configuration:config)
        let window = NSWindow(contentRect:NSRect(x:0,y:0,width:1160,height:800), styleMask:[.titled,.closable,.miniaturizable,.resizable], backing:.buffered, defer:false)
        window.minSize = NSSize(width:360,height:280)
        window.title = file.lastPathComponent
        window.representedURL = file
        window.contentView = web
        window.center()
        window.isReleasedWhenClosed = false
        super.init(window:window)
        window.delegate = self
        messages.window = self
        Self.open.add(self)
        watcher = DocumentWatcher(file:file, initialText:markdown) { [weak self] text in
            guard let self, self.markdown != text else { return }
            if self.dirty { self.changedOutside(text); return }
            self.markdown = text
            if self.ready { self.render() }
        }
        web.navigationDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.allowsMagnification = true
        let css = (resource("editor.css") + "\n" + resource("viewer.css") + "\n" + options.css).replacingOccurrences(of:"</style", with:"<\\/style", options:.caseInsensitive)
        let html = """
        <!doctype html><html data-theme="\(options.theme)"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src markman-local: data: https: http:; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'">
        <style>\(css)</style></head><body><main id="content"></main></body></html>
        """
        var base = URLComponents(url:file.deletingLastPathComponent().appendingPathComponent("", isDirectory:true), resolvingAgainstBaseURL:false)!
        base.scheme = "markman-local"
        base.host = "document"
        web.loadHTMLString(html, baseURL:base.url)
    }
    required init?(coder:NSCoder) { fatalError() }
    func windowWillClose(_ notification: Notification) {
        announceClosed()
        watcher?.stop()
        watcher = nil
        (NSApp.delegate as? AppDelegate)?.documents.removeAll { $0 === self }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !ready else { return }
        ready = true
        render()
    }
    func render() {
        // The list of typos to correct while typing, if there is one (README, "Autocorrect").
        let list = Typos.shared.read()
        web.callAsyncJavaScript("window.markman.corrections?.(list); window.renderMarkdown(markdown)", arguments:["markdown":markdown, "list":list], in:nil, in:.page) { [weak self] result in
            guard let self else { return }
            if case .failure(let error) = result { self.show(error); if self.options.smokeTest { exit(1) } }
            else if self.options.smokeTest {
                Task { @MainActor in
                    try? await Task.sleep(for:.milliseconds(500))
                    self.checkRendering()
                }
            }
        }
    }
    /// Tells whoever handed the file over that it is no longer open here.
    /// Every document that is open (held weakly).
    static let open = NSHashTable<DocumentWindow>.weakObjects()
    /// A typo and its correction, learned in the editor from the last two words typed
    /// (⌥⇧[, or ⌥⇧] for two word endings): the list gets the line, and every open
    /// document corrects from the list as it then is.
    func learn(_ learned: [String:Any]) {
        guard let key = learned["key"] as? String, let line = learned["line"] as? String else { return }
        let cased = learned["cased"] as? Bool ?? false
        let kept = Typos.shared
        // (the list may be another program's to keep, and that can take a moment)
        Task.detached {
            let done = kept.learn(key:key, line:line, cased:cased)
            let list = kept.read()
            await MainActor.run { [weak self] in
                guard let self else { return }
                let pair = line.split(separator:" ")
                let said = done && pair.count == 2 ? "Learned: \(pair[0]) is \(pair[1])" : "The list of typos could not be changed."
                self.web.callAsyncJavaScript("window.markmanToast(text)", arguments:["text":said], in:nil, in:.page)
                guard done else { return }
                for document in DocumentWindow.open.allObjects {
                    document.web.callAsyncJavaScript("window.markman.corrections?.(list)", arguments:["list":list], in:nil, in:.page)
                }
            }
        }
    }
    func announceClosed() {
        guard autosave, let handle else { return }
        DistributedNotificationCenter.default().postNotificationName(Self.closedNote, object:handle, userInfo:nil, deliverImmediately:true)
    }
    func reload() {
        guard !dirty else { askToDiscard(); return }
        do { markdown = try String(contentsOf:file, encoding:.utf8); if ready { render() } }
        catch { show(error) }
    }
    func show(_ error: Error) { NSAlert(error:error).runModal() }
    func setDirty(_ value: Bool) { dirty = value; window?.isDocumentEdited = value }

    /// Writes the document as it stands to its file. `done` hears whether it was written.
    func save(then done: (@MainActor (Bool) -> Void)? = nil) {
        web.callAsyncJavaScript("return window.markman.markdown()", arguments:[:], in:nil, in:.page) { [weak self] result in
            guard let self else { return }
            do {
                guard let text = try result.get() as? String else { throw Failure("The document could not be read back from the page") }
                // A link is written through, not replaced by a file.
                try text.write(to:self.file.resolvingSymlinksInPath(), atomically:true, encoding:.utf8)
                // (the write put a new file in the old one's place: its mark goes with it)
                if self.autosave, let handle = self.handle { Self.mark(self.file, as:handle) }
                self.markdown = text
                self.watcher?.wrote(text)
                self.setDirty(false)
                self.web.evaluateJavaScript("window.markman.saved()")
                done?(true)
            } catch { self.show(error); done?(false) }
        }
    }
    func run(_ command: String) {
        web.callAsyncJavaScript("window.markman.run(name)", arguments:["name":command], in:nil, in:.page)
    }

    /// Asks what to do with unsaved changes. `done` hears whether to go on (close, quit).
    func askToSave(_ done: @escaping @MainActor (Bool) -> Void) {
        guard let window, !asking else { done(false); return }
        asking = true
        let alert = NSAlert()
        alert.messageText = "Do you want to save the changes made to “\(file.lastPathComponent)”?"
        alert.informativeText = "Your changes will be lost if you don’t save them."
        alert.addButton(withTitle:"Save")
        alert.addButton(withTitle:"Cancel")
        alert.addButton(withTitle:"Don’t Save")
        alert.beginSheetModal(for:window) { [weak self] response in
            self?.asking = false
            switch response {
            case .alertFirstButtonReturn: if let self { self.save(then:done) } else { done(false) }
            case .alertThirdButtonReturn: done(true)
            default: done(false)
            }
        }
    }
    func askToDiscard() {
        guard let window, !asking else { return }
        asking = true
        let alert = NSAlert()
        alert.messageText = "Reload “\(file.lastPathComponent)” from disk?"
        alert.informativeText = "The changes you have not saved will be lost."
        alert.addButton(withTitle:"Reload")
        alert.addButton(withTitle:"Cancel")
        alert.beginSheetModal(for:window) { [weak self] response in
            guard let self else { return }
            self.asking = false
            if response == .alertFirstButtonReturn { self.setDirty(false); self.reload() }
        }
    }
    /// The file changed on disk while there are unsaved changes here.
    func changedOutside(_ text: String) {
        guard let window, !asking else { return }
        asking = true
        let alert = NSAlert()
        alert.messageText = "“\(file.lastPathComponent)” was changed by another program."
        alert.informativeText = "You have changes here that are not saved. Reloading loses them; keeping yours means your next save replaces the other program’s."
        alert.addButton(withTitle:"Keep Mine")
        alert.addButton(withTitle:"Reload")
        alert.beginSheetModal(for:window) { [weak self] response in
            guard let self else { return }
            self.asking = false
            if response == .alertSecondButtonReturn {
                self.markdown = text
                self.setDirty(false)
                if self.ready { self.render() }
            }
        }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard dirty else { return true }
        if autosave {
            save { [weak self] saved in if saved { self?.window?.close() } }
            return false
        }
        askToSave { [weak self] proceed in
            guard proceed, let self else { return }
            self.setDirty(false)
            self.window?.close()
        }
        return false
    }

    /// Where a link leads: another Markdown file opens here, the web in the browser.
    func follow(_ url: URL) {
        if (url.isFileURL || url.scheme == "markman-local") && ["md","markdown","mdown"].contains(url.pathExtension.lowercased()) {
            (NSApp.delegate as? AppDelegate)?.open(URL(fileURLWithPath:url.path))
        } else if ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard action.navigationType == .linkActivated, let url = action.request.url else {
            decisionHandler(action.navigationType == .other && !ready ? .allow : .cancel); return
        }
        if url.fragment != nil && url.path == (web.url?.path ?? file.deletingLastPathComponent().path) {
            web.callAsyncJavaScript("document.getElementById(id)?.scrollIntoView()", arguments:["id":url.fragment!.removingPercentEncoding ?? url.fragment!], in:nil, in:.page)
        } else { follow(url) }
        decisionHandler(.cancel)
    }
    func checkRendering() {
        web.evaluateJavaScript("""
        (() => {
          const main = document.querySelector('main'), table = document.querySelector('table');
          const rows = document.querySelectorAll('tbody tr');
          return {pageWidth:document.documentElement.scrollWidth, width:innerWidth, content:main.getBoundingClientRect().width,
            table:table?.getBoundingClientRect().width ?? 0, rows:rows.length,
            striped:rows.length > 1 && getComputedStyle(rows[1]).backgroundColor !== getComputedStyle(rows[0]).backgroundColor,
            safe:!window.markmanInjected && !document.querySelector('#content script, #content iframe, #content [onerror], #content a[href^="javascript:"]'),
            image:document.querySelector('img[src]')?.naturalWidth ?? 0, base:document.baseURI, src:document.querySelector('img[src]')?.src ?? ""};
        })()
        """) { [weak self] result, error in
            guard let self, let values = result as? [String:Any], error == nil,
                  let width = values["width"] as? Double, let content = values["content"] as? Double,
                  let table = values["table"] as? Double,
                  content > width * 0.80, table >= content - 1,
                  (values["pageWidth"] as? Double ?? .infinity) <= width + 1,
                  values["striped"] as? Bool == true, values["safe"] as? Bool == true,
                  (!self.markdown.contains("pixel.svg") || (values["image"] as? Int ?? 0) > 0) else {
                print("Rendering check FAILED: \(String(describing:result)) \(String(describing:error))"); exit(1)
            }
            print("Rendering check passed: \(values)")
            if self.smokeStep < 2 {
                self.smokeStep += 1
                self.window?.setContentSize(NSSize(width:self.smokeStep == 1 ? 720 : 420, height:800))
                Task { @MainActor in
                    try? await Task.sleep(for:.milliseconds(200))
                    self.checkRendering()
                }
                return
            }
            self.window?.setContentSize(NSSize(width:1160,height:800))
            self.web.evaluateJavaScript("document.querySelector('table')?.scrollIntoView()")
            self.web.takeSnapshot(with:nil) { image, error in
                if let data = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data:data), let png = bitmap.representation(using:.png, properties:[:]) {
                    try? png.write(to:URL(fileURLWithPath:"/tmp/markman-smoke.png"))
                }
                exit(error == nil ? 0 : 1)
            }
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    let options: Options
    var documents: [DocumentWindow] = []
    var launched = false
    var pendingFiles: [URL] = []
    init(options: Options) { self.options = options }
    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        if options.reloadTest {
            Task { @MainActor in
                do { try await checkAutomaticReload(); exit(0) }
                catch { print("Automatic reload check failed: \(error)"); exit(1) }
            }
            return
        }
        if options.editTest {
            Task { @MainActor in
                do { try await checkEditing(); exit(0) }
                catch { print("Editing check failed: \(error)"); exit(1) }
            }
            return
        }
        if options.clipboardTest {
            Task { @MainActor in
                do { try await checkClipboard(); exit(0) }
                catch { print("Clipboard check failed: \(error)"); exit(1) }
            }
            return
        }
        let files = options.files.isEmpty ? pendingFiles : options.files
        launched = true
        if files.isEmpty { chooseFile() } else { files.forEach(open) }
        NSApp.activate(ignoringOtherApps:true)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    // Quitting closes no window one by one: what is still open is announced here.
    func applicationWillTerminate(_ notification: Notification) { documents.forEach { $0.announceClosed() } }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let unsaved = documents.filter { $0.dirty }
        guard !unsaved.isEmpty else { return .terminateNow }
        review(unsaved[...])
        return .terminateLater
    }
    /// Each window with unsaved changes is asked about in turn; one Cancel stops the quit.
    func review(_ rest: ArraySlice<DocumentWindow>) {
        guard let document = rest.first else { NSApp.reply(toApplicationShouldTerminate:true); return }
        if document.autosave {
            document.save { [weak self] saved in
                if saved { self?.review(rest.dropFirst()) } else { NSApp.reply(toApplicationShouldTerminate:false) }
            }
            return
        }
        document.window?.makeKeyAndOrderFront(nil)
        document.askToSave { [weak self] proceed in
            guard proceed else { NSApp.reply(toApplicationShouldTerminate:false); return }
            document.setDirty(false)
            self?.review(rest.dropFirst())
        }
    }
    func application(_ sender: NSApplication, openFiles filenames: [String]) {
        // AppKit also sends positional CLI arguments as an initial open-files event.
        // Our parser already owns those arguments, including option values.
        if !launched {
            if CommandLine.arguments.count == 1 { pendingFiles = filenames.map { URL(fileURLWithPath:$0) } }
        } else {
            filenames.forEach { open(URL(fileURLWithPath:$0)) }
        }
        sender.reply(toOpenOrPrint:.success)
    }
    func open(_ url: URL) {
        do {
            let document = try DocumentWindow(file:url, options:options)
            documents.append(document)
            document.showWindow(nil)
        } catch { NSAlert(error:error).runModal() }
    }
    @objc func chooseFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.plainText, UTType(filenameExtension:"md") ?? .plainText]
        panel.allowsMultipleSelection = true
        if panel.runModal() == .OK { panel.urls.forEach(open) }
        else if documents.isEmpty { NSApp.terminate(nil) }
    }
    var current: DocumentWindow? { documents.first { $0.window == NSApp.keyWindow } }
    @objc func reload() { current?.reload() }
    @objc func saveDocument() { current?.save() }
    // A command of the editor acts on the document in front, and only while that
    // window has the keys: not a sheet over it, the Open panel, or an alert.
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard item.action == #selector(format(_:)) || item.action == #selector(saveDocument) else { return true }
        guard let window = current?.window else { return false }
        return NSApp.keyWindow === window && window.attachedSheet == nil
    }
    @objc func format(_ item: NSMenuItem) {
        if let command = item.representedObject as? String { current?.run(command) }
    }
    @objc func zoomIn() { if let web = current?.web { web.pageZoom = min(3,web.pageZoom + 0.1) } }
    @objc func zoomOut() { if let web = current?.web { web.pageZoom = max(0.5,web.pageZoom - 0.1) } }
    @objc func zoomReset() { current?.web.pageZoom = 1 }
    @objc func theme(_ item: NSMenuItem) {
        guard let theme = item.representedObject as? String else { return }
        for doc in documents { doc.web.callAsyncJavaScript("document.documentElement.dataset.theme = theme", arguments:["theme":theme], in:nil, in:.page) }
    }
    func buildMenu() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem(); let sub = NSMenu(title:title); item.submenu = sub; bar.addItem(item); return sub
        }
        func add(_ menu:NSMenu, _ title:String, _ action:Selector, _ key:String, target:AnyObject? = nil, with modifiers:NSEvent.ModifierFlags = .command) {
            let item = menu.addItem(withTitle:title, action:action, keyEquivalent:key); item.target = target
            item.keyEquivalentModifierMask = modifiers
        }
        // A command of the editor (editor/src/index.js, COMMANDS), run from a menu.
        func command(_ menu:NSMenu, _ title:String, _ name:String, _ key:String, with modifiers:NSEvent.ModifierFlags = .command) {
            let item = menu.addItem(withTitle:title, action:#selector(format(_:)), keyEquivalent:key)
            item.target = self; item.representedObject = name; item.keyEquivalentModifierMask = modifiers
        }
        let app = menu("Markman")
        add(app,"Quit Markman",#selector(NSApplication.terminate(_:)),"q")
        let file = menu("File")
        add(file,"Open…",#selector(chooseFile),"o",target:self)
        add(file,"Save",#selector(saveDocument),"s",target:self)
        add(file,"Reload",#selector(reload),"r",target:self)
        add(file,"Close",#selector(NSWindow.performClose(_:)),"w")
        let edit = menu("Edit")
        command(edit,"Undo","undo","z")
        command(edit,"Redo","redo","z",with:[.command,.shift])
        edit.addItem(.separator())
        add(edit,"Cut",#selector(NSText.cut(_:)),"x")
        add(edit,"Copy",#selector(NSText.copy(_:)),"c")
        add(edit,"Paste",#selector(ClipboardKeeper.pasteAsked(_:)),"v",target:ClipboardKeeper.shared)
        add(edit,"Paste and Match Style",#selector(NSTextView.pasteAsPlainText(_:)),"v",with:[.command,.option,.shift])
        add(edit,"Select All",#selector(NSText.selectAll(_:)),"a")
        let format = menu("Format")
        command(format,"Next Line Style","kind-next","]")
        command(format,"Previous Line Style","kind-previous","[")
        format.addItem(withTitle:"Text → Bullet → Number → To-Do → Quote → Code", action:nil, keyEquivalent:"")
        format.addItem(.separator())
        command(format,"Bulleted List","bullet","l")
        command(format,"Numbered List","number","n")
        command(format,"To-Do","todo","t")
        format.addItem(.separator())
        command(format,"Heading, or Larger Heading","heading-more","=")
        command(format,"Smaller Heading, or Text","heading-less","-")
        format.addItem(.separator())
        command(format,"Bold","bold","b")
        command(format,"Italic","italic","i")
        command(format,"Code","code","e")
        command(format,"Strikethrough","strike","x",with:[.command,.shift])
        command(format,"Link…","link","k")
        format.addItem(.separator())
        // (no key is bound here: a menu that took Tab would take it from every dialog too)
        command(format,"Indent  (Tab)","indent","")
        command(format,"Outdent  (Shift-Tab)","outdent","")
        format.addItem(.separator())
        command(format,"Add Table Row Below","row-below","\r")
        command(format,"Add Table Column to the Right","column-right","\r",with:[.command,.shift])
        let view = menu("View")
        add(view,"Zoom In",#selector(zoomIn),"=",target:self,with:[.command,.option])
        add(view,"Zoom Out",#selector(zoomOut),"-",target:self,with:[.command,.option])
        add(view,"Actual Size",#selector(zoomReset),"0",target:self)
        view.addItem(.separator())
        for name in ["system","light","dark"] {
            let item = view.addItem(withTitle:name.capitalized, action:#selector(theme(_:)), keyEquivalent:"")
            item.representedObject = name; item.target = self
        }
        NSApp.mainMenu = bar
    }
}

do {
    let options = try Options.parse()
    if options.validateOnly { exit(0) }
    let application = NSApplication.shared
    application.setActivationPolicy(.regular)
    let delegate = AppDelegate(options:options)
    application.delegate = delegate
    application.run()
} catch {
    FileHandle.standardError.write(Data("markman: \(error.localizedDescription)\n".utf8))
    exit(1)
}
