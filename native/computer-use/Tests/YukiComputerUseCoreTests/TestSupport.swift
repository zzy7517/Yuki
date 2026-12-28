import Foundation
import XCTest
@testable import YukiComputerUseCore

/// Shared helpers for the core tests. Every test works in a temporary directory of its own and
/// removes it when done; nothing here reads or writes a user's real data directory.
extension XCTestCase {
    /// A new empty directory under the system temporary directory, removed after the test.
    func makeTemporaryDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yuki-computer-use-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: url)
        }
        return url
    }

    /// Asserts that `body` throws the error with `code`.
    func assertThrows(_ code: WireError.Code, file: StaticString = #filePath, line: UInt = #line,
                      _ body: () throws -> some Any) {
        do {
            _ = try body()
            XCTFail("expected \(code.rawValue), nothing was thrown", file: file, line: line)
        } catch let error as WireError {
            XCTAssertEqual(error.code, code, "message: \(error.message)", file: file, line: line)
        } catch {
            XCTFail("expected WireError \(code.rawValue), got \(error)", file: file, line: line)
        }
    }
}

/// A stand-in for the platform's element handle in store tests: two of them are the same control
/// only when they are the same object.
final class DummyElement: Equatable {
    let label: String

    init(_ label: String) {
        self.label = label
    }

    static func == (lhs: DummyElement, rhs: DummyElement) -> Bool { lhs === rhs }
}

extension ElementStore where Handle == DummyElement {
    static func dummy(maxEntriesPerClient: Int = 10_000) -> ElementStore<DummyElement> {
        ElementStore<DummyElement>(maxEntriesPerClient: maxEntriesPerClient) { $0 === $1 }
    }
}
