import Foundation

/// State the helper keeps about its callers, of which there can be several at once: one helper
/// serves the whole Mac, and every session or task that uses it sends its own `clientId`. Whatever
/// would let one caller's numbers or pictures leak into another's actions is kept apart here.

/// Which app and which window a piece of per-caller state is about.
public struct WindowKey: Hashable {
    public let pid: Int
    public let windowId: Int?

    public init(pid: Int, windowId: Int?) {
        self.pid = pid
        self.windowId = windowId
    }
}

/// The callers the helper has heard from, each with the coordinate mapping of the last screenshot
/// it was given per window. A caller nobody has heard from for a long time is forgotten, so a
/// helper kept alive by other sessions does not accumulate theirs.
public final class ClientRegistry {
    public static let defaultMaxIdle: TimeInterval = 60 * 60

    public struct Client: Equatable {
        public let id: String
        public var lastTouched: Date
        public var mappings: [WindowKey: CoordinateMapping] = [:]
    }

    public let maxIdle: TimeInterval
    private let lock = NSLock()
    private var clients: [String: Client] = [:]

    public init(maxIdle: TimeInterval = ClientRegistry.defaultMaxIdle) {
        self.maxIdle = maxIdle
    }

    /// Records that `clientId` is active, creating its record on first use.
    public func touch(_ clientId: String, at now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }
        if clients[clientId] != nil {
            clients[clientId]?.lastTouched = now
        } else {
            clients[clientId] = Client(id: clientId, lastTouched: now)
        }
    }

    public func lastTouched(_ clientId: String) -> Date? {
        lock.lock()
        defer { lock.unlock() }
        return clients[clientId]?.lastTouched
    }

    /// The mapping of the last screenshot this caller read of the window.
    public func mapping(_ clientId: String, window: WindowKey) -> CoordinateMapping? {
        lock.lock()
        defer { lock.unlock() }
        return clients[clientId]?.mappings[window]
    }

    public func setMapping(_ mapping: CoordinateMapping, clientId: String, window: WindowKey) {
        lock.lock()
        defer { lock.unlock() }
        guard clients[clientId] != nil else { return }
        clients[clientId]?.mappings[window] = mapping
    }

    /// Forgets everything about a caller; true when there was something.
    @discardableResult
    public func remove(_ clientId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return clients.removeValue(forKey: clientId) != nil
    }

    /// Forgets every caller idle since before `now - maxIdle` and returns their ids, so the
    /// caller can drop their control numbers and diff baselines too.
    public func prune(now: Date = Date()) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        let cutoff = now.addingTimeInterval(-maxIdle)
        let stale = clients.filter { $0.value.lastTouched < cutoff }.map(\.key)
        for id in stale { clients[id] = nil }
        return stale
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return clients.count
    }
}

/// Which caller may act on which app.
///
/// Two sessions driving one app would step on each other: one would act on numbers that the
/// other's read had changed underneath. So an app is leased to one caller at a time, and another
/// caller is refused with `app_busy`. The lease ends after `idleTimeout` without an action, so a
/// session that closed does not lock an app forever.
public final class AppLeases {
    public static let defaultIdleTimeout: TimeInterval = 120

    public enum Outcome: Equatable {
        /// Taken, or renewed by the caller that already held it.
        case acquired
        /// Another caller holds a live lease on the app.
        case busy(holder: String)
    }

    public struct Lease: Equatable {
        public let pid: Int
        public let clientId: String
        public var lastTouched: Date
    }

    public let idleTimeout: TimeInterval
    private let lock = NSLock()
    private var leases: [Int: Lease] = [:]

    public init(idleTimeout: TimeInterval = AppLeases.defaultIdleTimeout) {
        self.idleTimeout = idleTimeout
    }

    /// Gives the app to `clientId` for another `idleTimeout`, or refuses while somebody else's
    /// lease is live.
    public func acquire(pid: Int, clientId: String, now: Date = Date()) -> Outcome {
        lock.lock()
        defer { lock.unlock() }
        if let held = leases[pid], isLive(held, now: now) {
            guard held.clientId == clientId else { return .busy(holder: held.clientId) }
        }
        leases[pid] = Lease(pid: pid, clientId: clientId, lastTouched: now)
        return .acquired
    }

    /// Whether `clientId` may use the app without taking a lease, for the requests that only look.
    /// A live lease of another caller is `busy`; an expired one counts for nothing.
    public func inspect(pid: Int, clientId: String, now: Date = Date()) -> Outcome? {
        lock.lock()
        defer { lock.unlock() }
        if let held = leases[pid], isLive(held, now: now), held.clientId != clientId {
            return .busy(holder: held.clientId)
        }
        return nil
    }

    /// Gives the lease up. Only its holder can; anybody may call.
    public func release(pid: Int, clientId: String) {
        lock.lock()
        defer { lock.unlock() }
        if leases[pid]?.clientId == clientId { leases[pid] = nil }
    }

    /// The caller holding a live lease on the app, if any.
    public func holder(of pid: Int, now: Date = Date()) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let held = leases[pid], isLive(held, now: now) else { return nil }
        return held.clientId
    }

    /// How many apps are leased right now; what `status` reports as `busyApps`.
    public func busyCount(now: Date = Date()) -> Int {
        lock.lock()
        defer { lock.unlock() }
        leases = leases.filter { isLive($0.value, now: now) }
        return leases.count
    }

    private func isLive(_ lease: Lease, now: Date) -> Bool {
        now.timeIntervalSince(lease.lastTouched) < idleTimeout
    }
}

/// The global pause. Anyone may pause, through the host; the helper refuses every action while
/// it is on, whatever caller asks.
public final class PauseFlag {
    private let lock = NSLock()
    private var paused = false
    private var reason: String?

    public var isPaused: Bool {
        lock.lock()
        defer { lock.unlock() }
        return paused
    }

    /// Why it was paused, when the first thing to pause it said.
    public var pauseReason: String? {
        lock.lock()
        defer { lock.unlock() }
        return paused ? reason : nil
    }

    public func pause(reason: String?) {
        lock.lock()
        defer { lock.unlock() }
        if !paused { self.reason = reason }
        paused = true
    }

    public func resume() {
        lock.lock()
        paused = false
        reason = nil
        lock.unlock()
    }
}
