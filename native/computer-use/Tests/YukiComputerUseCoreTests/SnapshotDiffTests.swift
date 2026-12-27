import XCTest
@testable import YukiComputerUseCore

final class SnapshotDiffTests: XCTestCase {
    private let key = SnapshotDiff.Key(clientId: "c1", pid: 10, windowId: 100)
    private let otherClient = SnapshotDiff.Key(clientId: "c2", pid: 10, windowId: 100)
    private let otherWindow = SnapshotDiff.Key(clientId: "c1", pid: 10, windowId: 101)

    private func button(_ ref: String, _ title: String, value: String? = nil) -> SnapshotElement {
        SnapshotElement(ref: ref, role: "AXButton", title: title, value: value, actions: ["AXPress"])
    }

    func testTheFirstReadIsWhole() {
        let diff = SnapshotDiff()
        let elements = [button("e1", "Save"), button("e2", "Open"), button("e10", "Close")]
        let result = diff.apply(key: key, elements: elements, full: false)
        XCTAssertEqual(result.lines, elements.map(SnapshotText.line))
        XCTAssertFalse(result.isDiff)
        XCTAssertEqual(result.changed, 0)
        XCTAssertEqual(result.removed, [])
        XCTAssertEqual(result.unchanged, 3)
    }

    func testAnUnchangedWindowProducesNoLines() {
        let diff = SnapshotDiff()
        let elements = [button("e1", "Save"), button("e2", "Open")]
        _ = diff.apply(key: key, elements: elements, full: false)
        let result = diff.apply(key: key, elements: elements, full: false)
        XCTAssertTrue(result.isDiff)
        XCTAssertEqual(result.lines, [])
        XCTAssertEqual(result.changed, 0)
        XCTAssertEqual(result.removed, [])
        XCTAssertEqual(result.unchanged, 2)
    }

    func testChangedNewAndRemovedLines() {
        let diff = SnapshotDiff()
        let before = [button("e1", "Save"), button("e2", "Open"), button("e3", "Old"), button("e10", "Gone")]
        _ = diff.apply(key: key, elements: before, full: false)
        // e1 changed its title, e2 is the same, e3 and e10 went away, e7 is new.
        let after = [button("e1", "Saving…"), button("e2", "Open"), button("e7", "New")]
        let result = diff.apply(key: key, elements: after, full: false)
        XCTAssertTrue(result.isDiff)
        XCTAssertEqual(result.lines, [
            "~ [e1] AXButton \"Saving…\" actions=AXPress enabled=true focused=false",
            "~ [e7] AXButton \"New\" actions=AXPress enabled=true focused=false",
            "- e3", "- e10",
        ])
        XCTAssertEqual(result.changed, 2)
        XCTAssertEqual(result.removed, ["e3", "e10"])
        XCTAssertEqual(result.unchanged, 1)
        // A control that reports a frame where it had none is a change, like any other.
        let moved = [SnapshotElement(ref: "e2", role: "AXButton", title: "Open", frame: Rect(x: 1.2, y: 1.2, width: 9, height: 9), actions: ["AXPress"])]
        let still = diff.apply(key: key, elements: moved, full: false)
        XCTAssertEqual(still.unchanged, 0)
        XCTAssertEqual(still.changed, 1)
    }

    func testRemovedNumbersSortNumerically() {
        let diff = SnapshotDiff()
        _ = diff.apply(key: key, elements: [button("e1", "a"), button("e2", "b"), button("e10", "c"), button("e20", "d")], full: false)
        let result = diff.apply(key: key, elements: [], full: false)
        XCTAssertEqual(result.lines, ["- e1", "- e2", "- e10", "- e20"])
        XCTAssertEqual(result.removed, ["e1", "e2", "e10", "e20"])
        XCTAssertEqual(result.unchanged, 0)
    }

    func testAFullReadReturnsEverythingAndResetsTheBaseline() {
        let diff = SnapshotDiff()
        _ = diff.apply(key: key, elements: [button("e1", "Save")], full: false)
        let full = diff.apply(key: key, elements: [button("e1", "Save")], full: true)
        XCTAssertFalse(full.isDiff)
        XCTAssertEqual(full.lines.count, 1)
        XCTAssertEqual(full.unchanged, 1)
        XCTAssertEqual(full.changed, 0)
        let after = diff.apply(key: key, elements: [button("e1", "Save")], full: false)
        XCTAssertEqual(after.unchanged, 1)
        XCTAssertEqual(after.lines, [])
    }

    func testBaselinesAreKeApartPerCallerAndWindow() {
        let diff = SnapshotDiff()
        let elements = [button("e1", "Save")]
        _ = diff.apply(key: key, elements: elements, full: false)
        // Another caller reading the same window starts from scratch, and does not reset c1's.
        let other = diff.apply(key: otherClient, elements: elements, full: false)
        XCTAssertFalse(other.isDiff)
        XCTAssertEqual(diff.apply(key: key, elements: elements, full: false).lines, [])
        // Another window of the same app is its own baseline.
        XCTAssertFalse(diff.apply(key: otherWindow, elements: elements, full: false).isDiff)
        XCTAssertEqual(diff.baselineCount, 3)
    }

    func testForgetting() {
        let diff = SnapshotDiff()
        _ = diff.apply(key: key, elements: [button("e1", "Save")], full: false)
        _ = diff.apply(key: otherWindow, elements: [button("e1", "Save")], full: false)
        _ = diff.apply(key: otherClient, elements: [button("e1", "Save")], full: false)
        XCTAssertEqual(diff.baselineCount, 3)
        diff.forget(key)
        XCTAssertEqual(diff.baselineCount, 2)
        // The next read of that window starts over, which puts its baseline back.
        XCTAssertFalse(diff.apply(key: key, elements: [button("e1", "Save")], full: false).isDiff)
        XCTAssertEqual(diff.removeClient("c1"), 2, "both windows of c1")
        XCTAssertEqual(diff.baselineCount, 1)
        XCTAssertEqual(diff.removeClient("nobody"), 0)
    }

    // The bug this pins: a read the budget cut short was diffed like a whole one, so every control
    // past the cut came back as gone and replaced the baseline. The model was told the window had
    // emptied, and a slow app that never finishes a read never got a diff again.
    func testAReadThatDidNotSeeTheWholeWindowIsNotABaseline() {
        let diff = SnapshotDiff()
        let whole = [button("e1", "Save"), button("e2", "Open"), button("e3", "Old")]
        _ = diff.apply(key: key, elements: whole, full: false)
        // The budget ran out after the first control. e2 and e3 were not read, which is not their going away.
        let cut = diff.apply(key: key, elements: [button("e1", "Save")], full: false, complete: false)
        XCTAssertFalse(cut.isDiff, "what was read goes out whole")
        XCTAssertEqual(cut.lines, [SnapshotText.line(button("e1", "Save"))])
        XCTAssertEqual(cut.removed, [])
        XCTAssertEqual(cut.changed, 0)
        XCTAssertEqual(cut.unchanged, 1)
        // The next whole read is compared with the last whole one, not with the cut: e2 was never gone.
        let after = diff.apply(key: key, elements: [button("e1", "Save"), button("e2", "Open"), button("e7", "New")], full: false)
        XCTAssertTrue(after.isDiff)
        XCTAssertEqual(after.lines, ["~ [e7] AXButton \"New\" actions=AXPress enabled=true focused=false", "- e3"])
        XCTAssertEqual(after.unchanged, 2)
        // A read that came back with nothing is not a baseline either.
        let empty = diff.apply(key: key, elements: [], full: false, complete: false)
        XCTAssertFalse(empty.isDiff)
        XCTAssertEqual(empty.lines, [], "not a line saying every control went")
        XCTAssertEqual(diff.apply(key: key, elements: [button("e1", "Save"), button("e2", "Open"), button("e7", "New")], full: false).unchanged, 3)
    }
}
