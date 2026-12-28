import XCTest
@testable import YukiComputerUseCore

final class ClientStateTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_700_000_000)

    // MARK: - Clients

    func testEachCallerHasItsOwnMappings() {
        let registry = ClientRegistry()
        registry.touch("alice", at: t0)
        registry.touch("bob", at: t0)
        let window = WindowKey(pid: 1, windowId: 10)
        let other = WindowKey(pid: 1, windowId: nil)
        XCTAssertNil(registry.mapping("alice", window: window))

        let aliceMapping = CoordinateMapping(window: Rect(x: 0, y: 0, width: 100, height: 50), imageWidth: 200, imageHeight: 100)
        registry.setMapping(aliceMapping, clientId: "alice", window: window)
        XCTAssertEqual(registry.mapping("alice", window: window), aliceMapping)
        XCTAssertNil(registry.mapping("bob", window: window), "bob has not been given this picture")
        XCTAssertNil(registry.mapping("alice", window: other), "another window of the same app")
        XCTAssertEqual(registry.lastTouched("bob"), t0)

        // A mapping for a caller never heard of is not kept.
        registry.setMapping(aliceMapping, clientId: "nobody", window: window)
        XCTAssertNil(registry.mapping("nobody", window: window))
        XCTAssertEqual(registry.count, 2)
        XCTAssertTrue(registry.remove("bob"))
        XCTAssertFalse(registry.remove("bob"))
        XCTAssertNil(registry.lastTouched("bob"))
    }

    func testACallerIdleForTooLongIsForgotten() {
        let registry = ClientRegistry(maxIdle: 3600)
        registry.touch("fresh", at: t0)
        registry.touch("stale", at: t0)
        registry.setMapping(.points(window: Rect(x: 0, y: 0, width: 1, height: 1)), clientId: "stale", window: WindowKey(pid: 1, windowId: nil))
        XCTAssertEqual(registry.prune(now: t0.addingTimeInterval(3599)), [])
        // Fresh came back just before the hour; stale did not.
        registry.touch("fresh", at: t0.addingTimeInterval(3500))
        XCTAssertEqual(registry.prune(now: t0.addingTimeInterval(3600.5)), ["stale"])
        XCTAssertEqual(registry.count, 1)
        XCTAssertNil(registry.lastTouched("stale"))
        XCTAssertEqual(registry.prune(now: t0.addingTimeInterval(7200)), ["fresh"], "fresh is stale an hour after its last call")
        XCTAssertEqual(registry.count, 0)
    }

    // MARK: - Leases

    func testAnAppIsLeasedToOneCallerAtATime() {
        let leases = AppLeases()
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "alice", now: t0), .acquired)
        // The holder may come back freely.
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "alice", now: t0.addingTimeInterval(10)), .acquired)
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0.addingTimeInterval(11)), .busy(holder: "alice"))
        XCTAssertEqual(leases.holder(of: 10, now: t0.addingTimeInterval(11)), "alice")
        // Another app is not tied up by alice's lease.
        XCTAssertEqual(leases.acquire(pid: 11, clientId: "bob", now: t0), .acquired)
        XCTAssertEqual(leases.busyCount(now: t0), 2)
        // Reading is allowed for the holder and refused for anyone else.
        XCTAssertNil(leases.inspect(pid: 10, clientId: "alice", now: t0))
        XCTAssertEqual(leases.inspect(pid: 10, clientId: "bob", now: t0), .busy(holder: "alice"))
        XCTAssertNil(leases.inspect(pid: 12, clientId: "bob", now: t0))
    }

    func testALeaseExpiresAfterTwoIdleMinutesAndAnotherCallerTakesTheApp() {
        let leases = AppLeases()
        XCTAssertEqual(AppLeases.defaultIdleTimeout, 120)
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "alice", now: t0), .acquired)
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0.addingTimeInterval(119.9)), .busy(holder: "alice"))
        // Idle for the full two minutes: the lease is over and bob takes the app.
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0.addingTimeInterval(120.1)), .acquired)
        XCTAssertEqual(leases.holder(of: 10, now: t0.addingTimeInterval(120.1)), "bob")
        // Alice is now the one refused, until bob idles in turn.
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "alice", now: t0.addingTimeInterval(121)), .busy(holder: "bob"))
        XCTAssertEqual(leases.inspect(pid: 10, clientId: "alice", now: t0.addingTimeInterval(121)), .busy(holder: "bob"))
        XCTAssertEqual(leases.busyCount(now: t0.addingTimeInterval(400)), 0, "an expired lease is not busy")
        XCTAssertNil(leases.holder(of: 10, now: t0.addingTimeInterval(400)))
    }

    func testAnActionKeepsTheLeaseAlive() {
        let leases = AppLeases()
        _ = leases.acquire(pid: 10, clientId: "alice", now: t0)
        _ = leases.acquire(pid: 10, clientId: "alice", now: t0.addingTimeInterval(100))
        // 100 seconds of use, then 119 idle: still alice's, because the clock restarted at the action.
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0.addingTimeInterval(219)), .busy(holder: "alice"))
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0.addingTimeInterval(221)), .acquired)
    }

    func testReleasingIsOnlyForTheHolder() {
        let leases = AppLeases()
        _ = leases.acquire(pid: 10, clientId: "alice", now: t0)
        leases.release(pid: 10, clientId: "bob")
        XCTAssertEqual(leases.holder(of: 10, now: t0), "alice", "bob cannot give up what he does not hold")
        leases.release(pid: 10, clientId: "alice")
        XCTAssertNil(leases.holder(of: 10, now: t0))
        XCTAssertEqual(leases.acquire(pid: 10, clientId: "bob", now: t0), .acquired)
        leases.release(pid: 99, clientId: "alice")
    }

    // MARK: - Pause

    func testThePauseIsGlobalAndKeepsTheFirstReason() {
        let pause = PauseFlag()
        XCTAssertFalse(pause.isPaused)
        XCTAssertNil(pause.pauseReason)
        pause.pause(reason: "user")
        XCTAssertTrue(pause.isPaused)
        XCTAssertEqual(pause.pauseReason, "user")
        pause.pause(reason: "session")
        XCTAssertEqual(pause.pauseReason, "user", "what paused it first says why")
        pause.resume()
        XCTAssertFalse(pause.isPaused)
        XCTAssertNil(pause.pauseReason)
        pause.pause(reason: nil)
        XCTAssertTrue(pause.isPaused)
        XCTAssertNil(pause.pauseReason)
    }
}
