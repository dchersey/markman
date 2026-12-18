// SPDX-License-Identifier: GPL-3.0-only
import Foundation

/// Watch the path rather than an open file descriptor, so atomic saves and
/// delete/recreate operations keep working. Reads happen off the UI thread.
@MainActor
final class DocumentWatcher {
    private var task: Task<Void, Never>?
    private let known: Known

    /// The text the window already has: what it read, or what it last saved.
    private final class Known: @unchecked Sendable {
        private let lock = NSLock()
        private var text: String
        init(_ text: String) { self.text = text }
        var value: String {
            get { lock.lock(); defer { lock.unlock() }; return text }
            set { lock.lock(); text = newValue; lock.unlock() }
        }
    }

    /// Markman wrote this itself: it is not a change from outside.
    func wrote(_ text: String) { known.value = text }

    init(file: URL, initialText: String, onChange: @escaping @MainActor @Sendable (String) -> Void) {
        let known = Known(initialText)
        self.known = known
        task = Task.detached(priority:.utility) {
            var candidate: String?
            while !Task.isCancelled {
                do { try await Task.sleep(for:.milliseconds(500)) }
                catch { return }
                // Keep the last good preview while the path is absent, unreadable,
                // or temporarily contains incomplete UTF-8 during a save.
                guard let text = try? String(contentsOf:file, encoding:.utf8) else {
                    candidate = nil
                    continue
                }
                guard !Task.isCancelled else { return }
                // Two matching reads debounce a burst of writes. Compare actual
                // content, including same-size edits and preserved timestamps.
                if text == candidate && text != known.value {
                    known.value = text
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        onChange(text)
                    }
                }
                candidate = text
            }
        }
    }

    func stop() { task?.cancel(); task = nil }
    deinit { task?.cancel() }
}
