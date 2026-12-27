import Foundation

/// Remembers the last full control list a caller read of one window and reduces the next read to
/// what changed.
///
/// A real window is hundreds of controls and between two actions almost nothing changes, so the
/// reply carries only the changed lines (prefixed `~`) and the numbers that disappeared (prefixed
/// `-`). Baselines are kept per caller: two sessions reading the same window must not shorten
/// each other's replies.
public final class SnapshotDiff {
    public struct Key: Hashable {
        public let clientId: String
        public let pid: Int
        public let windowId: Int?

        public init(clientId: String, pid: Int, windowId: Int?) {
            self.clientId = clientId
            self.pid = pid
            self.windowId = windowId
        }
    }

    public struct Result: Equatable {
        /// The lines to put in `tree`: every control, or only the changes when `isDiff`.
        public let lines: [String]
        public let changed: Int
        public let removed: [String]
        public let unchanged: Int
        /// False when the caller asked for everything or this window had never been read.
        public let isDiff: Bool
    }

    private let lock = NSLock()
    private var previous: [Key: [String: String]] = [:]

    public init() {}

    /// Reduces `elements` against the last read of this window and remembers it as the new
    /// baseline. `full` returns everything and still resets the baseline.
    ///
    /// `complete` is false for a read that did not see the whole window (its budget ran out, or
    /// nothing came back). Such a read says nothing about the controls it did not reach, so it is
    /// not compared against the last one, does not report them as gone, and does not replace the
    /// baseline: its lines go out whole, and the next complete read is compared with the last
    /// complete one.
    public func apply(key: Key, elements: [SnapshotElement], full: Bool, complete: Bool = true) -> Result {
        lock.lock()
        defer { lock.unlock() }

        var fresh: [String: String] = [:]
        var fingerprints: [String] = []
        fresh.reserveCapacity(elements.count)
        fingerprints.reserveCapacity(elements.count)
        for element in elements {
            let fingerprint = SnapshotText.fingerprint(element)
            fresh[element.ref] = fingerprint
            fingerprints.append(fingerprint)
        }

        guard complete else {
            return Result(lines: elements.map(SnapshotText.line), changed: 0, removed: [], unchanged: elements.count, isDiff: false)
        }
        guard !full, let old = previous[key] else {
            previous[key] = fresh
            return Result(
                lines: elements.map(SnapshotText.line), changed: 0, removed: [],
                unchanged: elements.count, isDiff: false
            )
        }

        var lines: [String] = []
        var changed = 0
        var unchanged = 0
        for (index, element) in elements.enumerated() {
            // A control never seen before counts as changed: the model has no line for it yet.
            if old[element.ref] == fingerprints[index] {
                unchanged += 1
            } else {
                lines.append("~ " + SnapshotText.line(element))
                changed += 1
            }
        }
        let removed = old.keys.filter { fresh[$0] == nil }.sorted(by: refOrder)
        lines.append(contentsOf: removed.map { "- \($0)" })
        previous[key] = fresh
        return Result(lines: lines, changed: changed, removed: removed, unchanged: unchanged, isDiff: true)
    }

    /// Drops one window's baseline, so the next read of it is complete.
    public func forget(_ key: Key) {
        lock.lock()
        previous[key] = nil
        lock.unlock()
    }

    /// Drops every baseline of a caller; returns how many there were.
    @discardableResult
    public func removeClient(_ clientId: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let keys = previous.keys.filter { $0.clientId == clientId }
        for key in keys { previous[key] = nil }
        return keys.count
    }

    public var baselineCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return previous.count
    }

    /// `e2` before `e10`: by number, so a removed list reads in a predictable order.
    private func refOrder(_ lhs: String, _ rhs: String) -> Bool {
        guard let l = Int(lhs.dropFirst()), let r = Int(rhs.dropFirst()) else { return lhs < rhs }
        return l < r
    }
}
