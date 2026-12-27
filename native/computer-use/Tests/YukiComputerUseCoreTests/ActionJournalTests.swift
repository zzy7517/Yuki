import XCTest
@testable import YukiComputerUseCore

final class ActionJournalTests: XCTestCase {
    private func open(_ directory: URL, keep: Int = ActionJournal.defaultKeep) throws -> ActionJournal {
        try ActionJournal(fileURL: directory.appendingPathComponent("actions.jsonl"), keep: keep)
    }

    private func lines(_ journal: ActionJournal) throws -> [JSONValue] {
        try String(decoding: Data(contentsOf: journal.fileURL), as: UTF8.self)
            .split(separator: "\n").map { try JSONValue.parse(Data($0.utf8)) }
    }

    private let epoch = Date(timeIntervalSince1970: 1_700_000_000)
    private let result = JSONValue.object(["ref": .string("e7"), "delivery": .string("ax")])

    // MARK: - The three cases of a repeated actionId

    func testTheFirstTimeWritesAStartAndAnEndLine() throws {
        let directory = try makeTemporaryDirectory()
        let journal = try open(directory)
        XCTAssertNil(journal.entry("a1"), "nothing is known of an action never started")
        XCTAssertEqual(journal.unreadableLines, [])

        try journal.begin("a1", clientId: "c", method: "click", pid: 42, at: epoch)
        XCTAssertEqual(try lines(journal), [
            .object([
                "v": .int(1), "event": .string("start"), "actionId": .string("a1"), "clientId": .string("c"),
                "method": .string("click"), "pid": .int(42), "at": .string("2023-11-14T22:13:20Z"),
            ]),
        ])
        var pending = journal.entry("a1")
        XCTAssertEqual(pending?.isPending, true)
        XCTAssertNil(pending?.outcome)

        try journal.finish("a1", with: .success(result), at: epoch.addingTimeInterval(1))
        let stored = try lines(journal)
        XCTAssertEqual(stored.count, 2)
        XCTAssertEqual(stored[1]["event"], .string("end"))
        XCTAssertEqual(stored[1]["actionId"], .string("a1"))
        XCTAssertEqual(stored[1]["ok"], .bool(true))
        XCTAssertEqual(stored[1]["result"], result)
        XCTAssertEqual(stored[1]["at"], .string("2023-11-14T22:13:21Z"))
        pending = journal.entry("a1")
        XCTAssertEqual(pending?.outcome, .success(result))
        XCTAssertEqual(pending?.endedAt, "2023-11-14T22:13:21Z")
        XCTAssertEqual(pending?.clientId, "c")
        XCTAssertEqual(pending?.method, "click")
        XCTAssertEqual(pending?.pid, 42)

        // The file was created private to this user.
        let mode = try FileManager.default.attributesOfItem(atPath: journal.fileURL.path)[.posixPermissions] as? NSNumber
        XCTAssertEqual((mode?.intValue ?? 0) & 0o777, 0o600)
    }

    func testARepeatedActionWithAResultIsRecognisedAfterARestart() throws {
        let directory = try makeTemporaryDirectory()
        let first = try open(directory)
        try first.begin("a1", clientId: "c", method: "type", pid: 7, at: epoch)
        try first.finish("a1", with: .success(result), at: epoch)
        // A failure too, with its hint, replays as the same failure.
        try first.begin("a2", clientId: "c", method: "click", pid: 7, at: epoch)
        try first.finish("a2", with: .failure(code: "ref_stale", message: "gone", hint: "Read the state again"), at: epoch)

        let second = try open(directory)
        XCTAssertEqual(second.entry("a1")?.outcome, .success(result), "the stored result, verbatim, for the replay")
        XCTAssertEqual(second.entry("a2")?.outcome, .failure(code: "ref_stale", message: "gone", hint: "Read the state again"))
        XCTAssertEqual(second.count, 2)
    }

    func testARepeatedActionWithoutAResultIsLeftPending() throws {
        let directory = try makeTemporaryDirectory()
        let first = try open(directory)
        try first.begin("a1", clientId: "c", method: "click", pid: 7, at: epoch)
        // No end line: the helper went away mid-action.
        let second = try open(directory)
        let entry = second.entry("a1")
        XCTAssertNotNil(entry)
        XCTAssertEqual(entry?.isPending, true, "started, and whether it happened is not known: the caller answers duplicate_action")
        XCTAssertNil(entry?.outcome)
        XCTAssertEqual(try lines(second).count, 1, "nothing was written to the file by reading it")
        // An action without a pid is a start record too.
        try second.begin("a3", clientId: "d", method: "key", pid: nil, at: epoch)
        XCTAssertEqual(second.entry("a3")?.pid, nil)
        XCTAssertEqual(try lines(second)[1]["pid"], .null)
    }

    // MARK: - Compaction on start

    func testKeepsOnlyTheMostRecentActions() throws {
        let directory = try makeTemporaryDirectory()
        let first = try open(directory, keep: 5)
        for index in 0..<8 {
            let id = "a\(index)"
            try first.begin(id, clientId: "c", method: "click", pid: 1, at: epoch.addingTimeInterval(TimeInterval(index)))
            if index % 2 == 0 { try first.finish(id, with: .success(result), at: epoch) }
        }
        XCTAssertEqual(try lines(first).count, 12)

        let second = try open(directory, keep: 5)
        XCTAssertEqual(second.count, 5)
        for index in 0..<3 { XCTAssertNil(second.entry("a\(index)"), "a\(index) was dropped") }
        for index in 3..<8 { XCTAssertNotNil(second.entry("a\(index)"), "a\(index) was kept") }
        XCTAssertEqual(second.entry("a4")?.outcome, .success(result))
        XCTAssertEqual(second.entry("a5")?.isPending, true)
        // The file holds exactly the kept actions: a4 and a6 finished, the others pending.
        let stored = try lines(second)
        XCTAssertEqual(stored.map { $0["actionId"]?.text ?? "" }, ["a3", "a4", "a4", "a5", "a6", "a6", "a7"])
        XCTAssertEqual(stored.map { $0["event"]?.text ?? "" }, ["start", "start", "end", "start", "start", "end", "start"])
        // Writing goes on after the compaction.
        try second.begin("a9", clientId: "c", method: "click", pid: 1, at: epoch)
        let third = try open(directory, keep: 5)
        XCTAssertEqual(third.entry("a9")?.isPending, true)
        XCTAssertEqual(third.count, 5, "a3 was the oldest to go this time")
        XCTAssertNil(third.entry("a3"))
        XCTAssertNotNil(third.entry("a4"))
    }

    func testTheDefaultKeepsTwoThousandActions() throws {
        let directory = try makeTemporaryDirectory()
        let first = try open(directory)
        for index in 0...2000 {
            try first.begin("a\(index)", clientId: "c", method: "click", pid: 1, at: epoch)
        }
        XCTAssertEqual(ActionJournal.defaultKeep, 2000)
        let second = try open(directory)
        XCTAssertEqual(second.count, 2000)
        XCTAssertNil(second.entry("a0"))
        XCTAssertNotNil(second.entry("a2000"))
    }

    func testAFileThatFitsIsNotRewritten() throws {
        let directory = try makeTemporaryDirectory()
        let first = try open(directory, keep: 5)
        try first.begin("a1", clientId: "c", method: "click", pid: 1, at: epoch)
        let before = try Data(contentsOf: first.fileURL)
        let modified = try FileManager.default.attributesOfItem(atPath: first.fileURL.path)[.modificationDate]
        _ = try open(directory, keep: 5)
        XCTAssertEqual(try Data(contentsOf: first.fileURL), before)
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: first.fileURL.path)[.modificationDate] as? Date, modified as? Date)
    }

    // MARK: - Lines that do not read

    func testALineThatDoesNotReadIsReportedAndTheOriginalKept() throws {
        let directory = try makeTemporaryDirectory()
        let file = directory.appendingPathComponent("actions.jsonl")
        let good = "{\"v\":1,\"event\":\"start\",\"actionId\":\"a1\",\"clientId\":\"c\",\"method\":\"click\",\"pid\":1,\"at\":\"2023-11-14T22:13:20Z\"}"
        let torn = "{\"v\":1,\"event\":\"start\",\"actionId\":\"a2\",\"clientId\":\"c\",\"meth"
        let later = "{\"v\":1,\"event\":\"start\",\"actionId\":\"a3\",\"clientId\":\"c\",\"method\":\"click\",\"pid\":1,\"at\":\"2023-11-14T22:13:20Z\"}"
        try "\(good)\n\(torn)\n\n\(later)\n".write(to: file, atomically: true, encoding: .utf8)

        let journal = try open(directory)
        XCTAssertEqual(journal.unreadableLines, [2], "the torn line, by its number")
        XCTAssertNotNil(journal.entry("a1"), "the actions around it are kept")
        XCTAssertNotNil(journal.entry("a3"))
        XCTAssertEqual(journal.count, 2)
        // The file as it was is copied beside the new one before it is overwritten.
        let copies = try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.contains("unreadable") }
        XCTAssertEqual(copies.count, 1)
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent(copies[0]), encoding: .utf8), "\(good)\n\(torn)\n\n\(later)\n")
        XCTAssertEqual(try lines(journal).map { $0["actionId"]?.text ?? "" }, ["a1", "a3"])
        // The next start finds the file clean.
        try journal.begin("a4", clientId: "c", method: "click", pid: 1, at: epoch)
        XCTAssertEqual(try open(directory).unreadableLines, [])
        XCTAssertEqual(try open(directory).count, 3)
    }

    func testAnEndLineWithoutAnOutcomeIsUnreadable() {
        XCTAssertNil(ActionJournal.outcome(fromEnd: ["v": .int(1), "event": .string("end")]))
        XCTAssertNil(ActionJournal.outcome(fromEnd: ["ok": .bool(true)]))
        XCTAssertNil(ActionJournal.outcome(fromEnd: ["ok": .bool(false), "error": .object(["code": .string("x")])]))
        XCTAssertNil(ActionJournal.outcome(fromEnd: ["ok": .string("yes")]))
        XCTAssertEqual(ActionJournal.outcome(fromEnd: ["ok": .bool(false), "error": .object([
            "code": .string("paused"), "message": .string("nope"), "hint": .string("later"),
        ])]), .failure(code: "paused", message: "nope", hint: "later"))
    }

    // MARK: - Writing

    func testFinishingAnUnknownActionWritesNothing() throws {
        let directory = try makeTemporaryDirectory()
        let journal = try open(directory)
        try journal.finish("nobody", with: .success(result))
        XCTAssertEqual(try lines(journal), [])
    }

    func testADirectoryThatCannotBeWrittenIsRefusedAtStart() throws {
        let directory = try makeTemporaryDirectory()
        let file = directory.appendingPathComponent("actions.jsonl")
        try "not a directory".write(to: file, atomically: true, encoding: .utf8)
        // The path exists as a file, so it cannot be the directory of the journal either way.
        XCTAssertThrowsError(try ActionJournal(fileURL: file.appendingPathComponent("actions.jsonl")))
        // Unparsable content alone is no reason to refuse: it is reported and compacted.
        try "garbage\n".write(to: file, atomically: true, encoding: .utf8)
        let journal = try open(directory)
        XCTAssertEqual(journal.unreadableLines, [1])
        try journal.begin("a1", clientId: "c", method: "click", pid: 1, at: epoch)
        XCTAssertEqual(journal.count, 1)
    }
}
