import Foundation

/// A JSON value that keeps booleans, integers and doubles apart.
///
/// The wire format is read through this tree instead of straight into typed structs for two
/// reasons. An argument that is missing or of the wrong shape has to come back as `invalid_args`
/// naming that argument, which a synthesised `Decodable` initialiser cannot do. And `set` carries
/// whatever the model chose to write (a string, a number, a flag), which must reach the control
/// as that same type: `1` is a count, `true` is a flag.
///
/// `JSONDecoder` is strict about that distinction on every platform this core builds for: `1`
/// does not decode as `Bool` and `true` does not decode as `Int`. `JSONValueTests` pins it.
public enum JSONValue: Equatable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    /// Parses one complete JSON document; anything after it is an error.
    public static func parse(_ data: Data) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: data)
    }

    /// The members of an object, or nil for every other kind of value.
    public var members: [String: JSONValue]? {
        if case .object(let members) = self { return members }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        members?[key]
    }
}

extension JSONValue: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let int = try? container.decode(Int.self) {
            self = .int(int)
        } else if let double = try? container.decode(Double.self) {
            self = .double(double)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([JSONValue].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: JSONValue].self) {
            self = .object(object)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container, debugDescription: "not a JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .int(let value): try container.encode(value)
        case .double(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let items):
            var array = encoder.unkeyedContainer()
            for item in items { try array.encode(item) }
        case .object(let members):
            var object = encoder.container(keyedBy: MemberKey.self)
            for key in members.keys.sorted() { try object.encode(members[key], forKey: MemberKey(key)) }
        }
    }

    /// Encodes as one compact JSON document. Slashes are left alone: base64 is full of them and
    /// `\/` is the same character to the reader.
    public func encoded() throws -> Data {
        try Self.encoder.encode(self)
    }

    /// Reads an `Encodable` result into the tree, so it can be stored and replayed verbatim.
    public init(encoding value: some Encodable) throws {
        self = try JSONValue.parse(Self.encoder.encode(value))
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return encoder
    }()

    private struct MemberKey: CodingKey {
        let stringValue: String
        init(_ string: String) { stringValue = string }
        var intValue: Int? { nil }
        init?(intValue: Int) { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
    }
}
