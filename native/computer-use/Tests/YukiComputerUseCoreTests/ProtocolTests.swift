import XCTest
@testable import YukiComputerUseCore

final class ProtocolTests: XCTestCase {
    private func line(_ text: String) throws -> IncomingMessage {
        try IncomingMessage.decode(Data(text.utf8))
    }

    // MARK: - Incoming

    func testReadsTheAuthLineAndRequests() throws {
        XCTAssertEqual(try line(#"{"type":"auth","token":"a1b2"}"#), .auth(token: "a1b2"))
        XCTAssertEqual(try line(#"{"id":"r1","method":"state","params":{"clientId":"c","depth":3}}"#),
                       .request(id: "r1", method: "state", params: .object(["clientId": .string("c"), "depth": .int(3)])))
        // params left out and params null mean the same thing.
        XCTAssertEqual(try line(#"{"id":"r1","method":"status"}"#), .request(id: "r1", method: "status", params: nil))
        XCTAssertEqual(try line(#"{"id":"r1","method":"status","params":null}"#), .request(id: "r1", method: "status", params: nil))
    }

    func testRefusesLinesThatAreNotMessages() {
        assertThrows(.invalidArgs) { try line("not json") }
        assertThrows(.invalidArgs) { try line("[1,2]") }
        assertThrows(.invalidArgs) { try line(#"{"type":"auth"}"#) }
        assertThrows(.invalidArgs) { try line(#"{"method":"status"}"#) }
        assertThrows(.invalidArgs) { try line(#"{"id":"","method":"status"}"#) }
        assertThrows(.invalidArgs) { try line(#"{"id":"r1"}"#) }
        assertThrows(.invalidArgs) { try line(#"{"id":"r1","method":"status","params":[1]}"#) }
    }

    func testPeeksAtTheIdOfAFailedLine() throws {
        XCTAssertEqual(IncomingMessage.peekId(Data(#"{"id":"r7","method":"nope"}"#.utf8)), "r7")
        XCTAssertNil(IncomingMessage.peekId(Data("{".utf8)))
    }

    // MARK: - Outgoing

    func testEncodesReadyAndUnauthorized() throws {
        XCTAssertEqual(try JSONValue.parse(OutgoingMessage.ready.encoded()), .object(["type": .string("ready"), "protocol": .int(1)]))
        // A message is one line: nothing in it is a newline.
        XCTAssertFalse(try OutgoingMessage.ready.encoded().contains(0x0A))
        let unauthorized = try JSONValue.parse(OutgoingMessage.unauthorized(message: "bad token").encoded())
        XCTAssertEqual(unauthorized["type"], .string("error"))
        XCTAssertEqual(unauthorized["error"]?["code"], .string("unauthorized"))
        XCTAssertEqual(unauthorized["error"]?["message"], .string("bad token"))
    }

    func testEncodesRepliesAndNotifications() throws {
        let ok = try JSONValue.parse(OutgoingMessage.response(id: "r1", result: .object(["a": .int(1)])).encoded())
        XCTAssertEqual(ok, .object(["id": .string("r1"), "ok": .bool(true), "result": .object(["a": .int(1)])]))

        let failed = try JSONValue.parse(OutgoingMessage.failure(id: "r2", error: WireError(code: .paused, message: "Paused by the user")).encoded())
        XCTAssertEqual(failed, .object([
            "id": .string("r2"), "ok": .bool(false),
            "error": .object(["code": .string("paused"), "message": .string("Paused by the user")]),
        ]))
        XCTAssertNil(failed["error"]?["hint"])

        let hinted = try JSONValue.parse(OutgoingMessage.failure(
            id: "r2", error: WireError(code: .refStale, message: "gone", hint: "Read the state again")
        ).encoded())
        XCTAssertEqual(hinted["error"]?["hint"], .string("Read the state again"))

        let notification = try JSONValue.parse(OutgoingMessage.notification(
            method: OutgoingMessage.permissionsChangedMethod,
            params: .object(["permissions": .object(["accessibility": .bool(true)])])
        ).encoded())
        XCTAssertEqual(notification, .object([
            "type": .string("notification"), "method": .string("permissionsChanged"),
            "params": .object(["permissions": .object(["accessibility": .bool(true)])]),
        ]))
    }

    func testSuccessWrapsAnyEncodableResult() throws {
        let message = try OutgoingMessage.success(id: "r1", result: PauseResult(true))
        XCTAssertEqual(try JSONValue.parse(message.encoded()), .object([
            "id": .string("r1"), "ok": .bool(true), "result": .object(["paused": .bool(true)]),
        ]))
    }

    // MARK: - Line framing

    func testFramesLinesAcrossChunks() throws {
        var framer = LineFramer()
        XCTAssertFalse(framer.hasPartialLine)
        XCTAssertEqual(try framer.append(Data("{\"a\":".utf8)), [])
        XCTAssertTrue(framer.hasPartialLine)
        XCTAssertEqual(try framer.append(Data("1}\n{\"b\":2}\r\n\n".utf8)),
                       [Data("{\"a\":1}".utf8), Data("{\"b\":2}".utf8)])
        XCTAssertFalse(framer.hasPartialLine)
    }

    func testRefusesALineOverTheLimitAndRecoversOnTheNextNewline() throws {
        var framer = LineFramer(maxLineBytes: 16)
        // Split across two reads: the failure comes as soon as the seventeenth byte arrives.
        XCTAssertThrowsError(try framer.append(Data("12345678901234567".utf8))) { error in
            XCTAssertEqual(error as? LineFramer.Failure, .lineTooLong(limit: 16))
        }
        XCTAssertTrue(framer.hasPartialLine, "still inside the oversized line")
        // The rest of that line arrives after the failure and must not be mistaken for a request.
        XCTAssertEqual(try framer.append(Data("0123\n{\"id\":\"r\"}\n".utf8)), [Data("{\"id\":\"r\"}".utf8)])
        XCTAssertFalse(framer.hasPartialLine)
        XCTAssertEqual(try framer.append(Data("tail".utf8)), [])
        // "tail" was the start of a line that this read finishes.
        XCTAssertEqual(try framer.append(Data("more\n{\"id\":\"s\"}\n".utf8)), [Data("tailmore".utf8), Data("{\"id\":\"s\"}".utf8)])

        // A complete oversized line in one read fails too. What followed it in the same read goes
        // with it: the server closes the connection on this failure.
        var whole = LineFramer(maxLineBytes: 10)
        XCTAssertThrowsError(try whole.append(Data("12345678901\n{\"id\":\"r\"}\n".utf8)))
        XCTAssertFalse(whole.hasPartialLine)
        XCTAssertEqual(try whole.append(Data("{\"id\":\"r\"}\n".utf8)), [Data("{\"id\":\"r\"}".utf8)])
    }

    func testTheLimitIsEightMebibytes() throws {
        var framer = LineFramer()
        let allowed = Data(repeating: 0x61, count: Wire.maxLineBytes)
        XCTAssertEqual(try framer.append(allowed), [])
        XCTAssertThrowsError(try framer.append(Data("x".utf8)))
        XCTAssertEqual(Wire.maxLineBytes, 8 * 1024 * 1024)
    }

    // MARK: - Arguments

    func testReadsStateArgumentsWithTheirDefaults() throws {
        let defaults = try StateParams(#"{"clientId":"c","target":{"bundleId":"com.example.app"}}"#.json)
        XCTAssertEqual(defaults, StateParams(clientId: "c", target: Target(bundleId: "com.example.app"), depth: 6,
                                            interactiveOnly: true, screenshot: true, maxWidth: 1280, full: false))
        let full = try StateParams(#"{"clientId":"c","target":{"pid":9,"windowId":456},"depth":20,"interactiveOnly":false,"screenshot":false,"maxWidth":2000,"full":true}"#.json)
        XCTAssertEqual(full.depth, 20)
        XCTAssertEqual(full.maxWidth, 2000)
        XCTAssertTrue(full.full)
        XCTAssertFalse(full.interactiveOnly)
        XCTAssertEqual(full.target, Target(bundleId: nil, pid: 9, windowId: 456))
    }

    func testNamesTheArgumentThatIsWrong() {
        assertThrows(.invalidArgs) { try StateParams(#"{"target":{"bundleId":"x"}}"#.json) }
        assertThrows(.invalidArgs) { try StateParams(#"{"clientId":"c","target":{"bundleId":"x"},"depth":21}"#.json) }
        assertThrows(.invalidArgs) { try StateParams(#"{"clientId":"c","target":{"bundleId":"x"},"maxWidth":0}"#.json) }
        assertThrows(.invalidArgs) { try StateParams(#"{"clientId":"c","target":{"bundleId":"x"},"depth":"6"}"#.json) }
        assertThrows(.invalidArgs) { try StateParams(#"{"clientId":"c","target":{"bundleId":"x"},"full":"yes"}"#.json) }
        assertThrows(.invalidArgs) { try Target(#"{"windowId":456}"#.json) }
        assertThrows(.invalidArgs) { try Target(#"{"pid":0}"#.json) }
        assertThrows(.invalidArgs) { try Target(#"{"bundleId":""}"#.json) }
        assertThrows(.invalidArgs) { try Target(nil) }
        do {
            _ = try StateParams(#"{"clientId":"c","target":{"bundleId":"x"},"depth":21}"#.json)
        } catch let error as WireError {
            XCTAssertTrue(error.message.contains("depth"), error.message)
        } catch {
            XCTFail("\(error)")
        }
    }

    func testReadsActionArguments() throws {
        let expectJSON = #"{"pid":123,"bundleId":"com.example.app","windowId":null}"#
        XCTAssertEqual(try Expect(expectJSON.json), Expect(pid: 123, bundleId: "com.example.app", windowId: nil))
        XCTAssertEqual(try Expect(#"{"pid":5}"#.json), Expect(pid: 5))
        assertThrows(.invalidArgs) { try Expect(#"{"bundleId":"com.example.app"}"#.json) }
        assertThrows(.invalidArgs) { try Expect(nil) }

        XCTAssertEqual(try ClickParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e7"}"#.json).button, "left")
        XCTAssertEqual(try ClickParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e7","button":"right"}"#.json).button, "right")
        assertThrows(.invalidArgs) { try ClickParams(#"{"clientId":"c","actionId":"a","ref":"e7"}"#.json) }
        assertThrows(.invalidArgs) { try ClickParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON)}"#.json) }

        let typed = try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e9","text":"hi","replace":true}"#.json)
        XCTAssertEqual(typed.text, "hi")
        XCTAssertTrue(typed.replace)
        XCTAssertEqual(try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e9","text":"","replace":true}"#.json).text, "")
        // An empty text clears a field, and clearing is `replace`. At the selection it would be
        // no write at all, or would delete whatever is selected there.
        assertThrows(.invalidArgs) { try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e9","text":""}"#.json) }
        assertThrows(.invalidArgs) { try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e9","text":"","replace":false}"#.json) }
        assertThrows(.invalidArgs) { try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"text":"hi"}"#.json) }
        assertThrows(.invalidArgs) { try TypeParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e9","text":5}"#.json) }

        XCTAssertEqual(try SetParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e3","value":12}"#.json).value, .int(12))
        XCTAssertEqual(try SetParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e3","value":true}"#.json).value, .bool(true))
        XCTAssertEqual(try SetParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e3","value":"s"}"#.json).value, .string("s"))
        assertThrows(.invalidArgs) { try SetParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e3","value":null}"#.json) }

        let scroll = try ScrollParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e5","direction":"down"}"#.json)
        XCTAssertEqual(scroll.direction, .down)
        XCTAssertEqual(scroll.pages, 1)
        XCTAssertEqual(try ScrollParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e5","direction":"up","pages":20}"#.json).pages, 20)
        assertThrows(.invalidArgs) { try ScrollParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e5","direction":"diagonally"}"#.json) }
        assertThrows(.invalidArgs) { try ScrollParams(#"{"clientId":"c","actionId":"a","expect":\#(expectJSON),"ref":"e5","direction":"up","pages":21}"#.json) }

        XCTAssertEqual(try LaunchParams(#"{"clientId":"c","actionId":"a","bundleId":"com.x.y"}"#.json).bundleId, "com.x.y")
        XCTAssertEqual(try PauseParams(#"{"reason":"user"}"#.json).reason, "user")
        XCTAssertNil(try PauseParams(nil).reason)
        XCTAssertEqual(try AppsParams(#"{"clientId":"c"}"#.json).clientId, "c")
        XCTAssertEqual(try ResolveParams(#"{"clientId":"c","target":{"pid":3}}"#.json).target, Target(bundleId: nil, pid: 3, windowId: nil))
    }

    func testRefusesParamsThatAreNotAnObject() {
        assertThrows(.invalidArgs) { try AppsParams("[]".json) }
        assertThrows(.invalidArgs) { try AppsParams(#""c""#.json) }
    }

    // MARK: - Results on the wire

    func testIdentityWritesNullsWhereTheProtocolShowsThem() throws {
        let identity = Identity(pid: 1, bundleId: nil, name: "App", path: nil, signer: "adhoc",
                                windowId: nil, windowTitle: nil, bounds: nil)
        let json = try JSONValue(encoding: identity)
        XCTAssertEqual(json, .object([
            "pid": .int(1), "name": .string("App"), "signer": .string("adhoc"),
            "windowId": .null, "windowTitle": .null, "bounds": .null,
        ]))
        XCTAssertNil(json["bundleId"], "a string that is absent is left out, unlike a window")
        XCTAssertEqual(try JSONDecoder().decode(Identity.self, from: identity.encodedData()), identity)
    }

    func testLaunchResultIsTheIdentityPlusLaunched() throws {
        let identity = Identity(pid: 1, bundleId: "b", name: "App", path: "/Applications/App.app", signer: nil,
                                windowId: 456, windowTitle: "Doc", bounds: Rect(x: 0, y: 0, width: 100, height: 80))
        let json = try JSONValue(encoding: LaunchResult(identity: identity, launched: true))
        // A `Double` of 100 goes out as `100`: the host reads a number either way.
        XCTAssertEqual(json, .object([
            "pid": .int(1), "bundleId": .string("b"), "name": .string("App"), "path": .string("/Applications/App.app"),
            "windowId": .int(456), "windowTitle": .string("Doc"),
            "bounds": .object(["x": .int(0), "y": .int(0), "width": .int(100), "height": .int(80)]),
            "launched": .bool(true),
        ]))
        let text = String(decoding: try JSONValue(encoding: LaunchResult(identity: identity, launched: false)).encoded(), as: UTF8.self)
        XCTAssertTrue(text.contains("\"launched\":false") && text.contains("\"windowTitle\":\"Doc\""), text)
    }

    func testStateResultWritesNullsAndTheCounts() throws {
        let result = StateResult(pid: 1, bundleId: "b", windowId: nil, windowTitle: nil, window: nil,
                                 axStatus: .otherSpace, tree: "", isDiff: false, elements: 0, changed: 0,
                                 removed: 0, unchanged: 0, scale: nil, screenshot: nil)
        let json = try JSONValue(encoding: result)
        XCTAssertEqual(json["windowId"], .null)
        XCTAssertEqual(json["windowTitle"], .null)
        XCTAssertEqual(json["window"], .null)
        XCTAssertEqual(json["scale"], .null)
        XCTAssertEqual(json["screenshot"], .null)
        XCTAssertEqual(json["axStatus"], .string("other_space"))
        XCTAssertEqual(json["coordinateSpace"], .string("window"))

        let withPicture = StateResult(pid: 1, bundleId: "b", windowId: 456, windowTitle: "Doc",
                                      window: Rect(x: 0, y: 0, width: 100, height: 80), axStatus: .wokeUp,
                                      tree: "~ [e1] AXButton", isDiff: true, elements: 42, changed: 1,
                                      removed: 1, unchanged: 40, scale: 0.5,
                                      screenshot: Screenshot(width: 1280, height: 800, data: "QUJD"))
        let picture = try JSONValue(encoding: withPicture)
        XCTAssertEqual(picture["scale"], .double(0.5))
        XCTAssertEqual(picture["screenshot"], .object([
            "mime": .string("image/jpeg"), "width": .int(1280), "height": .int(800), "data": .string("QUJD"),
        ]))
        XCTAssertEqual(picture["unchanged"], .int(40))
    }

    func testActionResultsHaveTheShapesTheReadmeShows() throws {
        XCTAssertEqual(try JSONValue(encoding: ActionResult(ref: "e7", action: "press", verification: .init(.verified))), .object([
            "ref": .string("e7"), "delivery": .string("ax"), "action": .string("press"),
            "verification": .object(["state": .string("verified")]),
        ]))
        XCTAssertEqual(try JSONValue(encoding: TypeResult(typed: 5, method: TypeResult.methodValue, verification: .init(.landed))), .object([
            "typed": .int(5), "method": .string("ax_value"), "verification": .object(["state": .string("landed")]),
        ]))
        XCTAssertEqual(try JSONValue(encoding: KeyResult(menuPath: ["File", "Save"])), .object([
            "delivery": .string("menu_ax_press"), "menuPath": .array([.string("File"), .string("Save")]),
        ]))
        XCTAssertEqual(try JSONValue(encoding: KeyResult.suppressed), .object(["delivery": .string("suppressed")]))
        XCTAssertEqual(try JSONValue(encoding: HandshakeResult(version: "0.1.0", osVersion: "15.1", console: true, locked: false,
                                                               permissions: Permissions(accessibility: false, screenRecording: false))), .object([
            "protocol": .int(1), "version": .string("0.1.0"), "platform": .string("darwin"), "osVersion": .string("15.1"),
            "console": .bool(true), "locked": .bool(false),
            "capabilities": .object([
                "elements": .bool(true), "screenshot": .bool(true), "axActions": .bool(true), "launch": .bool(true),
                "treeDiff": .bool(true), "syntheticInput": .bool(false), "hotkey": .bool(false),
            ]),
            "permissions": .object(["accessibility": .bool(false), "screenRecording": .bool(false), "screenRecordingExpired": .bool(false)]),
        ]))
    }

    func testWireErrorsRoundTripThroughJson() {
        let error = WireError(code: .appBusy, message: "Another session is using this app.", hint: "Try later.")
        XCTAssertEqual(WireError.from(json: error.json), error)
        XCTAssertEqual(WireError.from(json: WireError(code: .internal, message: "boom").json), WireError(code: .internal, message: "boom"))
        XCTAssertNil(WireError.from(json: .object(["code": .string("no_such_code"), "message": .string("x")])))
    }
}

extension String {
    var json: JSONValue? { try? JSONValue.parse(Data(utf8)) }
}

extension Encodable {
    func encodedData() throws -> Data {
        try JSONEncoder().encode(self)
    }
}
