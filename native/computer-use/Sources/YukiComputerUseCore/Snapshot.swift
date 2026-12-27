import Foundation

/// One control of a window as the model sees it: everything in text, so a model that cannot look
/// at pictures can still act, and everything the diff needs to tell a change from a redraw.
public struct SnapshotElement: Equatable {
    /// The control's number for this caller, such as `e7`.
    public var ref: String
    public var role: String
    public var subrole: String?
    public var title: String?
    /// Never filled for a secure text field: its value is not read.
    public var value: String?
    public var description: String?
    public var enabled: Bool
    public var focused: Bool
    public var selected: Bool?
    /// In the space the state reply names: screenshot pixels, or window points without a picture.
    public var frame: Rect?
    public var actions: [String]
    public var childrenCount: Int

    public init(
        ref: String, role: String, subrole: String? = nil, title: String? = nil, value: String? = nil,
        description: String? = nil, enabled: Bool = true, focused: Bool = false, selected: Bool? = nil,
        frame: Rect? = nil, actions: [String] = [], childrenCount: Int = 0
    ) {
        self.ref = ref
        self.role = role
        self.subrole = subrole
        self.title = title
        self.value = value
        self.description = description
        self.enabled = enabled
        self.focused = focused
        self.selected = selected
        self.frame = frame
        self.actions = actions
        self.childrenCount = childrenCount
    }
}

/// Renders controls as the lines of a state reply and summarises them for the diff.
public enum SnapshotText {
    /// Longer values are cut, so one chatty document does not drown the rest of the window.
    public static let maxTextLength = 200

    /// `[e7] role=subrole "title" value="v" frame=x,y,w,h actions=… enabled=… focused=…`
    public static func line(_ element: SnapshotElement) -> String {
        var parts = ["[\(element.ref)]"]
        if let subrole = element.subrole {
            parts.append("\(element.role)=\(subrole)")
        } else {
            parts.append(element.role)
        }
        if let title = element.title { parts.append("\"\(quote(title))\"") }
        if let value = element.value { parts.append("value=\"\(quote(value))\"") }
        if let description = element.description { parts.append("desc=\"\(quote(description))\"") }
        if let frame = element.frame {
            parts.append("frame=\(whole(frame.x)),\(whole(frame.y)),\(whole(frame.width)),\(whole(frame.height))")
        }
        if !element.actions.isEmpty { parts.append("actions=\(element.actions.joined(separator: ","))") }
        parts.append("enabled=\(element.enabled)")
        parts.append("focused=\(element.focused)")
        if let selected = element.selected { parts.append("selected=\(selected)") }
        return parts.joined(separator: " ")
    }

    public static func render(_ elements: [SnapshotElement]) -> String {
        elements.map(line).joined(separator: "\n")
    }

    /// Everything the line shows except the number, so two reads of an unchanged control compare
    /// equal and a control that changed in any way the model can act on does not.
    public static func fingerprint(_ element: SnapshotElement) -> String {
        line(SnapshotElement(
            ref: "", role: element.role, subrole: element.subrole, title: element.title, value: element.value,
            description: element.description, enabled: element.enabled, focused: element.focused,
            selected: element.selected, frame: element.frame, actions: element.actions,
            childrenCount: element.childrenCount
        ))
    }

    /// A text with its quotes and line breaks escaped, cut to `maxTextLength` characters.
    public static func quote(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(min(text.count, maxTextLength + 2))
        var count = 0
        for character in text {
            if count >= maxTextLength {
                out.append("…")
                break
            }
            switch character {
            case "\\": out.append("\\\\")
            case "\"": out.append("\\\"")
            case "\n": out.append("\\n")
            case "\r": out.append("\\r")
            case "\t": out.append("\\t")
            default: out.append(character)
            }
            count += 1
        }
        return out
    }

    /// Frames are whole numbers: sub-pixel jitter from an animation is not a change.
    static func whole(_ value: Double) -> Int {
        Int(value.rounded())
    }

    /// One digest for a whole window's controls, before and after an action.
    public static func fingerprint(_ elements: [SnapshotElement]) -> String {
        var hasher = Hasher()
        for element in elements { hasher.combine(fingerprint(element)) }
        return String(hasher.finalize())
    }
}

/// How the outcome of a write or an action is judged, as pure rules.
public enum VerificationRules {
    /// A value written to a control: read before and after, on the same control.
    ///
    /// Changed is `landed`, the same is `failed`, and a value that could not be read on either
    /// side is `unverifiable`: "could not read" is never "did not land", or the model would write
    /// again something that did land.
    public static func write(before: String?, after: String?) -> VerificationState {
        guard let before, let after else { return .unverifiable }
        return before == after ? .failed : .landed
    }

    /// A control's own action, judged on the window around it.
    ///
    /// The window is read again until its fingerprint differs from `before`, in which case the
    /// action is `verified`, or until `budget` of time has gone by, in which case a window that
    /// could be read is `suspected_noop` (the control probably did nothing; the model is told not
    /// to simply click again). A window that could not be read before the action, or never after
    /// it, is `unverifiable`.
    ///
    /// `now` and `pause` are injected so the rule can be driven by a test without sleeping.
    public static func settle(
        before: String?, budget: TimeInterval,
        now: () -> TimeInterval, pause: (TimeInterval) -> Void, read: () -> String?
    ) -> VerificationState {
        guard let before else { return .unverifiable }
        let deadline = now() + budget
        var readable = false
        while true {
            if let after = read() {
                readable = true
                if after != before { return .verified }
            }
            let remaining = deadline - now()
            if remaining <= 0 { return readable ? .suspectedNoop : .unverifiable }
            pause(remaining)
        }
    }
}
