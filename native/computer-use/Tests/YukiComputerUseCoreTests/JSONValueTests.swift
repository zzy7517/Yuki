import XCTest
@testable import YukiComputerUseCore

final class JSONValueTests: XCTestCase {
    func testKeepsNumbersAndFlagsApart() throws {
        XCTAssertEqual(try JSONValue.parse(Data("{\"pid\":1,\"on\":true,\"off\":false,\"n\":null}".utf8)), .object([
            "pid": .int(1), "on": .bool(true), "off": .bool(false), "n": .null,
        ]))
        XCTAssertEqual(try JSONValue.parse(Data("1".utf8)), .int(1))
        XCTAssertEqual(try JSONValue.parse(Data("true".utf8)), .bool(true))
        XCTAssertEqual(try JSONValue.parse(Data("\"1\"".utf8)), .string("1"))
        // A count of zero and one are the cases a lenient decoder would turn into flags.
        XCTAssertEqual(try JSONValue.parse(Data("0".utf8)), .int(0))
        XCTAssertEqual(try JSONValue.parse(Data("1.5".utf8)), .double(1.5))
        XCTAssertEqual(try JSONValue.parse(Data("-12".utf8)), .int(-12))
        XCTAssertEqual(try JSONValue.parse(Data("9007199254740993".utf8)), .int(9_007_199_254_740_993))
        // An exponent is a number either way; which case it lands in is the decoder's business.
        let exponent = try JSONValue.parse(Data("1e3".utf8))
        XCTAssertEqual(exponent.wholeNumber ?? Int(exponent.doubleValue ?? 0), 1000)
    }

    func testReadsNestedValuesAndUnicode() throws {
        let text = #"{"a":[1,"é \#u{1F600} x/y",{"b":null}],"c":"line\nbreak \"q\" \\ end","d":"\uD83D\uDE00"}"#
        let parsed = try JSONValue.parse(Data(text.utf8))
        XCTAssertEqual(parsed["a"]?.arrayValue?.count, 3)
        XCTAssertEqual(parsed["a"]?.arrayValue?[1], .string("é 😀 x/y"))
        XCTAssertEqual(parsed["a"]?.arrayValue?[2], .object(["b": .null]))
        XCTAssertEqual(parsed["c"], .string("line\nbreak \"q\" \\ end"))
        XCTAssertEqual(parsed["d"], .string("😀"), "a surrogate pair in a JSON escape")
    }

    func testRefusesWhatIsNotOneJsonDocument() {
        XCTAssertThrowsError(try JSONValue.parse(Data("{".utf8)))
        XCTAssertThrowsError(try JSONValue.parse(Data("{} {}".utf8)))
        XCTAssertThrowsError(try JSONValue.parse(Data("{\"a\":1}x".utf8)))
        XCTAssertThrowsError(try JSONValue.parse(Data("".utf8)))
        XCTAssertThrowsError(try JSONValue.parse(Data("nul".utf8)))
        XCTAssertThrowsError(try JSONValue.parse(Data("{a:1}".utf8)))
    }

    func testEncodesBackToTheSameValue() throws {
        let value = JSONValue.object([
            "n": .null, "b": .bool(false), "i": .int(7), "d": .double(0.5),
            "s": .string("q\"\\\n/"), "a": .array([.int(1), .string("x")]),
            "o": .object(["k": .bool(true)]),
        ])
        let encoded = try value.encoded()
        XCTAssertEqual(try JSONValue.parse(encoded), value)
        let text = String(decoding: encoded, as: UTF8.self)
        XCTAssertFalse(text.contains("\\/"), "a slash is not an escape target: \(text)")
    }

    func testWrapsAnEncodableResultWithoutLosingNulls() throws {
        let identity = Identity(pid: 42, bundleId: nil, name: "Notes", path: nil, signer: nil,
                                windowId: nil, windowTitle: nil, bounds: nil)
        let wrapped = try JSONValue(encoding: identity)
        XCTAssertEqual(wrapped["pid"], .int(42))
        XCTAssertEqual(wrapped["windowId"], .null)
        XCTAssertEqual(wrapped["name"], .string("Notes"))
    }

    func testReadsTypedMembers() {
        XCTAssertTrue(JSONValue.string("x").text == "x")
        XCTAssertTrue(JSONValue.int(3).wholeNumber == 3)
        XCTAssertTrue(JSONValue.bool(true).flag == true)
        XCTAssertNil(JSONValue.bool(true).wholeNumber, "a flag is not a number")
        XCTAssertNil(JSONValue.int(1).flag, "a number is not a flag")
        XCTAssertNil(JSONValue.double(1).wholeNumber, "a double is not a count")
        XCTAssertNil(JSONValue.null.text)
    }
}

extension JSONValue {
    var arrayValue: [JSONValue]? {
        if case .array(let items) = self { return items }
        return nil
    }
}
