import XCTest
@testable import YukiComputerUseCore

final class ElementStoreTests: XCTestCase {
    private let key = ElementStore<DummyElement>.Key(pid: 42, windowId: 7, role: "AXButton", subrole: nil, identifier: nil)

    private func read(_ store: ElementStore<DummyElement>, client: String, _ elements: [DummyElement]) -> [String] {
        store.beginSnapshot(clientId: client)
        let refs = elements.map { store.assign(clientId: client, key: key, handle: $0) }
        store.endSnapshot(clientId: client)
        return refs
    }

    func testNumbersSurviveFromOneReadToTheNextForTheSameControl() {
        let store = ElementStore.dummy()
        let a = DummyElement("a"), b = DummyElement("b"), c = DummyElement("c"), fresh = DummyElement("new"), d = DummyElement("d")
        XCTAssertEqual(read(store, client: "c1", [a, b, c]), ["e1", "e2", "e3"])
        // b went away, c was replaced by another control, d is new: a keeps e1, the others are new.
        XCTAssertEqual(read(store, client: "c1", [a, fresh, d]), ["e1", "e4", "e5"])
        XCTAssertEqual(store.resolve(clientId: "c1", ref: "e1")?.handle, a)
        XCTAssertEqual(store.resolve(clientId: "c1", ref: "e4")?.handle, fresh)
        XCTAssertEqual(store.count(clientId: "c1"), 5, "a number is not dropped just because its control missed a read")
    }

    func testAControlThatMissedAReadComesBackWithItsNumber() {
        let store = ElementStore.dummy()
        let a = DummyElement("a"), b = DummyElement("b")
        XCTAssertEqual(read(store, client: "c1", [a, b]), ["e1", "e2"])
        // A shallower read the next time, then the full one again.
        XCTAssertEqual(read(store, client: "c1", [a]), ["e1"])
        XCTAssertEqual(read(store, client: "c1", [a, b]), ["e1", "e2"])
    }

    func testTheStoredHandleMovesToTheNewestRead() {
        // Two handles that name the same control, as the platform hands them out: equal, not identical.
        let store = ElementStore<DummyElement> { $0.label == $1.label }
        XCTAssertEqual(read(store, client: "c", [DummyElement("x")]), ["e1"])
        XCTAssertEqual(read(store, client: "c", [DummyElement("x")]), ["e1"])
        XCTAssertEqual(store.resolve(clientId: "c", ref: "e1")?.handle.label, "x")
        // The same key with a control that is not the same one gets a new number, never the old.
        XCTAssertEqual(read(store, client: "c", [DummyElement("y")]), ["e2"])
        XCTAssertEqual(store.resolve(clientId: "c", ref: "e1")?.handle.label, "x")
    }

    func testTablesArePerCallerAndTheCounterIsPerProcess() {
        let store = ElementStore.dummy()
        let a = DummyElement("a"), b = DummyElement("b")
        XCTAssertEqual(read(store, client: "alice", [a, b]), ["e1", "e2"])
        // Bob reads the same controls: his own table, and numbers never handed to anyone before.
        XCTAssertEqual(read(store, client: "bob", [a, b]), ["e3", "e4"])
        XCTAssertEqual(store.resolve(clientId: "alice", ref: "e3"), nil, "e3 is not in alice's table")
        XCTAssertEqual(store.resolve(clientId: "bob", ref: "e1"), nil)
        // Alice's next read does not disturb bob's.
        XCTAssertEqual(read(store, client: "alice", [b, a]), ["e2", "e1"])
        XCTAssertEqual(read(store, client: "bob", [a, b]), ["e3", "e4"])
        XCTAssertEqual(read(store, client: "alice", [DummyElement("c")]), ["e5"])
    }

    func testAnInvalidatedNumberIsNeverHandedOutAgain() {
        let store = ElementStore.dummy()
        let a = DummyElement("a")
        XCTAssertEqual(read(store, client: "c", [a]), ["e1"])
        store.invalidate(clientId: "c", ref: "e1")
        XCTAssertNil(store.resolve(clientId: "c", ref: "e1"))
        XCTAssertEqual(store.count(clientId: "c"), 0)
        // Not re-bound, even to a control with the same key.
        XCTAssertEqual(read(store, client: "c", [a]), ["e2"])
        XCTAssertNil(store.resolve(clientId: "c", ref: "e1"))
    }

    func testOnlyControlsThatMissedAReadAreDroppedToStayWithinBounds() {
        let store = ElementStore.dummy(maxEntriesPerClient: 4)
        let many = (0..<6).map { DummyElement("row\($0)") }
        // A big window read in full: nothing is dropped, the model is looking at all of them.
        XCTAssertEqual(read(store, client: "c", many).count, 6)
        XCTAssertEqual(store.count(clientId: "c"), 6)
        // The next read is small: the rows it did not see go, oldest first, until it fits.
        XCTAssertEqual(read(store, client: "c", [many[5]]), ["e6"])
        XCTAssertEqual(store.count(clientId: "c"), 4)
        XCTAssertNil(store.resolve(clientId: "c", ref: "e1"))
        XCTAssertNil(store.resolve(clientId: "c", ref: "e2"))
        XCTAssertNotNil(store.resolve(clientId: "c", ref: "e3"))
        XCTAssertNotNil(store.resolve(clientId: "c", ref: "e6"))
    }

    func testRemoveClientForgetsItsNumbers() {
        let store = ElementStore.dummy()
        XCTAssertEqual(read(store, client: "c", [DummyElement("a")]), ["e1"])
        XCTAssertEqual(store.removeClient(clientId: "c"), 1)
        XCTAssertNil(store.resolve(clientId: "c", ref: "e1"))
        XCTAssertEqual(store.count(clientId: "c"), 0)
        XCTAssertEqual(store.removeClient(clientId: "c"), 0)
        // The counter did not go backwards: a new read is not handed e1 again.
        XCTAssertEqual(read(store, client: "c", [DummyElement("a")]), ["e2"])
    }

    func testConcurrentCallersDoNotShareNumbers() {
        final class Collected {
            private let lock = NSLock()
            private var refs: [String] = []
            func add(_ values: [String]) {
                lock.lock()
                refs.append(contentsOf: values)
                lock.unlock()
            }
            var all: [String] {
                lock.lock()
                defer { lock.unlock() }
                return refs
            }
        }
        let store = ElementStore.dummy()
        let collected = Collected()
        let group = DispatchGroup()
        for client in 0..<8 {
            group.enter()
            DispatchQueue.global().async {
                let elements = (0..<200).map { DummyElement("c\(client)-\($0)") }
                // Ten reads of the same window by each caller: the numbers must not move.
                var last = ""
                for _ in 0..<10 {
                    let refs = self.read(store, client: "client\(client)", elements)
                    last = refs[refs.count - 1]
                }
                collected.add([last])
                group.leave()
            }
        }
        XCTAssertEqual(group.wait(timeout: .now() + 60), .success)
        let all = collected.all
        XCTAssertEqual(all.count, 8)
        XCTAssertEqual(Set(all).count, 8, "every caller's control got its own number")
        for client in 0..<8 {
            XCTAssertEqual(store.count(clientId: "client\(client)"), 200)
        }
    }
}
