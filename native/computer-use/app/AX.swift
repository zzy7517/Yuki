import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Everything that reads the accessibility tree: which windows an app has, and the controls
/// inside one of them. Acting on a control is `AXActions`.
///
/// Every read is bounded: a messaging timeout per element, and a budget of nodes and time per
/// walk. An app that hangs costs its timeout and is skipped; it never holds a request for good.
enum AX {
    enum Failure: Error, HelperError {
        case appGone
        case notReadable(String)

        var wire: WireError {
            switch self {
            case .appGone:
                return WireError(code: .appNotFound, message: "The app is no longer running.")
            case .notReadable(let what):
                return .internalError("The window could not be read: \(what)")
            }
        }
    }

    /// Per-element messaging timeout during a walk, in seconds.
    static let messagingTimeout: Float = 0.5

    /// How much one walk may spend before it stops and reports what it has.
    struct Budget {
        var maxNodes: Int
        var maxSeconds: TimeInterval

        /// A read for a state reply.
        static let reading = Budget(maxNodes: 2500, maxSeconds: 20)
        /// The quick reads before and after an action that judge whether anything changed.
        static let verification = Budget(maxNodes: 1200, maxSeconds: 4)
    }

    // MARK: - Attribute helpers

    /// One attribute, or nil when the control has no such value or did not answer.
    ///
    /// The system's own names for attributes (`kAXPositionAttribute` and the rest) come over from
    /// the SDK as `String`: each is cast where it is passed here, which reads the same should a
    /// version of the SDK bring one over as `CFString`.
    static func attribute(_ element: AXUIElement, _ name: CFString) -> AnyObject? {
        var raw: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(element, name, &raw)
        return error == .success ? raw : nil
    }

    /// Several attributes in one round trip; nil for each the control did not answer.
    static func attributes(_ element: AXUIElement, _ names: [CFString]) -> [AnyObject?]? {
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &raw) == .success,
              let values = raw as? [AnyObject]
        else { return nil }
        var out: [AnyObject?] = []
        out.reserveCapacity(values.count)
        for value in values {
            // An attribute that failed comes back as an AXValue holding the AXError.
            if CFGetTypeID(value) == AXValueGetTypeID() {
                let axValue = value as! AXValue
                if AXValueGetType(axValue) == .axError { out.append(nil); continue }
            }
            out.append(value)
        }
        return out
    }

    /// The accessibility element in a value, nil when it is anything else.
    static func element(_ value: AnyObject?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    static func actionNames(_ element: AXUIElement) -> [String] {
        var raw: CFArray?
        guard AXUIElementCopyActionNames(element, &raw) == .success, let names = raw as? [String] else { return [] }
        return names
    }

    /// The text of a value: a string, a rich text view's attributed string, or a number. A
    /// boolean is not text.
    static func string(_ value: AnyObject?) -> String? {
        guard let value else { return nil }
        if let string = value as? String { return string }
        if let attributed = value as? NSAttributedString { return attributed.string }
        if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() { return number.stringValue }
        return nil
    }

    static func point(_ value: AnyObject?) -> CGPoint? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
    }

    static func size(_ value: AnyObject?) -> CGSize? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
    }

    static func rect(of frame: CGRect) -> Rect {
        Rect(x: Double(frame.minX), y: Double(frame.minY), width: Double(frame.width), height: Double(frame.height))
    }

    static func frame(of element: AXUIElement) -> CGRect? {
        guard let origin = point(attribute(element, kAXPositionAttribute as CFString)),
              let extent = size(attribute(element, kAXSizeAttribute as CFString)) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    static func appElement(pid: Int, timeout: Float = messagingTimeout) -> AXUIElement {
        let element = AXUIElementCreateApplication(pid_t(pid))
        _ = AXUIElementSetMessagingTimeout(element, timeout)
        return element
    }

    // MARK: - Apps and windows

    /// One window of an app, as the window server and the app's own tree both see it.
    struct WindowRecord {
        let windowId: Int
        /// Nil when the app's accessibility tree did not list it, so its controls cannot be read.
        let element: AXUIElement?
        let title: String?
        /// On the screen, in points with the top-left corner as origin.
        let bounds: Rect
        let minimized: Bool
        /// False for a window on another desktop, in native full screen on its own, or of a
        /// hidden app. A minimized window is still on its desktop.
        let onCurrentSpace: Bool
        let isFocused: Bool
        let isMain: Bool

        /// Whether its controls can be read and a picture taken of it.
        var isUsable: Bool { element != nil && !minimized && onCurrentSpace }
    }

    /// Every normal window of the app, focused first, then main, then the rest by size.
    ///
    /// The list starts from the window server, which sees every window whether or not the app
    /// answers accessibility, and each window is matched to its accessibility element by window
    /// id: the element is what carries the controls, and the app is what says whether a window
    /// is minimized. With accessibility the app's own list is merged in too, so a window the
    /// window server leaves out (a hidden app's) is still found.
    static func windows(of app: NSRunningApplication) -> [WindowRecord] {
        let pid = Int(app.processIdentifier)
        var records: [Int: WindowRecord] = [:]
        for entry in windowServerEntries(pid: pid) {
            records[entry.id] = WindowRecord(
                windowId: entry.id, element: nil, title: entry.title, bounds: entry.bounds,
                minimized: false, onCurrentSpace: entry.onScreen, isFocused: false, isMain: false
            )
        }
        guard AXIsProcessTrusted() else { return sorted(Array(records.values)) }

        let appElement = appElement(pid: pid)
        let focusedId = element(attribute(appElement, kAXFocusedWindowAttribute as CFString)).flatMap(windowID(of:))
        let mainId = element(attribute(appElement, kAXMainWindowAttribute as CFString)).flatMap(windowID(of:))
        guard let listed = attribute(appElement, kAXWindowsAttribute as CFString) as? [AXUIElement] else {
            return sorted(Array(records.values))
        }
        for window in listed {
            _ = AXUIElementSetMessagingTimeout(window, messagingTimeout)
            guard let id = windowID(of: window) else { continue }
            let minimized = (attribute(window, kAXMinimizedAttribute as CFString) as? Bool) ?? false
            let title = string(attribute(window, kAXTitleAttribute as CFString))
            if let known = records[id] {
                records[id] = WindowRecord(
                    windowId: id, element: window, title: title ?? known.title, bounds: known.bounds,
                    minimized: minimized, onCurrentSpace: known.onCurrentSpace || minimized,
                    isFocused: id == focusedId, isMain: id == mainId
                )
            } else if let frame = frame(of: window) {
                records[id] = WindowRecord(
                    windowId: id, element: window, title: title, bounds: rect(of: frame),
                    minimized: minimized, onCurrentSpace: false, isFocused: id == focusedId, isMain: id == mainId
                )
            }
        }
        return sorted(Array(records.values))
    }

    private struct WindowServerEntry {
        let id: Int
        let title: String?
        let bounds: Rect
        let onScreen: Bool
    }

    /// Normal-layer windows of the process that are big enough to be a window, are not a tooltip,
    /// can be seen and can be read by another app.
    private static func windowServerEntries(pid: Int) -> [WindowServerEntry] {
        let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return [] }
        var out: [WindowServerEntry] = []
        for info in list {
            // A window the app keeps fully transparent, or keeps other apps from reading, is not
            // one to look at or act in. A key the window server left out drops nothing.
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
            let sharing = (info[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 1
            guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.intValue == pid,
                  (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  alpha > 0.01, sharing != 0,
                  let number = info[kCGWindowNumber as String] as? NSNumber,
                  let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary),
                  bounds.width >= 40, bounds.height >= 40
            else { continue }
            out.append(WindowServerEntry(
                id: Int(number.uint32Value), title: info[kCGWindowName as String] as? String,
                bounds: rect(of: bounds), onScreen: (info[kCGWindowIsOnscreen as String] as? Bool) ?? false
            ))
        }
        return out
    }

    private static func sorted(_ records: [WindowRecord]) -> [WindowRecord] {
        records.sorted { lhs, rhs in
            if lhs.isFocused != rhs.isFocused { return lhs.isFocused }
            if lhs.isMain != rhs.isMain { return lhs.isMain }
            if lhs.isUsable != rhs.isUsable { return lhs.isUsable }
            return lhs.bounds.area > rhs.bounds.area
        }
    }

    /// The window server's id of an accessibility window element.
    ///
    /// The public API has no way to get it, and both the window server's list and ScreenCaptureKit
    /// key by it. `_AXUIElementGetWindow` is what the system's own tools use; it is looked up at
    /// run time, so a macOS without the symbol only loses window matching instead of failing to
    /// start. Apps that leave it out sometimes publish `AXWindowNumber` instead.
    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    private static let getWindow: GetWindow? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
        return unsafeBitCast(symbol, to: GetWindow.self)
    }()

    static func windowID(of element: AXUIElement) -> Int? {
        if let getWindow {
            var id: CGWindowID = 0
            if getWindow(element, &id) == .success, id != 0 { return Int(id) }
        }
        // A flag would read as the number 1, hence the type check.
        if let number = attribute(element, "AXWindowNumber" as CFString) as? NSNumber,
           CFGetTypeID(number) != CFBooleanGetTypeID(), number.uint32Value != 0 {
            return Int(number.uint32Value)
        }
        return nil
    }

    // MARK: - Walking the tree

    /// One control as it was read, before it gets a number and a coordinate space.
    struct RawElement {
        let element: AXUIElement
        let pid: Int
        let windowId: Int?
        let role: String
        let subrole: String?
        let identifier: String?
        let title: String?
        /// Nil for a password field, whose value is never read.
        let value: String?
        let description: String?
        let enabled: Bool
        let focused: Bool
        let selected: Bool?
        /// On the screen, in points.
        let frame: Rect?
        let actions: [String]
        let childrenCount: Int
        let isSecure: Bool

        var key: ElementStore<AXUIElement>.Key {
            ElementStore<AXUIElement>.Key(pid: pid, windowId: windowId, role: role, subrole: subrole, identifier: identifier)
        }
    }

    struct WalkResult {
        /// In tree order, as the model reads them.
        let elements: [RawElement]
        /// Every node visited, controls or not.
        let visited: Int
        /// False when the budget ran out before the whole window was read.
        let complete: Bool

        /// A digest of the controls as read, for judging an action.
        var fingerprint: String {
            SnapshotText.fingerprint(elements.map { raw in
                SnapshotElement(
                    ref: "", role: raw.role, subrole: raw.subrole, title: raw.title, value: raw.value,
                    description: raw.description, enabled: raw.enabled, focused: raw.focused,
                    selected: raw.selected, frame: raw.frame, actions: raw.actions, childrenCount: raw.childrenCount
                )
            })
        }
    }

    private static let headerAttributes: [CFString] = [kAXRoleAttribute as CFString, kAXSubroleAttribute as CFString, kAXChildrenAttribute as CFString]
    /// In this order, with the value at `valueSlot`: the no-value read keeps every slot aligned by
    /// asking for the role twice, so a password field's value is never fetched at all.
    private static let valueSlot = 2
    private static let detailAttributes: [CFString] = [
        kAXIdentifierAttribute as CFString, kAXTitleAttribute as CFString, kAXValueAttribute as CFString, kAXDescriptionAttribute as CFString,
        kAXEnabledAttribute as CFString, kAXFocusedAttribute as CFString, kAXSelectedAttribute as CFString, kAXPositionAttribute as CFString, kAXSizeAttribute as CFString,
    ]
    private static let detailWithoutValue: [CFString] = [
        kAXIdentifierAttribute as CFString, kAXTitleAttribute as CFString, kAXRoleAttribute as CFString, kAXDescriptionAttribute as CFString,
        kAXEnabledAttribute as CFString, kAXFocusedAttribute as CFString, kAXSelectedAttribute as CFString, kAXPositionAttribute as CFString, kAXSizeAttribute as CFString,
    ]

    /// Roles that count as something the model can act on even without an action of their own.
    /// A search field is a text field with its own subrole, so the text field role covers it.
    private static let interactiveRoles: Set<String> = [
        kAXButtonRole as String, kAXCheckBoxRole as String, kAXRadioButtonRole as String, kAXPopUpButtonRole as String,
        kAXMenuButtonRole as String, kAXMenuItemRole as String, "AXTab", "AXLink", kAXTextFieldRole as String,
        kAXTextAreaRole as String, kAXComboBoxRole as String, kAXSliderRole as String, kAXIncrementorRole as String,
        kAXDisclosureTriangleRole as String, kAXRowRole as String,
    ]

    /// Reads the controls under `root` (a window) to `depth` levels, within a budget of nodes
    /// and time. `interactiveOnly` leaves out the groups and containers that carry nothing the
    /// model could act on.
    static func walk(root: AXUIElement, pid: Int, windowId: Int?, depth: Int, interactiveOnly: Bool, budget: Budget) -> WalkResult {
        let deadline = Date().addingTimeInterval(budget.maxSeconds)
        var out: [RawElement] = []
        var visited = 0
        var complete = true
        var stack: [(element: AXUIElement, level: Int)] = [(root, 0)]
        while let (element, level) = stack.popLast() {
            if visited >= budget.maxNodes || Date() > deadline { complete = false; break }
            visited += 1
            _ = AXUIElementSetMessagingTimeout(element, messagingTimeout)
            guard let header = attributes(element, headerAttributes), header.count == 3,
                  let role = header[0] as? String else { continue }
            let subrole = header[1] as? String
            let children = (header[2] as? [AXUIElement]) ?? []
            let actions = actionNames(element)
            let interactive = !actions.isEmpty || interactiveRoles.contains(role)

            if interactive || !interactiveOnly {
                let secure = isSecure(role: role, subrole: subrole)
                let detail = attributes(element, secure ? detailWithoutValue : detailAttributes)
                out.append(RawElement(
                    element: element, pid: pid, windowId: windowId, role: role, subrole: subrole,
                    identifier: string(detail?[0]), title: string(detail?[1]),
                    value: secure ? nil : string(detail?[valueSlot]),
                    description: string(detail?[3]),
                    enabled: (detail?[4] as? Bool) ?? true,
                    focused: (detail?[5] as? Bool) ?? false,
                    selected: detail?[6] as? Bool,
                    frame: frame(ofPosition: detail?[7], size: detail?[8]),
                    actions: actions, childrenCount: children.count, isSecure: secure
                ))
            }
            if level < depth {
                for child in children.reversed() { stack.append((child, level + 1)) }
            }
        }
        return WalkResult(elements: out, visited: visited, complete: complete)
    }

    private static func isSecure(role: String, subrole: String?) -> Bool {
        role == (kAXTextFieldRole as String) && subrole == (kAXSecureTextFieldSubrole as String)
    }

    private static func frame(ofPosition position: AnyObject?, size value: AnyObject?) -> Rect? {
        guard let origin = point(position), let extent = size(value) else { return nil }
        return Rect(x: Double(origin.x), y: Double(origin.y), width: Double(extent.width), height: Double(extent.height))
    }
}

/// The two switches that make Electron and Chromium apps publish their full accessibility tree.
///
/// Those apps ship a reduced tree until `AXEnhancedUserInterface` or `AXManualAccessibility` is
/// set, and they set it only while an assistive technology is asking. Both switches are recorded
/// the first time this helper touches an app and turned on for the moments it reads the tree; when
/// the last read of that app ends, only what this helper itself turned on is turned off again. A
/// switch VoiceOver or another tool left on is not touched.
final class AXToggles {
    static let enhancedUserInterface = "AXEnhancedUserInterface"
    static let manualAccessibility = "AXManualAccessibility"
    /// The messaging timeout for the switch reads and writes, which run under the lock: they
    /// normally take a few milliseconds, and an app that hangs can hold the lock for no longer
    /// than this per call. Only readers of the same app contend for it.
    private static let switchTimeout: Float = 0.3

    private struct State {
        /// The value to write back; nil for a switch this helper did not change.
        var enhanced: Bool?
        var manual: Bool?
        var depth = 0
    }

    private let lock = NSLock()
    private var states: [Int: State] = [:]

    /// Turns the switches on for one read. Reads nest; the switches go back when the last ends.
    func begin(pid: Int) {
        lock.lock()
        defer { lock.unlock() }
        let appElement = AX.appElement(pid: pid, timeout: Self.switchTimeout)
        var state = states[pid] ?? State(enhanced: nil, manual: nil, depth: 0)
        if state.depth == 0 {
            state.enhanced = original(appElement, Self.enhancedUserInterface)
            state.manual = original(appElement, Self.manualAccessibility)
        }
        state.depth += 1
        states[pid] = state
        assertOn(appElement, state)
    }

    /// Says the switches again to an app being read once more, without nesting another `begin`.
    /// Some Chromium builds reset them on their own between two reads.
    func reassert(pid: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard let state = states[pid], state.depth > 0 else { return }
        assertOn(AX.appElement(pid: pid, timeout: Self.switchTimeout), state)
    }

    func end(pid: Int) {
        lock.lock()
        let appElement = AX.appElement(pid: pid, timeout: Self.switchTimeout)
        var state = states[pid] ?? State(enhanced: nil, manual: nil, depth: 0)
        state.depth -= 1
        if state.depth > 0 {
            states[pid] = state
            lock.unlock()
            return
        }
        states[pid] = nil
        lock.unlock()
        restore(appElement, state)
    }

    /// Puts every switch back: on shutdown, and on the exit a wedged capture forces.
    func restoreAll() {
        lock.lock()
        let held = states
        states.removeAll()
        lock.unlock()
        for (pid, state) in held {
            restore(AX.appElement(pid: pid, timeout: Self.switchTimeout), state)
        }
    }

    /// Nil when the switch is not this helper's to set: the app does not take writes to it, or it
    /// is already on for someone else.
    private func original(_ appElement: AXUIElement, _ name: String) -> Bool? {
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(appElement, name as CFString, &settable) == .success, settable.boolValue else {
            return nil
        }
        if (AX.attribute(appElement, name as CFString) as? Bool) == true { return nil }
        return false
    }

    private func assertOn(_ appElement: AXUIElement, _ state: State) {
        // Chromium applies the switch but answers "not implemented": the result says nothing.
        if state.enhanced != nil {
            _ = AXUIElementSetAttributeValue(appElement, Self.enhancedUserInterface as CFString, kCFBooleanTrue)
        }
        if state.manual != nil {
            _ = AXUIElementSetAttributeValue(appElement, Self.manualAccessibility as CFString, kCFBooleanTrue)
        }
    }

    private func restore(_ appElement: AXUIElement, _ state: State) {
        if let enhanced = state.enhanced {
            _ = AXUIElementSetAttributeValue(appElement, Self.enhancedUserInterface as CFString, enhanced ? kCFBooleanTrue : kCFBooleanFalse)
        }
        if let manual = state.manual {
            _ = AXUIElementSetAttributeValue(appElement, Self.manualAccessibility as CFString, manual ? kCFBooleanTrue : kCFBooleanFalse)
        }
    }
}
