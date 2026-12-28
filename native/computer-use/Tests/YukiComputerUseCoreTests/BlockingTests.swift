import XCTest
@testable import YukiComputerUseCore

/// The bridge between the synchronous request handlers and the system's async calls, and the
/// count of the calls still with the system that the wedge watchdog reads.
final class BlockingTests: XCTestCase {
    /// Stands in for a system call that answers only when told to, or never.
    private final class Gate: @unchecked Sendable {
        private let semaphore = DispatchSemaphore(value: 0)
        func wait() { semaphore.wait() }
        func open() { semaphore.signal() }
    }

    func testACallThatEndsIsNoLongerInFlightWhenTheWaitReturns() throws {
        let watch = CaptureWatch()
        let token = watch.begin("window capture")
        let value = try Blocking.run(timeout: 10, onSettled: { watch.end(token) }) { 41 + 1 }
        XCTAssertEqual(value, 42)
        XCTAssertNil(watch.oldest(), "the wait returns only after the call settled and the watch was told")

        // A call that throws is settled the same way, and its failure is what the wait answers.
        struct Boom: Error {}
        let second = watch.begin("window capture")
        XCTAssertThrowsError(try Blocking.run(timeout: 10, onSettled: { watch.end(second) }) { () -> Int in throw Boom() }) { error in
            XCTAssertTrue(error is Boom, "\(error)")
        }
        XCTAssertNil(watch.oldest())
    }

    // The bug this pins: the watch used to be ended when the request gave up waiting, so a capture
    // the daemon never answered left the count after 15 seconds and the wedge watchdog, which looks
    // for a call past 45, could never see one. The helper then stayed up without a picture for good.
    func testACallTheSystemNeverAnswersStaysInFlightAfterTheWaitGivesUp() throws {
        let watch = CaptureWatch()
        let gate = Gate()
        let token = watch.begin("window capture")
        XCTAssertThrowsError(try Blocking.run(timeout: 0.2, onSettled: { watch.end(token) }) { () -> Int in
            gate.wait()
            return 1
        }) { error in
            XCTAssertEqual(error as? Blocking.Failure, .timedOut(seconds: 0))
        }
        XCTAssertNotNil(watch.oldest(), "the request gave up; the call itself is still with the system")
        XCTAssertEqual(watch.count, 1)

        // When the call does end, late, it leaves the count.
        gate.open()
        let deadline = Date().addingTimeInterval(10)
        while watch.count > 0, Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(watch.count, 0)
        XCTAssertNil(watch.oldest())
    }

    func testTheWatchReportsTheCallThatHasRunLongest() {
        let watch = CaptureWatch()
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        let first = watch.begin("enumerate", at: t0)
        _ = watch.begin("window capture", at: t0.addingTimeInterval(10))
        let oldest = watch.oldest(at: t0.addingTimeInterval(12))
        XCTAssertEqual(oldest?.what, "enumerate")
        XCTAssertEqual(oldest?.age ?? 0, 12, accuracy: 1e-9)
        watch.end(first)
        XCTAssertEqual(watch.oldest(at: t0.addingTimeInterval(12))?.what, "window capture")
        XCTAssertEqual(watch.oldest(at: t0.addingTimeInterval(12))?.age ?? 0, 2, accuracy: 1e-9)
        // Ending twice, or ending a token that was never given, is nothing.
        watch.end(first)
        watch.end(99)
        XCTAssertEqual(watch.count, 1)
        XCTAssertNil(CaptureWatch().oldest(), "nothing in flight, nothing to report")
    }

    func testTheWedgeLimitIsLongerThanTheWait() {
        // The order the two limits only make sense in: a request gives up first and says so; the
        // process goes only when the call has been with the system for much longer.
        XCTAssertGreaterThan(CaptureTiming.wedgedAfter, CaptureTiming.requestGivesUpAfter)
    }

    // The bug this pins: twenty page turns on an app that answered just inside the three-second
    // limit took a minute, twice what the host waits for a request, and the scroll went on
    // turning after the host had given up on it.
    func testAScrollStopsTurningPagesOnceItsBudgetIsSpent() throws {
        var clock: TimeInterval = 100
        var sent = 0
        let turned = try ScrollTiming.turn(20, now: { clock }) { _ in
            sent += 1
            clock += 4
        }
        XCTAssertEqual(turned, 4, "four turns of four seconds fit in \(Int(ScrollTiming.turnBudget)) seconds")
        XCTAssertEqual(sent, turned, "no turn is sent once the budget is spent")
        let cutShort = ScrollTiming.cutShort(turned: turned, of: 20)
        XCTAssertEqual(cutShort.code, .internal)
        XCTAssertTrue(cutShort.message.contains("4 of 20"), cutShort.message)
    }

    func testAFastScrollTurnsEveryPageAskedFor() throws {
        var sent = 0
        XCTAssertEqual(try ScrollTiming.turn(20, now: { 0 }) { _ in sent += 1 }, 20)
        XCTAssertEqual(sent, 20)
        // One page is the common scroll: it goes whatever the clock says.
        XCTAssertEqual(try ScrollTiming.turn(1, now: { ScrollTiming.turnBudget + 100 }) { _ in sent += 1 }, 1)
    }

    func testATurnThatFailsEndsTheScrollWithThatFailure() {
        struct Boom: Error {}
        var sent = 0
        XCTAssertThrowsError(try ScrollTiming.turn(5, now: { 0 }) { turn in
            sent += 1
            if turn == 2 { throw Boom() }
        }) { error in XCTAssertTrue(error is Boom, "\(error)") }
        XCTAssertEqual(sent, 3)
    }

    func testAScrollBudgetLeavesRoomInsideWhatTheHostWaits() {
        // The host gives a request 30 seconds. The last turn may start just inside the budget and
        // then take its own three seconds, and the reads around the action need the rest.
        XCTAssertLessThan(ScrollTiming.turnBudget + 3, 30)
    }
}
