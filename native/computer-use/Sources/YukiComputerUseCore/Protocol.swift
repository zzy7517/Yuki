import Foundation

/// The line protocol between the host and the helper, as written in `native/computer-use/README.md`:
/// one JSON object per line over a Unix socket. This file holds shapes and codecs only; what the
/// methods do lives in `app/Daemon.swift`, and the pure pieces it leans on are the other files.
public enum Wire {
    public static let protocolVersion = 1
    /// The most one line may carry. A `state` reply with a 1280-pixel JPEG is well under it.
    public static let maxLineBytes = 8 * 1024 * 1024
}

/// The methods the host may call. `launch` is listed apart from the actions in the README, but it
/// carries an `actionId` and changes the app, so it is handled like one.
public enum Method: String, CaseIterable {
    case handshake, status, requestPermission, apps, resolve, state, launch
    case click, type, set, key, scroll
    case pause, resume, shutdown

    /// Requests that are written to the action journal and take the app's lease.
    public var isAction: Bool {
        switch self {
        case .launch, .click, .type, .set, .key, .scroll: return true
        default: return false
        }
    }
}

/// An error as the host receives it: a stable code, a sentence, and where to point the person.
public struct WireError: Error, Equatable {
    public enum Code: String {
        case unauthorized
        case invalidArgs = "invalid_args"
        case `internal`
        case appNotFound = "app_not_found"
        case appNotInstalled = "app_not_installed"
        case windowNotFound = "window_not_found"
        case windowMinimized = "window_minimized"
        case otherSpace = "other_space"
        case appBusy = "app_busy"
        case forbiddenTarget = "forbidden_target"
        case screenLocked = "screen_locked"
        case notOnConsole = "not_on_console"
        case paused
        case permissionMissing = "permission_missing"
        case targetChanged = "target_changed"
        case staleScreenshot = "stale_screenshot"
        case refNotFound = "ref_not_found"
        case refStale = "ref_stale"
        case secureField = "secure_field"
        case actionUnsupported = "action_unsupported"
        case duplicateAction = "duplicate_action"
        case keyBlocked = "key_blocked"
    }

    public let code: Code
    public let message: String
    public let hint: String?

    public init(code: Code, message: String, hint: String? = nil) {
        self.code = code
        self.message = message
        self.hint = hint
    }

    public static func invalidArgs(_ detail: String) -> WireError {
        WireError(code: .invalidArgs, message: "Invalid or missing argument: \(detail)")
    }

    public static func internalError(_ detail: String) -> WireError {
        WireError(code: .internal, message: detail)
    }

    /// The `error` object of a failure reply.
    public var json: JSONValue {
        var members: [String: JSONValue] = ["code": .string(code.rawValue), "message": .string(message)]
        if let hint { members["hint"] = .string(hint) }
        return .object(members)
    }

    public static func from(json: JSONValue) -> WireError? {
        guard let code = json["code"]?.text, let code = Code(rawValue: code),
              let message = json["message"]?.text
        else { return nil }
        return WireError(code: code, message: message, hint: json["hint"]?.text)
    }
}

extension JSONValue {
    /// The string when this is a string, otherwise nil.
    public var text: String? {
        if case .string(let string) = self { return string }
        return nil
    }

    /// The whole number when this is one, otherwise nil. A `1.0` is not a count.
    public var wholeNumber: Int? {
        if case .int(let int) = self { return int }
        return nil
    }

    /// Either kind of number, as a double; nil for anything else.
    public var doubleValue: Double? {
        switch self {
        case .int(let int): return Double(int)
        case .double(let double): return double
        default: return nil
        }
    }

    /// The flag when this is one, otherwise nil.
    public var flag: Bool? {
        if case .bool(let bool) = self { return bool }
        return nil
    }
}

// MARK: - Incoming

/// What the helper reads off a connection: the one authentication line, then requests.
public enum IncomingMessage: Equatable {
    case auth(token: String)
    case request(id: String, method: String, params: JSONValue?)

    /// Decodes one line. A line that is not a well-formed message is a failure, which the server
    /// answers with `invalid_args` and keeps the connection.
    public static func decode(_ line: Data) throws -> IncomingMessage {
        let root: JSONValue
        do {
            root = try JSONValue.parse(line)
        } catch {
            throw WireError.invalidArgs("malformed JSON line")
        }
        guard let members = root.members else {
            throw WireError.invalidArgs("a line must be a JSON object")
        }
        if members["type"]?.text == "auth" {
            guard let token = members["token"]?.text else {
                throw WireError.invalidArgs("auth needs a token")
            }
            return .auth(token: token)
        }
        guard let id = members["id"]?.text, !id.isEmpty else {
            throw WireError.invalidArgs("a request needs a string id")
        }
        guard let method = members["method"]?.text, !method.isEmpty else {
            throw WireError.invalidArgs("a request needs a method")
        }
        let params = members["params"]
        if let params, params != .null, params.members == nil {
            throw WireError.invalidArgs("params must be an object")
        }
        return .request(id: id, method: method, params: params == .null ? nil : params)
    }

    /// The `id` of a line that failed to decode, when it has one, so the failure can be matched.
    public static func peekId(_ line: Data) -> String? {
        guard let root = try? JSONValue.parse(line) else { return nil }
        return root["id"]?.text
    }
}

// MARK: - Outgoing

/// What the helper writes to the host.
public enum OutgoingMessage: Equatable {
    case ready
    case unauthorized(message: String)
    case response(id: String, result: JSONValue)
    case failure(id: String, error: WireError)
    case notification(method: String, params: JSONValue)

    public static func success(id: String, result: some Encodable) throws -> OutgoingMessage {
        .response(id: id, result: try JSONValue(encoding: result))
    }

    public static let permissionsChangedMethod = "permissionsChanged"

    /// One line without its terminator.
    public func encoded() throws -> Data {
        switch self {
        case .ready:
            return try JSONValue.object(["type": .string("ready"), "protocol": .int(Wire.protocolVersion)]).encoded()
        case .unauthorized(let message):
            return try JSONValue.object([
                "type": .string("error"),
                "error": WireError(code: .unauthorized, message: message).json
            ]).encoded()
        case .response(let id, let result):
            return try JSONValue.object(["id": .string(id), "ok": .bool(true), "result": result]).encoded()
        case .failure(let id, let error):
            return try JSONValue.object(["id": .string(id), "ok": .bool(false), "error": error.json]).encoded()
        case .notification(let method, let params):
            return try JSONValue.object([
                "type": .string("notification"), "method": .string(method), "params": params
            ]).encoded()
        }
    }
}

/// Splits a byte stream into lines and refuses any line over the limit, so a peer that never sends
/// a newline cannot grow the helper's memory without bound.
public struct LineFramer {
    public enum Failure: Error, Equatable {
        case lineTooLong(limit: Int)
    }

    public let maxLineBytes: Int
    private var pending = Data()
    /// Set once a line overflowed: everything up to its newline is thrown away, so its tail is not
    /// mistaken for the next request.
    private var discarding = false

    public init(maxLineBytes: Int = Wire.maxLineBytes) {
        self.maxLineBytes = maxLineBytes
    }

    /// A line has arrived but not yet its newline.
    public var hasPartialLine: Bool { !pending.isEmpty || discarding }

    /// Feeds a chunk read off the socket and returns every line it completed, terminators stripped.
    /// A `\r\n` ends a line too. Empty lines are dropped. When a line is over the limit the
    /// failure is raised once and the rest of that line is swallowed.
    public mutating func append(_ chunk: Data) throws -> [Data] {
        if discarding {
            guard let newline = chunk.firstIndex(of: 0x0A) else { return [] }
            discarding = false
            pending.removeAll(keepingCapacity: false)
            return try append(chunk.subdata(in: chunk.index(after: newline)..<chunk.endIndex))
        }
        var lines: [Data] = []
        pending.append(chunk)
        while let newline = pending.firstIndex(of: 0x0A) {
            var line = pending.subdata(in: pending.startIndex..<newline)
            pending.removeSubrange(pending.startIndex...newline)
            if line.count > maxLineBytes {
                // The oversized line is complete: nothing of it is left to swallow.
                pending.removeAll(keepingCapacity: false)
                throw Failure.lineTooLong(limit: maxLineBytes)
            }
            if line.last == 0x0D { line.removeLast() }
            if !line.isEmpty { lines.append(line) }
        }
        if pending.count > maxLineBytes {
            pending.removeAll(keepingCapacity: false)
            discarding = true
            throw Failure.lineTooLong(limit: maxLineBytes)
        }
        return lines
    }
}

// MARK: - Arguments

/// Reads named arguments out of a `params` object, answering `invalid_args` with the argument's
/// name when it is missing or of the wrong shape. A `null` counts as absent.
public struct ParamsReader {
    private let members: [String: JSONValue]

    /// `params` may be omitted or `null`; anything other than an object is refused.
    public init(_ params: JSONValue?) throws {
        switch params {
        case .none, .null: members = [:]
        case .object(let members): self.members = members
        default: throw WireError.invalidArgs("params must be an object")
        }
    }

    public var isEmpty: Bool { members.isEmpty }

    public func string(_ key: String) throws -> String {
        guard let value = members[key]?.text, !value.isEmpty else {
            throw WireError.invalidArgs("\(key) must be a non-empty string")
        }
        return value
    }

    public func optionalString(_ key: String) throws -> String? {
        guard let value = members[key], value != .null else { return nil }
        guard let string = value.text, !string.isEmpty else {
            throw WireError.invalidArgs("\(key) must be a non-empty string or null")
        }
        return string
    }

    public func int(_ key: String) throws -> Int {
        guard let value = members[key]?.wholeNumber, value > 0 else {
            throw WireError.invalidArgs("\(key) must be a positive whole number")
        }
        return value
    }

    public func optionalInt(_ key: String) throws -> Int? {
        guard let value = members[key], value != .null else { return nil }
        guard let int = value.wholeNumber, int > 0 else {
            throw WireError.invalidArgs("\(key) must be a positive whole number or null")
        }
        return int
    }

    /// A whole number within `range`, defaulting to `fallback` when absent.
    public func int(_ key: String, default fallback: Int, in range: ClosedRange<Int>) throws -> Int {
        guard let value = members[key], value != .null else { return fallback }
        guard let int = value.wholeNumber, range.contains(int) else {
            throw WireError.invalidArgs("\(key) must be a whole number from \(range.lowerBound) to \(range.upperBound)")
        }
        return int
    }

    public func bool(_ key: String, default fallback: Bool) throws -> Bool {
        guard let value = members[key], value != .null else { return fallback }
        guard let flag = value.flag else {
            throw WireError.invalidArgs("\(key) must be true or false")
        }
        return flag
    }

    public func value(_ key: String) throws -> JSONValue {
        guard let value = members[key], value != .null else {
            throw WireError.invalidArgs("\(key) is required")
        }
        return value
    }

    public func optionalValue(_ key: String) -> JSONValue? {
        guard let value = members[key], value != .null else { return nil }
        return value
    }

    public func contains(_ key: String) -> Bool {
        members[key] != nil
    }
}

public enum PermissionKind: String {
    case accessibility, screenRecording
}

/// `{"bundleId":"…"}` or `{"pid":123}`, optionally with `"windowId":456`.
public struct Target: Equatable {
    public let bundleId: String?
    public let pid: Int?
    public let windowId: Int?

    public init(bundleId: String? = nil, pid: Int? = nil, windowId: Int? = nil) {
        self.bundleId = bundleId
        self.pid = pid
        self.windowId = windowId
    }

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        guard !reader.isEmpty else { throw WireError.invalidArgs("target is required") }
        bundleId = try reader.optionalString("bundleId")
        pid = try reader.optionalInt("pid")
        windowId = try reader.optionalInt("windowId")
        guard bundleId != nil || pid != nil else {
            throw WireError.invalidArgs("target needs a bundleId or a pid")
        }
    }
}

public struct AppsParams: Equatable {
    public let clientId: String

    public init(_ params: JSONValue?) throws {
        clientId = try ParamsReader(params).string("clientId")
    }
}

public struct ResolveParams: Equatable {
    public let clientId: String
    public let target: Target

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        target = try Target(reader.value("target"))
    }
}

public enum ScrollDirection: String {
    case up, down, left, right

    /// The control's own page-scroll action, as named by the accessibility API.
    public var axAction: String {
        switch self {
        case .up: return "AXScrollUpByPage"
        case .down: return "AXScrollDownByPage"
        case .left: return "AXScrollLeftByPage"
        case .right: return "AXScrollRightByPage"
        }
    }
}

public struct StateParams: Equatable {
    public static let defaultDepth = 6
    public static let maxDepth = 20
    public static let defaultMaxWidth = 1280
    public static let maxWidthLimit = 2000

    public let clientId: String
    public let target: Target
    public let depth: Int
    public let interactiveOnly: Bool
    public let screenshot: Bool
    public let maxWidth: Int
    public let full: Bool

    public init(clientId: String, target: Target, depth: Int = StateParams.defaultDepth,
                interactiveOnly: Bool = true, screenshot: Bool = true, maxWidth: Int = StateParams.defaultMaxWidth,
                full: Bool = false) {
        self.clientId = clientId
        self.target = target
        self.depth = depth
        self.interactiveOnly = interactiveOnly
        self.screenshot = screenshot
        self.maxWidth = maxWidth
        self.full = full
    }

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        target = try Target(reader.value("target"))
        depth = try reader.int("depth", default: Self.defaultDepth, in: 1...Self.maxDepth)
        interactiveOnly = try reader.bool("interactiveOnly", default: true)
        screenshot = try reader.bool("screenshot", default: true)
        maxWidth = try reader.int("maxWidth", default: Self.defaultMaxWidth, in: 1...Self.maxWidthLimit)
        full = try reader.bool("full", default: false)
    }
}

public struct LaunchParams: Equatable {
    public let clientId: String
    public let actionId: String
    public let bundleId: String

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        bundleId = try reader.string("bundleId")
    }
}

/// The identity a previous `resolve` returned, sent back with every action.
public struct Expect: Equatable {
    public let pid: Int
    public let bundleId: String?
    /// Nil when the app had no window to pick.
    public let windowId: Int?

    public init(pid: Int, bundleId: String? = nil, windowId: Int? = nil) {
        self.pid = pid
        self.bundleId = bundleId
        self.windowId = windowId
    }

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        guard !reader.isEmpty else { throw WireError.invalidArgs("expect is required") }
        pid = try reader.int("pid")
        bundleId = try reader.optionalString("bundleId")
        windowId = try reader.optionalInt("windowId")
    }
}

public struct ClickParams: Equatable {
    public let clientId: String
    public let actionId: String
    public let expect: Expect
    public let ref: String
    public let button: String

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        expect = try Expect(reader.value("expect"))
        ref = try reader.string("ref")
        button = (try reader.optionalString("button")) ?? "left"
    }
}

public struct TypeParams: Equatable {
    public let clientId: String
    public let actionId: String
    public let expect: Expect
    public let ref: String
    public let text: String
    public let replace: Bool

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        expect = try Expect(reader.value("expect"))
        ref = try reader.string("ref")
        let textValue = try reader.value("text")
        guard case .string(let text) = textValue else {
            throw WireError.invalidArgs("text must be a string")
        }
        replace = try reader.bool("replace", default: false)
        // An empty text is how a field is cleared, and clearing is `replace`. Written at the
        // selection it would be no write at all, or would delete whatever is selected there.
        guard !text.isEmpty || replace else {
            throw WireError.invalidArgs("text is empty; send replace to clear the field")
        }
        self.text = text
    }
}

public struct SetParams: Equatable {
    public let clientId: String
    public let actionId: String
    public let expect: Expect
    public let ref: String
    public let value: JSONValue

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        expect = try Expect(reader.value("expect"))
        ref = try reader.string("ref")
        value = try reader.value("value")
    }
}

public struct KeyParams: Equatable {
    public let clientId: String
    public let actionId: String
    public let expect: Expect
    public let combo: String

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        expect = try Expect(reader.value("expect"))
        combo = try reader.string("combo")
    }
}

public struct ScrollParams: Equatable {
    public static let maxPages = 20

    public let clientId: String
    public let actionId: String
    public let expect: Expect
    public let ref: String
    public let direction: ScrollDirection
    public let pages: Int

    public init(_ params: JSONValue?) throws {
        let reader = try ParamsReader(params)
        clientId = try reader.string("clientId")
        actionId = try reader.string("actionId")
        expect = try Expect(reader.value("expect"))
        ref = try reader.string("ref")
        guard let direction = ScrollDirection(rawValue: try reader.string("direction")) else {
            throw WireError.invalidArgs("direction must be up, down, left or right")
        }
        self.direction = direction
        pages = try reader.int("pages", default: 1, in: 1...Self.maxPages)
    }
}

public struct PauseParams: Equatable {
    public let reason: String?

    public init(_ params: JSONValue?) throws {
        reason = try ParamsReader(params).optionalString("reason")
    }
}

// MARK: - Results

/// A point in points or pixels, depending on the space named alongside it.
public struct Rect: Codable, Equatable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var isDegenerate: Bool { width <= 0 || height <= 0 }

    public var area: Double { width * height }
}

public struct Capabilities: Encodable, Equatable {
    public var elements = true
    public var screenshot = true
    public var axActions = true
    public var launch = true
    public var treeDiff = true
    /// Layer 2 (synthesised mouse and keyboard) is not built; the host offers no tool for it.
    public var syntheticInput = false
    public var hotkey = false

    public init() {}
}

public struct Permissions: Codable, Equatable {
    public var accessibility: Bool
    public var screenRecording: Bool
    /// True when screen recording had been granted to this helper and macOS has withdrawn it,
    /// which it does about once a month on macOS 15 until the person confirms again.
    public var screenRecordingExpired: Bool

    public init(accessibility: Bool, screenRecording: Bool, screenRecordingExpired: Bool = false) {
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.screenRecordingExpired = screenRecordingExpired
    }

    public var json: JSONValue {
        get throws { try JSONValue(encoding: self) }
    }
}

public struct HandshakeResult: Encodable, Equatable {
    public let protocolVersion: Int
    public let version: String
    public let platform: String
    public let osVersion: String
    public let console: Bool
    public let locked: Bool
    public let capabilities: Capabilities
    public let permissions: Permissions

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol", version, platform, osVersion, console, locked
        case capabilities, permissions
    }

    public init(version: String, osVersion: String, console: Bool, locked: Bool, permissions: Permissions) {
        protocolVersion = Wire.protocolVersion
        self.version = version
        platform = "darwin"
        self.osVersion = osVersion
        self.console = console
        self.locked = locked
        capabilities = Capabilities()
        self.permissions = permissions
    }
}

public struct StatusResult: Encodable, Equatable {
    public let console: Bool
    public let locked: Bool
    public let permissions: Permissions
    public let busyApps: Int

    public init(console: Bool, locked: Bool, permissions: Permissions, busyApps: Int) {
        self.console = console
        self.locked = locked
        self.permissions = permissions
        self.busyApps = busyApps
    }
}

public struct PermissionResult: Codable, Equatable {
    public let permissions: Permissions

    public init(_ permissions: Permissions) {
        self.permissions = permissions
    }
}

public struct AppWindow: Codable, Equatable {
    public let windowId: Int
    public let title: String?
    public let minimized: Bool
    public let otherSpace: Bool
    public let bounds: Rect

    public init(windowId: Int, title: String?, minimized: Bool, otherSpace: Bool, bounds: Rect) {
        self.windowId = windowId
        self.title = title
        self.minimized = minimized
        self.otherSpace = otherSpace
        self.bounds = bounds
    }
}

public struct AppEntry: Codable, Equatable {
    public let pid: Int
    public let bundleId: String?
    public let name: String
    public let path: String?
    /// The team identifier of the code signature, `"adhoc"` for an ad-hoc signature, or nil when
    /// the app is unsigned or the signature cannot be read.
    public let signer: String?
    public let hidden: Bool
    public let windows: [AppWindow]

    public init(pid: Int, bundleId: String?, name: String, path: String?, signer: String?, hidden: Bool, windows: [AppWindow]) {
        self.pid = pid
        self.bundleId = bundleId
        self.name = name
        self.path = path
        self.signer = signer
        self.hidden = hidden
        self.windows = windows
    }
}

public struct AppsResult: Codable, Equatable {
    public let apps: [AppEntry]

    public init(_ apps: [AppEntry]) {
        self.apps = apps
    }
}

/// What `resolve` and `launch` return. The window fields are `null` on the wire, not omitted,
/// when the app has no window to pick.
public struct Identity: Codable, Equatable {
    public let pid: Int
    public let bundleId: String?
    public let name: String
    public let path: String?
    public let signer: String?
    public let windowId: Int?
    public let windowTitle: String?
    public let bounds: Rect?

    public init(pid: Int, bundleId: String?, name: String, path: String?, signer: String?,
                windowId: Int?, windowTitle: String?, bounds: Rect?) {
        self.pid = pid
        self.bundleId = bundleId
        self.name = name
        self.path = path
        self.signer = signer
        self.windowId = windowId
        self.windowTitle = windowTitle
        self.bounds = bounds
    }

    enum CodingKeys: String, CodingKey {
        case pid, bundleId, name, path, signer, windowId, windowTitle, bounds
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(pid, forKey: .pid)
        try container.encodeIfPresent(bundleId, forKey: .bundleId)
        try container.encode(name, forKey: .name)
        try container.encodeIfPresent(path, forKey: .path)
        try container.encodeIfPresent(signer, forKey: .signer)
        try container.encodeNullable(windowId, forKey: .windowId)
        try container.encodeNullable(windowTitle, forKey: .windowTitle)
        try container.encodeNullable(bounds, forKey: .bounds)
    }
}

extension KeyedEncodingContainer {
    /// Writes `null` for nil where the protocol shows the key with a null value.
    mutating func encodeNullable<T: Encodable>(_ value: T?, forKey key: Key) throws {
        if let value {
            try encode(value, forKey: key)
        } else {
            try encodeNil(forKey: key)
        }
    }
}

public struct LaunchResult: Codable, Equatable {
    public let identity: Identity
    public let launched: Bool

    public init(identity: Identity, launched: Bool) {
        self.identity = identity
        self.launched = launched
    }

    enum CodingKeys: String, CodingKey {
        case pid, bundleId, name, path, signer, windowId, windowTitle, bounds, launched
    }

    public init(from decoder: Decoder) throws {
        // Flat on the wire: the identity's members, then `launched`.
        identity = try Identity(from: decoder)
        let container = try decoder.container(keyedBy: CodingKeys.self)
        launched = try container.decode(Bool.self, forKey: .launched)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        let identity = self.identity
        try container.encode(identity.pid, forKey: .pid)
        try container.encodeIfPresent(identity.bundleId, forKey: .bundleId)
        try container.encode(identity.name, forKey: .name)
        try container.encodeIfPresent(identity.path, forKey: .path)
        try container.encodeIfPresent(identity.signer, forKey: .signer)
        try container.encodeNullable(identity.windowId, forKey: .windowId)
        try container.encodeNullable(identity.windowTitle, forKey: .windowTitle)
        try container.encodeNullable(identity.bounds, forKey: .bounds)
        try container.encode(launched, forKey: .launched)
    }
}

public struct Screenshot: Codable, Equatable {
    public let mime: String
    public let width: Int
    public let height: Int
    /// Base64 of a JPEG held in memory only; nothing is written to disk.
    public let data: String

    public init(width: Int, height: Int, data: String) {
        mime = "image/jpeg"
        self.width = width
        self.height = height
        self.data = data
    }
}

/// Why the control list came back the way it did. The three unhappy values tell the model what
/// not to retry.
public enum AXStatus: String, Codable {
    case populated
    /// The tree was empty at first and filled in after the back-off re-reads.
    case wokeUp = "woke_up"
    case emptyAfterWakeup = "empty_after_wakeup"
    case otherSpace = "other_space"
}

public struct StateResult: Codable, Equatable {
    public let pid: Int
    public let bundleId: String?
    public let windowId: Int?
    public let windowTitle: String?
    /// The window on the screen, in points with the top-left corner as origin.
    public let window: Rect?
    public let axStatus: AXStatus
    /// One control per line, or only the changes when `isDiff`.
    public let tree: String
    public let isDiff: Bool
    public let elements: Int
    public let changed: Int
    public let removed: Int
    public let unchanged: Int
    public let coordinateSpace: String
    /// Screenshot pixels per window point; nil when there is no screenshot and frames are points.
    public let scale: Double?
    public let screenshot: Screenshot?

    public init(pid: Int, bundleId: String?, windowId: Int?, windowTitle: String?, window: Rect?,
                axStatus: AXStatus, tree: String, isDiff: Bool, elements: Int, changed: Int,
                removed: Int, unchanged: Int, scale: Double?, screenshot: Screenshot?) {
        self.pid = pid
        self.bundleId = bundleId
        self.windowId = windowId
        self.windowTitle = windowTitle
        self.window = window
        self.axStatus = axStatus
        self.tree = tree
        self.isDiff = isDiff
        self.elements = elements
        self.changed = changed
        self.removed = removed
        self.unchanged = unchanged
        coordinateSpace = "window"
        self.scale = scale
        self.screenshot = screenshot
    }

    enum CodingKeys: String, CodingKey {
        case pid, bundleId, windowId, windowTitle, window, axStatus, tree, isDiff
        case elements, changed, removed, unchanged, coordinateSpace, scale, screenshot
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(pid, forKey: .pid)
        try container.encodeIfPresent(bundleId, forKey: .bundleId)
        try container.encodeNullable(windowId, forKey: .windowId)
        try container.encodeNullable(windowTitle, forKey: .windowTitle)
        try container.encodeNullable(window, forKey: .window)
        try container.encode(axStatus, forKey: .axStatus)
        try container.encode(tree, forKey: .tree)
        try container.encode(isDiff, forKey: .isDiff)
        try container.encode(elements, forKey: .elements)
        try container.encode(changed, forKey: .changed)
        try container.encode(removed, forKey: .removed)
        try container.encode(unchanged, forKey: .unchanged)
        try container.encode(coordinateSpace, forKey: .coordinateSpace)
        try container.encodeNullable(scale, forKey: .scale)
        try container.encodeNullable(screenshot, forKey: .screenshot)
    }
}

public enum VerificationState: String, Codable {
    /// The window changed after the action.
    case verified
    /// Nothing changed within the budget: the control probably did nothing.
    case suspectedNoop = "suspected_noop"
    /// The window could not be read before or after, so there is nothing to compare.
    case unverifiable

    /// The value of the control changed after the write.
    case landed
    /// The value read the same after the write as before.
    case failed
}

public struct Verification: Codable, Equatable {
    public let state: VerificationState

    public init(_ state: VerificationState) {
        self.state = state
    }
}

public struct ActionResult: Codable, Equatable {
    public let ref: String
    /// `ax`: the control's own accessibility action, no synthesised input.
    public let delivery: String
    public let action: String
    public let verification: Verification

    public init(ref: String, action: String, verification: Verification) {
        self.ref = ref
        delivery = "ax"
        self.action = action
        self.verification = verification
    }
}

public struct TypeResult: Codable, Equatable {
    /// How many characters were written.
    public let typed: Int
    /// `ax_value` when the whole value was written, `ax_selected_text` when the text went into the
    /// current selection.
    public let method: String
    public let verification: Verification

    public init(typed: Int, method: String, verification: Verification) {
        self.typed = typed
        self.method = method
        self.verification = verification
    }

    public static let methodValue = "ax_value"
    public static let methodSelectedText = "ax_selected_text"
}

public struct KeyResult: Codable, Equatable {
    /// `menu_ax_press` when a menu item was pressed; `suppressed` when no matching item was found,
    /// which is not an error.
    public let delivery: String
    /// The titles from the menu bar down to the item; absent when suppressed.
    public let menuPath: [String]?

    public init(menuPath: [String]) {
        delivery = "menu_ax_press"
        self.menuPath = menuPath
    }

    public static let suppressed = KeyResult(delivery: "suppressed", menuPath: nil)

    private init(delivery: String, menuPath: [String]?) {
        self.delivery = delivery
        self.menuPath = menuPath
    }
}

public struct PauseResult: Codable, Equatable {
    public let paused: Bool

    public init(_ paused: Bool) {
        self.paused = paused
    }
}

/// The result of `shutdown`: an empty object.
public struct EmptyResult: Codable, Equatable {
    public init() {}
}
