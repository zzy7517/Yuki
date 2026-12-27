import Foundation

/// A result handed across threads by one async call that this synchronous code waits for.
final class ResultBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Value, Error>?

    func set(_ result: Result<Value, Error>) {
        lock.lock()
        self.result = result
        lock.unlock()
    }

    /// The result, or the failure when nothing has arrived.
    func get(or failure: Error) throws -> Value {
        lock.lock()
        defer { lock.unlock() }
        guard let result else { throw failure }
        return try result.get()
    }
}

/// Runs one async call and waits for it, for a bounded time.
///
/// ScreenCaptureKit and the workspace's launch call are async only, while every request here is
/// handled synchronously on its connection's queue. The wait is bounded on purpose: a capture
/// that never comes back must not hold the connection for good.
///
/// Giving up on the wait does not end the call. A call the system does not answer is not
/// cancelled by `Task.cancel`; it keeps running until the system answers it, or never does.
/// `onSettled` runs when the call itself is over, however the wait went: it is what a watchdog
/// on that call counts from, and it always runs before this function returns or throws for a
/// call that did end.
public enum Blocking {
    public enum Failure: Error, Equatable {
        case timedOut(seconds: Int)
    }

    /// - Parameters:
    ///   - timeout: How long to wait for the call before answering `Failure.timedOut`.
    ///   - onSettled: Runs once the call has returned or thrown, whether the wait was still
    ///     standing or had already run out. Runs once per call.
    ///   - body: The call.
    public static func run<Value>(
        timeout: TimeInterval,
        onSettled: (@Sendable () -> Void)? = nil,
        _ body: @escaping @Sendable () async throws -> Value
    ) throws -> Value {
        let box = ResultBox<Value>()
        let semaphore = DispatchSemaphore(value: 0)
        let task = Task.detached {
            do {
                box.set(.success(try await body()))
            } catch {
                box.set(.failure(error))
            }
            // Before the signal, so that a caller the wait let through finds the call already settled.
            onSettled?()
            semaphore.signal()
        }
        guard semaphore.wait(timeout: .now() + timeout) == .success else {
            task.cancel()
            throw Failure.timedOut(seconds: Int(timeout))
        }
        return try box.get(or: Failure.timedOut(seconds: Int(timeout)))
    }
}

/// The two time limits on one screen capture, kept together because only one order between them
/// makes sense: a request gives up on its capture and says so long before the helper decides the
/// system is not answering it at all. The other way round, the process would go while a request
/// was still waiting for a capture that might have come back.
public enum CaptureTiming {
    /// How long one capture may take before the request gives up on it and answers without a picture.
    public static let requestGivesUpAfter: TimeInterval = 15
    /// How long a capture may be with the system before the helper decides its link to the
    /// screen capture daemon is gone and exits, so the host starts a fresh one.
    public static let wedgedAfter: TimeInterval = 45
}

/// The captures in flight, each counted until the system's own call is over.
///
/// One that has been running for long means the screen capture daemon stopped answering this
/// process, and further captures would only pile onto it. The daemon watches the oldest of them
/// and exits when it passes the wedge limit, so the host starts a fresh helper. A request that
/// gives up waiting does not shorten the count: the call is still with the system.
public final class CaptureWatch {
    private let lock = NSLock()
    private var inFlight: [UInt64: (what: String, since: Date)] = [:]
    private var next: UInt64 = 0

    public init() {}

    /// Notes a call as running and returns the token that ends it.
    public func begin(_ what: String, at now: Date = Date()) -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        next &+= 1
        inFlight[next] = (what, now)
        return next
    }

    /// Ends the call a token names. Ending twice, or a token that was never given, does nothing.
    public func end(_ token: UInt64) {
        lock.lock()
        inFlight[token] = nil
        lock.unlock()
    }

    /// The call that has been running longest, and for how long; nil when none is.
    public func oldest(at now: Date = Date()) -> (what: String, age: TimeInterval)? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = inFlight.values.min(by: { $0.since < $1.since }) else { return nil }
        return (entry.what, now.timeIntervalSince(entry.since))
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return inFlight.count
    }
}
