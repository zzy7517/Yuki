import Foundation

/// `actions.jsonl`: the helper's own record of the actions it was asked to perform, so that a
/// request repeated after a crash is answered instead of performed twice.
///
/// Before an action runs a `start` line is appended; when it is over an `end` line follows with
/// the result as the host will receive it (never a screenshot). A repeated `actionId` is looked up
/// here: a finished action replays its result, a started one answers `duplicate_action`, meaning
/// the previous attempt may or may not have happened and nothing is done a second time.
///
/// One helper writes the file, so there is no file lock. On start the file is compacted to the
/// last `keep` actions. A line that cannot be parsed is counted for the startup diagnostic and
/// left out, and the original file is copied beside the new one before anything is overwritten.
public final class ActionJournal {
    public static let defaultKeep = 2000

    public enum Outcome: Equatable {
        case success(JSONValue)
        case failure(code: String, message: String, hint: String?)
    }

    public struct Entry: Equatable {
        public let actionId: String
        public let clientId: String
        public let method: String
        public let pid: Int?
        public let startedAt: String
        public var endedAt: String?
        /// Nil while the action has started and not reported a result.
        public var outcome: Outcome?

        /// Started, and no result known: whether it happened is not known either.
        public var isPending: Bool { outcome == nil }
    }

    public enum Failure: Error, Equatable {
        case cannotOpen(String)
        case cannotWrite(String)
        case cannotRewrite(String)
    }

    public let fileURL: URL
    public let keep: Int
    /// Line numbers of the stored lines that could not be read at start.
    public let unreadableLines: [Int]

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var order: [String] = []
    private var fd: Int32 = -1

    public init(fileURL: URL, keep: Int = ActionJournal.defaultKeep) throws {
        self.fileURL = fileURL
        self.keep = max(1, keep)

        let loaded = Self.read(fileURL)
        unreadableLines = loaded.unreadable
        for record in loaded.records { apply(record) }

        let kept: [Entry]
        let tooMany = order.count > self.keep
        if tooMany {
            kept = order.suffix(self.keep).compactMap { entries[$0] }
        } else {
            kept = order.compactMap { entries[$0] }
        }
        if tooMany || !loaded.unreadable.isEmpty {
            if !loaded.unreadable.isEmpty { try Self.keepCopy(of: fileURL) }
            try Self.rewrite(fileURL, entries: kept)
            // The index now mirrors the rewritten file.
            entries.removeAll()
            order.removeAll()
            for entry in kept {
                apply(.start(actionId: entry.actionId, clientId: entry.clientId, method: entry.method, pid: entry.pid, at: entry.startedAt))
                if let outcome = entry.outcome {
                    apply(.end(actionId: entry.actionId, at: entry.endedAt ?? entry.startedAt, outcome: outcome))
                }
            }
        }

        fd = open(fileURL.path, O_WRONLY | O_APPEND | O_CREAT, 0o600)
        guard fd >= 0 else { throw Failure.cannotOpen(fileURL.path) }
    }

    deinit {
        if fd >= 0 { close(fd) }
    }

    /// What the journal knows about an action id: nil when it has never been started.
    public func entry(_ actionId: String) -> Entry? {
        lock.lock()
        defer { lock.unlock() }
        return entries[actionId]
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return entries.count
    }

    /// Appends the start line. The caller answers a repeated id before getting here.
    public func begin(_ actionId: String, clientId: String, method: String, pid: Int?, at date: Date = Date()) throws {
        lock.lock()
        defer { lock.unlock() }
        let entry = Entry(actionId: actionId, clientId: clientId, method: method, pid: pid, startedAt: Self.stamp(date))
        try appendLocked(Self.startRecord(entry))
        apply(.start(actionId: actionId, clientId: clientId, method: method, pid: pid, at: entry.startedAt))
    }

    /// Appends the end line with what the action came to.
    public func finish(_ actionId: String, with outcome: Outcome, at date: Date = Date()) throws {
        lock.lock()
        defer { lock.unlock() }
        guard entries[actionId] != nil else { return }
        let endedAt = Self.stamp(date)
        try appendLocked(Self.endRecord(actionId: actionId, at: endedAt, outcome: outcome))
        apply(.end(actionId: actionId, at: endedAt, outcome: outcome))
    }

    // MARK: - Records

    private enum Record {
        case start(actionId: String, clientId: String, method: String, pid: Int?, at: String)
        case end(actionId: String, at: String, outcome: Outcome)
    }

    private func apply(_ record: Record) {
        switch record {
        case .start(let actionId, let clientId, let method, let pid, let at):
            if entries[actionId] == nil { order.append(actionId) }
            entries[actionId] = Entry(actionId: actionId, clientId: clientId, method: method, pid: pid, startedAt: at)
        case .end(let actionId, let at, let outcome):
            entries[actionId]?.endedAt = at
            entries[actionId]?.outcome = outcome
        }
    }

    private static func startRecord(_ entry: Entry) -> JSONValue {
        .object([
            "v": .int(1), "event": .string("start"), "actionId": .string(entry.actionId),
            "clientId": .string(entry.clientId), "method": .string(entry.method),
            "pid": entry.pid.map { .int($0) } ?? .null, "at": .string(entry.startedAt),
        ])
    }

    private static func endRecord(actionId: String, at: String, outcome: Outcome) -> JSONValue {
        var members: [String: JSONValue] = [
            "v": .int(1), "event": .string("end"), "actionId": .string(actionId), "at": .string(at),
        ]
        switch outcome {
        case .success(let result):
            members["ok"] = .bool(true)
            members["result"] = result
        case .failure(let code, let message, let hint):
            members["ok"] = .bool(false)
            var error: [String: JSONValue] = ["code": .string(code), "message": .string(message)]
            if let hint { error["hint"] = .string(hint) }
            members["error"] = .object(error)
        }
        return .object(members)
    }

    /// Decodes one stored line.
    private static func decodeRecord(_ root: JSONValue) throws -> Record {
        guard let members = root.members, members["v"]?.wholeNumber == 1,
              let event = members["event"]?.text, let actionId = members["actionId"]?.text,
              let at = members["at"]?.text
        else { throw Failure.cannotRewrite("not a journal record") }
        switch event {
        case "start":
            guard let clientId = members["clientId"]?.text, let method = members["method"]?.text,
                  let pid = members["pid"], pid == .null || pid.wholeNumber != nil
            else { throw Failure.cannotRewrite("start record is incomplete") }
            return .start(actionId: actionId, clientId: clientId, method: method, pid: pid.wholeNumber, at: at)
        case "end":
            guard let outcome = outcome(fromEnd: members) else {
                throw Failure.cannotRewrite("end record has no outcome")
            }
            return .end(actionId: actionId, at: at, outcome: outcome)
        default:
            throw Failure.cannotRewrite("unknown event")
        }
    }

    /// The outcome an end record carries, or nil when it does not read as one.
    static func outcome(fromEnd members: [String: JSONValue]) -> Outcome? {
        switch members["ok"] {
        case .bool(true):
            guard let result = members["result"] else { return nil }
            return .success(result)
        case .bool(false):
            guard let error = members["error"], let failure = WireError.from(json: error) else { return nil }
            return .failure(code: failure.code.rawValue, message: failure.message, hint: failure.hint)
        default:
            return nil
        }
    }

    // MARK: - File

    private func appendLocked(_ record: JSONValue) throws {
        var line = try record.encoded()
        line.append(0x0A)
        let written = line.withUnsafeBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            var done = 0
            while done < raw.count {
                let n = write(fd, base.advanced(by: done), raw.count - done)
                if n < 0 {
                    if errno == EINTR { continue }
                    return -1
                }
                done += n
            }
            return done
        }
        guard written == line.count else { throw Failure.cannotWrite(fileURL.path) }
    }

    private struct Loaded {
        var records: [Record] = []
        var unreadable: [Int] = []
    }

    /// Reads the file line by line. A line that does not parse is counted with its number and
    /// skipped, so one torn write at the end of a crash does not hide the actions before it.
    private static func read(_ fileURL: URL) -> Loaded {
        var loaded = Loaded()
        guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else { return loaded }
        let bytes = [UInt8](data)
        var start = 0
        var number = 0
        while start < bytes.count {
            number += 1
            var end = start
            while end < bytes.count, bytes[end] != 0x0A { end += 1 }
            if end > start {
                do {
                    loaded.records.append(try decodeRecord(JSONValue.parse(Data(bytes[start..<end]))))
                } catch {
                    loaded.unreadable.append(number)
                }
            }
            start = end + 1
        }
        return loaded
    }

    private static func stamp(_ date: Date) -> String {
        ISO8601DateFormatter().string(from: date)
    }

    /// Replaces the file with the records of `entries`, each with its start and, when known, end
    /// line, through a temporary file so a crash mid-way leaves the old file whole.
    private static func rewrite(_ fileURL: URL, entries: [Entry]) throws {
        var out = Data()
        for entry in entries {
            out.append(try encodedLine(startRecord(entry)))
            if let outcome = entry.outcome {
                out.append(try encodedLine(endRecord(actionId: entry.actionId, at: entry.endedAt ?? entry.startedAt, outcome: outcome)))
            }
        }
        let temporary = fileURL.deletingLastPathComponent().appendingPathComponent(fileURL.lastPathComponent + ".tmp")
        do {
            try out.write(to: temporary, options: .atomic)
        } catch {
            throw Failure.cannotRewrite(temporary.path)
        }
        guard rename(temporary.path, fileURL.path) == 0 else { throw Failure.cannotRewrite(fileURL.path) }
    }

    private static func encodedLine(_ record: JSONValue) throws -> Data {
        var data = try record.encoded()
        data.append(0x0A)
        return data
    }

    /// A copy of the file as it was, beside it, before a rewrite drops what could not be read.
    private static func keepCopy(of fileURL: URL) throws {
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let copy = fileURL.deletingLastPathComponent()
            .appendingPathComponent("\(fileURL.lastPathComponent).unreadable-\(stamp)")
        do {
            try FileManager.default.copyItem(at: fileURL, to: copy)
        } catch {
            throw Failure.cannotRewrite(copy.path)
        }
    }
}
