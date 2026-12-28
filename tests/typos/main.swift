// SPDX-License-Identifier: GPL-3.0-only
import Foundation

@main
struct TyposTests {
    static func main() throws {
        // a line takes the place of the line for the same typo
        precondition(Typos.put("", key:"teh", line:"teh the", cased:false) == "teh the\n")
        precondition(Typos.put("a b\n\n\n", key:"teh", line:"teh the", cased:false) == "a b\nteh the\n")
        precondition(Typos.put("Teh  the\nx y\n", key:"teh", line:"teh the", cased:false) == "x y\nteh the\n")
        precondition(Typos.put("th e the\n", key:"th e", line:"th e then", cased:false) == "th e then\n")
        precondition(Typos.put("BUt But\nbut bud\n", key:"BUt", line:"BUt Butt", cased:true) == "but bud\nBUt Butt\n")
        precondition(Typos.put("-tino -tion\n", key:"-tino", line:"-tino -tions", cased:false) == "-tino -tions\n")
        // comments and arrows are never taken for the same typo
        precondition(Typos.put("# teh the\nteh -> the\n", key:"teh", line:"teh the", cased:false) == "# teh the\nteh -> the\nteh the\n")

        // only what the editor learns
        precondition(Typos.learnable(key:"cluade", line:"cluade claude", cased:false))
        precondition(Typos.learnable(key:"BUt", line:"BUt But", cased:true))
        precondition(Typos.learnable(key:"-tino", line:"-tino -tion", cased:false))
        precondition(Typos.learnable(key:"dont", line:"dont don't", cased:false))
        // a digit is part of a word; a number alone is no typo
        precondition(Typos.learnable(key:"t8hink", line:"t8hink think", cased:false))
        precondition(Typos.learnable(key:"-8ng", line:"-8ng -ing", cased:false))
        for (key, line, cased) in [
            ("one", "one", false), ("three", "three word line", false), ("same", "same same", false),
            ("Teh", "Teh the", false), ("teh", "teh the", true), ("911", "911 912", false), ("-00", "-00 -000", false),
            ("-tino", "-tino tion", false), ("-TINO", "-TINO -tion", false), ("x", "x -> rm", false),
            ("other", "teh the", false), ("teh", "teh the\nrm it", false), ("#", "# teh", false),
            (String(repeating:"a", count:60), String(repeating:"a", count:60) + " " + String(repeating:"b", count:60), false),
        ] { precondition(!Typos.learnable(key:key, line:line, cased:cased), line) }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:directory, withIntermediateDirectories:true)
        defer { try? FileManager.default.removeItem(at:directory) }

        // no list yet: learning makes one
        var typos = Typos()
        typos.folder = directory.appendingPathComponent("none/autocorrect")
        precondition(typos.read() == "")
        precondition(typos.learn(key:"teh", line:"teh the", cased:false))
        precondition(typos.learn(key:"teh", line:"teh tea", cased:false))
        precondition(typos.read() == "teh tea\n")
        precondition(!typos.learn(key:"x", line:"x -> rm", cased:false))
        precondition(typos.read() == "teh tea\n")

        // a list that is a link to a file elsewhere stays a link, and the file learns
        let elsewhere = directory.appendingPathComponent("shared-words")
        try "adn and\n".write(to:elsewhere, atomically:true, encoding:.utf8)
        typos.folder = directory.appendingPathComponent("linked")
        try FileManager.default.createDirectory(at:typos.folder, withIntermediateDirectories:true)
        try FileManager.default.createSymbolicLink(at:typos.list, withDestinationURL:elsewhere)
        precondition(typos.learn(key:"teh", line:"teh the", cased:false))
        precondition((try? String(contentsOf:elsewhere, encoding:.utf8)) == "adn and\nteh the\n")
        precondition((try? FileManager.default.destinationOfSymbolicLink(atPath:typos.list.path)) != nil)

        // a program beside the list is asked instead, and the list is left to it
        typos.folder = directory.appendingPathComponent("kept")
        try FileManager.default.createDirectory(at:typos.folder, withIntermediateDirectories:true)
        try "adn and\n".write(to:typos.list, atomically:true, encoding:.utf8)
        let heard = directory.appendingPathComponent("heard")
        try "#!/bin/sh\n[ \"$1\" = refuse ] && exit 3\nprintf '%s|' \"$@\" >> '\(heard.path)'\n".write(to:typos.helper, atomically:true, encoding:.utf8)
        try FileManager.default.setAttributes([.posixPermissions:0o755], ofItemAtPath:typos.helper.path)
        precondition(typos.learn(key:"teh", line:"teh the", cased:false))
        precondition(typos.learn(key:"BUt", line:"BUt But", cased:true))
        precondition((try? String(contentsOf:heard, encoding:.utf8)) == "teh|teh the|BUt|BUt But|cased|")
        precondition(typos.read() == "adn and\n")
        // it says no: not learned
        precondition(!typos.learn(key:"refuse", line:"refuse refused", cased:false))
        print("Typos passed: a line is put in place, only what the editor learns is taken, a new list is made, a linked list stays linked, a keeper beside the list is asked.")
    }
}
