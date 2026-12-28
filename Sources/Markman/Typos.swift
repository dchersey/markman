// SPDX-License-Identifier: GPL-3.0-only
import Foundation

/// The list of typos that are corrected as they are typed (README, "Autocorrect"),
/// and how it learns a line.
struct Typos: Sendable {
    /// The list every document corrects from (a check points it somewhere else).
    @MainActor static var shared = Typos()

    /// Where the list is: `words`, and beside it `learn` where another program keeps
    /// the list.
    var folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/autocorrect")
    var list: URL { folder.appendingPathComponent("words") }
    var helper: URL { folder.appendingPathComponent("learn") }

    /// The list as text; nothing if there is none.
    func read() -> String { (try? String(contentsOf:list, encoding:.utf8)) ?? "" }

    /// Whether this is a line the editor learns, with the typo it is for: `teh` and
    /// `teh the`, `BUt` and `BUt But` (matched exactly), `-tino` and `-tino -tion`.
    /// A word is letters, digits and apostrophes (`t8hink think`); the typo has a letter.
    static func learnable(key: String, line: String, cased: Bool) -> Bool {
        guard line.utf8.count <= 80,
              let found = line.wholeMatch(of: #/(-?)([A-Za-z0-9']+) (-?)([A-Za-z0-9']+)/#) else { return false }
        let (_, dash, typo, other, right) = found.output
        guard dash == other, typo != right, typo.contains(where: { $0.isASCII && $0.isLetter }) else { return false }
        if dash == "-" { return !cased && line == line.lowercased() && key == "-" + typo }
        if cased { return typo.lowercased() == right.lowercased() && key == typo }
        return typo == typo.lowercased() && key == typo
    }

    /// `text` with `line` in it, in place of the line whose typo is `key` (compared
    /// exactly when `cased`). Comments, and lines written with an arrow, stay.
    static func put(_ text: String, key: String, line: String, cased: Bool) -> String {
        var kept = text.components(separatedBy:"\n").filter { old in
            if old.contains("->") || old.wholeMatch(of: #/\s*\#.*/#) != nil { return true }
            guard let found = old.wholeMatch(of: #/\s*(.*?)\s+\S+\s*/#) else { return true }
            let typo = found.output.1.split(whereSeparator:\.isWhitespace).joined(separator:" ")
            return (cased ? typo : typo.lowercased()) != key
        }
        while kept.last == "" { kept.removeLast() }
        return (kept + [line]).joined(separator:"\n") + "\n"
    }

    /// The list learns `line`. Where there is a program at `learn` beside the list it
    /// is asked to (`learn KEY LINE`, and `cased` when the typo is matched exactly):
    /// the list is then some other program's to keep. Otherwise the line is written
    /// into the list, which is made if there was none. False if it was not learned.
    func learn(key: String, line: String, cased: Bool) -> Bool {
        guard Typos.learnable(key:key, line:line, cased:cased) else { return false }
        if FileManager.default.isExecutableFile(atPath:helper.path) {
            let task = Process()
            task.executableURL = helper
            task.arguments = [key, line] + (cased ? ["cased"] : [])
            task.standardInput = FileHandle.nullDevice
            task.standardOutput = FileHandle.nullDevice
            task.standardError = FileHandle.nullDevice
            do { try task.run() } catch { return false }
            task.waitUntilExit()
            return task.terminationStatus == 0
        }
        do {
            try FileManager.default.createDirectory(at:folder, withIntermediateDirectories:true)
            // (a list that is a link to a file elsewhere stays one)
            let file = list.resolvingSymlinksInPath()
            try Typos.put(read(), key:key, line:line, cased:cased).write(to:file, atomically:true, encoding:.utf8)
            return true
        } catch { return false }
    }
}
