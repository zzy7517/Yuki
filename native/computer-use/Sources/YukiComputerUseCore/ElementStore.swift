import Foundation

/// Gives the controls of a window numbers (`e1`, `e2`, …) that stay the same from one read to the
/// next, separately for every caller of the helper.
///
/// The model acts by number, so a number must never come to mean a different control. Identity is
/// the live control itself (`isSame`, the platform's own equality on its element handles): a
/// control that survives into the next read keeps its number, and one that went away is never
/// re-bound to a look-alike. A caller that still uses the old number is told the number is stale
/// and reads the state again.
///
/// Tables are per caller because two sessions must not renumber each other's controls, while the
/// counter is per process: a number minted for one caller is never minted again for another.
public final class ElementStore<Handle: AnyObject> {
    /// The cheap half of identity: which app, which window, what kind of control. It narrows the
    /// candidates before `isSame` is asked, which is the exact half.
    public struct Key: Hashable {
        public let pid: Int
        public let windowId: Int?
        public let role: String
        public let subrole: String?
        public let identifier: String?

        public init(pid: Int, windowId: Int?, role: String, subrole: String?, identifier: String?) {
            self.pid = pid
            self.windowId = windowId
            self.role = role
            self.subrole = subrole
            self.identifier = identifier
        }
    }

    private struct Stored {
        var key: Key
        var handle: Handle
        /// The snapshot in which the control was last seen.
        var seen: UInt64
    }

    /// When a caller's table grows past this, controls that were not in its latest read are
    /// dropped, oldest first. A long session that scrolls through a list should not keep every row
    /// it ever saw.
    public let maxEntriesPerClient: Int
    private let isSame: (Handle, Handle) -> Bool
    private let lock = NSLock()

    private var tables: [String: [String: Stored]] = [:]
    private var byKey: [String: [Key: [String]]] = [:]
    private var inProgress: [String: UInt64] = [:]
    private var counter = 0
    private var snapshotSerial: UInt64 = 0

    public init(maxEntriesPerClient: Int = 10_000, isSame: @escaping (Handle, Handle) -> Bool) {
        self.maxEntriesPerClient = max(1, maxEntriesPerClient)
        self.isSame = isSame
    }

    /// Starts one read of a window for `clientId`. Every `assign` until `endSnapshot` belongs to it.
    public func beginSnapshot(clientId: String) {
        lock.lock()
        defer { lock.unlock() }
        snapshotSerial &+= 1
        inProgress[clientId] = snapshotSerial
        if tables[clientId] == nil { tables[clientId] = [:] }
        if byKey[clientId] == nil { byKey[clientId] = [:] }
    }

    /// The number of a control met during a read: its existing number when the same control was
    /// numbered before, a fresh one otherwise. The stored handle moves to the new read's, which is
    /// the one the app can still act on.
    public func assign(clientId: String, key: Key, handle: Handle) -> String {
        lock.lock()
        defer { lock.unlock() }
        let serial = inProgress[clientId] ?? 0
        if let candidates = byKey[clientId]?[key] {
            for ref in candidates {
                // Written in place: taking the table out and putting it back would copy all of it
                // for every control that keeps its number, on every read.
                guard let stored = tables[clientId]?[ref], stored.seen != serial, isSame(stored.handle, handle) else { continue }
                tables[clientId]?[ref] = Stored(key: key, handle: handle, seen: serial)
                return ref
            }
        }
        counter += 1
        let ref = "e\(counter)"
        tables[clientId]?[ref] = Stored(key: key, handle: handle, seen: serial)
        var candidates = byKey[clientId]?[key] ?? []
        candidates.append(ref)
        byKey[clientId]?[key] = candidates
        return ref
    }

    /// Ends a read and returns the numbers dropped to keep the caller's table within bounds.
    @discardableResult
    public func endSnapshot(clientId: String) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        guard let serial = inProgress[clientId] else { return [] }
        inProgress[clientId] = nil
        guard var table = tables[clientId], table.count > maxEntriesPerClient else { return [] }
        // Controls from earlier reads go first, the oldest read's lowest number before its higher
        // ones; the ones just read are what the model is looking at and stay.
        let droppable = table.filter { $0.value.seen != serial }.sorted { lhs, rhs in
            if lhs.value.seen != rhs.value.seen { return lhs.value.seen < rhs.value.seen }
            return number(of: lhs.key) < number(of: rhs.key)
        }
        var dropped: [String] = []
        for (ref, _) in droppable {
            guard table.count > maxEntriesPerClient else { break }
            remove(ref, from: &table, clientId: clientId)
            dropped.append(ref)
        }
        tables[clientId] = table
        return dropped
    }

    /// The control a number names, for acting on it. Whether it is still alive is for the caller
    /// to probe on the handle.
    public func resolve(clientId: String, ref: String) -> ResolvedElement<Handle>? {
        lock.lock()
        defer { lock.unlock() }
        guard let stored = tables[clientId]?[ref] else { return nil }
        return ResolvedElement(ref: ref, key: stored.key, handle: stored.handle)
    }

    /// Forgets a number whose control turned out to be gone, so it is not handed out again.
    public func invalidate(clientId: String, ref: String) {
        lock.lock()
        defer { lock.unlock() }
        guard var table = tables[clientId], table[ref] != nil else { return }
        remove(ref, from: &table, clientId: clientId)
        tables[clientId] = table
    }

    public func count(clientId: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return tables[clientId]?.count ?? 0
    }

    /// Forgets everything about a caller; returns how many numbers it held.
    @discardableResult
    public func removeClient(clientId: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let count = tables[clientId]?.count ?? 0
        tables[clientId] = nil
        byKey[clientId] = nil
        inProgress[clientId] = nil
        return count
    }

    private func remove(_ ref: String, from table: inout [String: Stored], clientId: String) {
        guard let stored = table.removeValue(forKey: ref) else { return }
        if var candidates = byKey[clientId]?[stored.key] {
            candidates.removeAll { $0 == ref }
            byKey[clientId]?[stored.key] = candidates.isEmpty ? nil : candidates
        }
    }

    /// The count behind a number: `e12` is 12.
    private func number(of ref: String) -> Int {
        Int(ref.dropFirst()) ?? 0
    }
}

/// What `ElementStore.resolve` hands back: a number, the key it was filed under, and the live
/// handle of the control it names.
public struct ResolvedElement<Handle: AnyObject> {
    public let ref: String
    public let key: ElementStore<Handle>.Key
    public let handle: Handle

    public init(ref: String, key: ElementStore<Handle>.Key, handle: Handle) {
        self.ref = ref
        self.key = key
        self.handle = handle
    }
}

extension ResolvedElement: Equatable where Handle: Equatable {}
