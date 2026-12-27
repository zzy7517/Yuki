import XCTest
@testable import YukiComputerUseCore

final class SnapshotTests: XCTestCase {
    private let button = SnapshotElement(
        ref: "e7", role: "AXButton", subrole: "AXRoundedButton", title: "标题", value: "值",
        enabled: true, focused: false, frame: Rect(x: 12, y: 34, width: 56, height: 78), actions: ["AXPress"]
    )

    func testRendersTheLineTheReadmeShows() {
        XCTAssertEqual(SnapshotText.line(button),
                       "[e7] AXButton=AXRoundedButton \"标题\" value=\"值\" frame=12,34,56,78 actions=AXPress enabled=true focused=false")
        XCTAssertEqual(SnapshotText.line(SnapshotElement(ref: "e1", role: "AXWindow", title: "Doc", enabled: false)),
                       "[e1] AXWindow \"Doc\" enabled=false focused=false")
        XCTAssertEqual(SnapshotText.line(SnapshotElement(ref: "e2", role: "AXCheckBox", title: "On", value: "1", focused: true,
                                                         selected: false, actions: ["AXPress", "AXShowMenu"])),
                       "[e2] AXCheckBox \"On\" value=\"1\" actions=AXPress,AXShowMenu enabled=true focused=true selected=false")
        XCTAssertEqual(SnapshotText.line(SnapshotElement(ref: "e3", role: "AXGroup", description: "Sidebar", childrenCount: 4)),
                       "[e3] AXGroup desc=\"Sidebar\" enabled=true focused=false")
    }

    func testQuotesAndCutsLongText() {
        let long = String(repeating: "ab", count: 150)
        XCTAssertEqual(SnapshotText.quote("say \"hi\"\nnext\\tab\t\r"), "say \\\"hi\\\"\\nnext\\\\tab\\t\\r")
        XCTAssertEqual(SnapshotText.quote(long).count, SnapshotText.maxTextLength + 1)
        XCTAssertTrue(SnapshotText.quote(long).hasSuffix("…"))
        XCTAssertEqual(SnapshotText.quote(""), "")
        XCTAssertEqual(SnapshotText.quote("exact"), "exact")
    }

    func testFramesAreWholeNumbers() {
        let element = SnapshotElement(ref: "e1", role: "AXButton", frame: Rect(x: 10.4, y: 10.5, width: 20.49, height: -0.5))
        XCTAssertTrue(SnapshotText.line(element).contains("frame=10,11,20,-1"), SnapshotText.line(element))
    }

    func testFingerprintIgnoresTheNumberAndJitterButNothingTheModelCanActOn() {
        let base = SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, focused: false,
                                   selected: true, frame: Rect(x: 10.2, y: 10.2, width: 20, height: 20), actions: ["AXPress"], childrenCount: 2)
        let same = SnapshotElement(ref: "e99", role: "AXButton", title: "Save", value: "a", enabled: true, focused: false,
                                   selected: true, frame: Rect(x: 10.4, y: 10.4, width: 20, height: 20), actions: ["AXPress"], childrenCount: 2)
        XCTAssertEqual(SnapshotText.fingerprint(base), SnapshotText.fingerprint(same))
        let variants: [SnapshotElement] = [
            SnapshotElement(ref: "e1", role: "AXCheckBox", title: "Save", value: "a", enabled: true, selected: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Saving", value: "a", enabled: true, selected: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "b", enabled: true, selected: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: false, selected: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, focused: true, selected: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, selected: false, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, frame: base.frame, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, selected: true, frame: Rect(x: 11, y: 10, width: 20, height: 20), actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, selected: true, frame: base.frame, actions: ["AXPress", "AXShowMenu"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", enabled: true, selected: true, actions: ["AXPress"]),
            SnapshotElement(ref: "e1", role: "AXButton", title: "Save", value: "a", description: "hint", enabled: true, selected: true, frame: base.frame, actions: ["AXPress"]),
        ]
        for variant in variants {
            XCTAssertNotEqual(SnapshotText.fingerprint(base), SnapshotText.fingerprint(variant), SnapshotText.line(variant))
        }
    }

    func testRenderJoinsWithNewlines() {
        let text = SnapshotText.render([SnapshotElement(ref: "e1", role: "AXWindow", title: "A"), SnapshotElement(ref: "e2", role: "AXButton", title: "B")])
        XCTAssertEqual(text, "[e1] AXWindow \"A\" enabled=true focused=false\n[e2] AXButton \"B\" enabled=true focused=false")
        XCTAssertEqual(SnapshotText.render([]), "")
    }

    func testAWindowFingerprintMovesWithAnyControl() {
        let a = SnapshotElement(ref: "e1", role: "AXButton", title: "A")
        let b = SnapshotElement(ref: "e2", role: "AXButton", title: "B")
        XCTAssertEqual(SnapshotText.fingerprint([a, b]), SnapshotText.fingerprint([a, b]))
        XCTAssertNotEqual(SnapshotText.fingerprint([a, b]), SnapshotText.fingerprint([a]), "a control went away")
        XCTAssertNotEqual(SnapshotText.fingerprint([a, b]), SnapshotText.fingerprint([b, a]), "the order is part of the window")
        XCTAssertEqual(SnapshotText.fingerprint([]), SnapshotText.fingerprint([]))
    }

    // MARK: - Verification rules

    func testAWriteIsJudgedByReadingTheSameControl() {
        XCTAssertEqual(VerificationRules.write(before: "a", after: "ab"), .landed)
        XCTAssertEqual(VerificationRules.write(before: "a", after: "a"), .failed)
        XCTAssertEqual(VerificationRules.write(before: nil, after: "a"), .unverifiable, "not readable before: nothing to compare")
        XCTAssertEqual(VerificationRules.write(before: "a", after: nil), .unverifiable, "not readable after is not a failure")
        XCTAssertEqual(VerificationRules.write(before: nil, after: nil), .unverifiable)
    }

    private func settle(before: String?, budget: TimeInterval = 0.6, reads: [String?]) -> VerificationState {
        var clock: TimeInterval = 100
        var queue = reads
        return VerificationRules.settle(before: before, budget: budget, now: { clock }, pause: { remaining in
            clock += min(0.1, remaining)
        }, read: {
            queue.isEmpty ? nil : queue.removeFirst()
        })
    }

    func testAnActionIsVerifiedWhenTheWindowChangesWithinTheBudget() {
        XCTAssertEqual(settle(before: "f1", reads: ["f2"]), .verified)
        // The change comes on a later read.
        XCTAssertEqual(settle(before: "f1", reads: ["f1", "f1", "f9"]), .verified)
        // Nothing changes: the control probably did nothing.
        XCTAssertEqual(settle(before: "f1", reads: [String?](repeating: "f1", count: 50)), .suspectedNoop)
        // Reads that fail after the first good one are a no-op verdict, not a failure to verify.
        XCTAssertEqual(settle(before: "f1", reads: ["f1"] + [String?](repeating: nil, count: 50)), .suspectedNoop)
        // Never readable after the action.
        XCTAssertEqual(settle(before: "f1", reads: [String?](repeating: nil, count: 50)), .unverifiable)
        // Not readable before the action: nothing to compare, and no time is spent.
        XCTAssertEqual(settle(before: nil, reads: [String?](repeating: "f2", count: 50)), .unverifiable)
    }

    func testSettlingStopsAtTheEndOfTheBudget() {
        var clock: TimeInterval = 0
        var reads = 0
        var waits: [TimeInterval] = []
        let state = VerificationRules.settle(before: "f", budget: 0.6, now: { clock }, pause: { remaining in
            waits.append(remaining)
            clock += min(0.1, remaining)
        }, read: { reads += 1; return "f" })
        XCTAssertEqual(state, .suspectedNoop)
        XCTAssertEqual(waits.count, 6, "six polls of a tenth of a second, the last cut to what remains")
        XCTAssertEqual(waits.first ?? 0, 0.6, accuracy: 1e-9)
        XCTAssertLessThanOrEqual(waits.last ?? 1, 0.1 + 1e-9)
        XCTAssertEqual(reads, 7, "a read at each poll, and one last at the deadline")
        XCTAssertEqual(VerificationRules.settle(before: "f", budget: 0, now: { 0 }, pause: { _ in XCTFail("no budget, no waiting") }, read: { "f" }), .suspectedNoop)
    }
}
