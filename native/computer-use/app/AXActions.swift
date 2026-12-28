import ApplicationServices
import CoreGraphics
import Foundation

/// Acting on a control through its own accessibility actions: pressing, writing a value, a
/// menu item's shortcut, page scrolling. Nothing here synthesises a mouse or key event, which is
/// what keeps the target app in the background and the person's keyboard and pointer untouched.
enum AXActions {
    /// The roles `type` may write to (a search field is a text field with its own subrole, so
    /// the text field role covers it). `set` writes any single value to any control.
    private static let textInputRoles: Set<String> = [
        kAXTextFieldRole as String, kAXTextAreaRole as String, kAXComboBoxRole as String,
    ]

    /// The actions a click tries, in order.
    private static let pressActions: [String] = [kAXPressAction as String, kAXPickAction as String, kAXConfirmAction as String]

    /// How long an action waits for the window to change before it is judged a no-op.
    static let settleBudget: TimeInterval = 0.6
    private static let pollInterval: TimeInterval = 0.1
    /// How long an action waits for the app to take it. Longer than a read's: a read that comes
    /// back late is stale information, an action that comes back late still happened, and the
    /// caller must not be told it failed while it is on its way.
    static let actionTimeout: Float = 3

    // MARK: - Before acting

    /// What a control answers when asked who it is now. Only the system saying the element is
    /// invalid means it is gone; an app that is slow to answer, or a control without a role, is
    /// alive as far as can be told, and the action on it will say what really happened.
    static func probe(_ element: AXUIElement) -> (alive: Bool, role: String?) {
        var raw: CFTypeRef?
        _ = AXUIElementSetMessagingTimeout(element, actionTimeout)
        switch AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &raw) {
        case .success:
            return (true, raw as? String)
        case .invalidUIElement:
            return (false, nil)
        default:
            return (true, nil)
        }
    }

    static func isSecure(_ element: AXUIElement) -> Bool {
        let subrole = AX.attribute(element, kAXSubroleAttribute as CFString) as? String
        return subrole == (kAXSecureTextFieldSubrole as String)
    }

    static func isEnabled(_ element: AXUIElement) -> Bool {
        (AX.attribute(element, kAXEnabledAttribute as CFString) as? Bool) ?? true
    }

    /// A disabled control is not pressed: the app has said it does nothing now, and pressing it
    /// anyway is how a greyed-out "Delete" gets its moment.
    static func requireEnabled(_ element: AXUIElement) throws {
        guard isEnabled(element) else {
            throw WireError(
                code: .actionUnsupported, message: "The control is disabled; Yuki does not press disabled controls.",
                hint: "It becomes pressable when the app enables it."
            )
        }
    }

    static func role(of element: AXUIElement) -> String? {
        AX.attribute(element, kAXRoleAttribute as CFString) as? String
    }

    /// The value as text, for the read-back that judges a write.
    static func readValue(_ element: AXUIElement) -> String? {
        AX.string(AX.attribute(element, kAXValueAttribute as CFString))
    }

    // MARK: - Performing

    /// Maps an accessibility error to what it means for the caller.
    static func check(_ error: AXError, _ what: String) throws {
        switch error {
        case .success:
            return
        case .invalidUIElement:
            throw WireError(code: .refStale, message: "The control went away while \(what).")
        case .actionUnsupported, .attributeUnsupported:
            throw WireError(code: .actionUnsupported, message: "The control does not allow \(what).")
        case .illegalArgument:
            throw WireError(code: .actionUnsupported, message: "The app refused \(what): the value was not of a kind it takes.")
        case .apiDisabled:
            throw permissionMissing
        case .cannotComplete:
            throw WireError(code: .internal, message: "The app did not answer while \(what); it may be busy. The action may or may not have happened.")
        default:
            throw WireError(code: .internal, message: "Accessibility error \(error.rawValue) while \(what).")
        }
    }

    static let permissionMissing = WireError(
        code: .permissionMissing, message: "Yuki Computer Use has no Accessibility permission.",
        hint: "System Settings › Privacy & Security › Accessibility."
    )

    static func perform(_ element: AXUIElement, _ action: String) throws {
        _ = AXUIElementSetMessagingTimeout(element, actionTimeout)
        try check(AXUIElementPerformAction(element, action as CFString), "pressing \(action)")
    }

    /// The first of the press actions the control offers: what a click uses.
    static func pressAction(for element: AXUIElement) -> String? {
        let names = AX.actionNames(element)
        for action in pressActions where names.contains(action) {
            return action
        }
        return nil
    }

    /// How the README names an accessibility press action.
    static func shortName(_ action: String) -> String {
        let names = ["AXPress": "press", "AXPick": "pick", "AXConfirm": "confirm"]
        return names[action] ?? action
    }

    /// Whether `type` may write here: a text input, and not a password field.
    static func requireTextInput(_ element: AXUIElement) throws {
        let current = role(of: element)
        guard let current, textInputRoles.contains(current) else {
            throw WireError(
                code: .actionUnsupported,
                message: "type and set need a text input; this control is \(current ?? "of no known kind")."
            )
        }
        if isSecure(element) { throw secureField }
    }

    static let secureField = WireError(
        code: .secureField, message: "This control is a password field: Yuki neither reads nor writes those.",
        hint: "A person types passwords themselves."
    )

    /// Writes text into a text input by setting its value, never by typing keys: a background
    /// click does not make a control the app's key responder, and keystrokes after it are lost.
    ///
    /// `replace` writes the whole value. Otherwise the text goes into the current selection when
    /// the control takes that, and failing that it is appended to the value that is there.
    static func type(into element: AXUIElement, text: String, replace: Bool) throws -> TypeResult {
        try requireTextInput(element)
        _ = AXUIElementSetMessagingTimeout(element, actionTimeout)
        if replace {
            let before = readValue(element)
            try check(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFTypeRef), "setting the value")
            return TypeResult(typed: text.count, method: TypeResult.methodValue, verification: verifiedWrite(element, before: before))
        }
        var settable = DarwinBoolean(false)
        if AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &settable) == .success, settable.boolValue {
            let before = readValue(element)
            if AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success {
                return TypeResult(typed: text.count, method: TypeResult.methodSelectedText, verification: verifiedWrite(element, before: before))
            }
        }
        guard let existing = readValue(element) else {
            throw WireError(code: .actionUnsupported, message: "The control's current text could not be read, so nothing was appended to it.")
        }
        try check(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, (existing + text) as CFTypeRef), "setting the value")
        return TypeResult(typed: text.count, method: TypeResult.methodValue, verification: verifiedWrite(element, before: existing))
    }

    /// Writes any single value (a string, a number, a flag) as the control's value.
    static func set(_ element: AXUIElement, value: JSONValue) throws -> TypeResult {
        _ = AXUIElementSetMessagingTimeout(element, actionTimeout)
        let before = readValue(element)
        let written: CFTypeRef
        switch value {
        case .string(let string): written = string as NSString
        case .int(let int): written = NSNumber(value: int)
        case .double(let double): written = NSNumber(value: double)
        case .bool(let bool): written = bool ? kCFBooleanTrue : kCFBooleanFalse
        case .null, .array, .object:
            throw WireError.invalidArgs("value must be a string, a number or a flag")
        }
        try check(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, written), "setting the value")
        let typed = AX.string(written)?.count ?? 0
        return TypeResult(typed: typed, method: TypeResult.methodValue, verification: verifiedWrite(element, before: before))
    }

    private static func verifiedWrite(_ element: AXUIElement, before: String?) -> Verification {
        Verification(VerificationRules.write(before: before, after: readValue(element)))
    }

    // MARK: - Verifying an action

    /// Reads a window's controls once, for the digest before an action. Nil when the window could
    /// not be read: that is "unverifiable", never "nothing changed".
    static func fingerprint(window: AXUIElement, pid: Int, toggles: AXToggles) -> String? {
        toggles.begin(pid: pid)
        defer { toggles.end(pid: pid) }
        let walk = AX.walk(root: window, pid: pid, windowId: nil, depth: StateParams.defaultDepth,
                           interactiveOnly: true, budget: .verification)
        return walk.complete ? walk.fingerprint : nil
    }

    /// After an action, reads the window again until it differs from `before` or the budget runs
    /// out, and says which it was.
    static func settle(before: String?, window: AXUIElement, pid: Int, toggles: AXToggles) -> Verification {
        Verification(VerificationRules.settle(before: before, budget: settleBudget, now: {
            ProcessInfo.processInfo.systemUptime
        }, pause: { remaining in
            Thread.sleep(forTimeInterval: min(pollInterval, remaining))
        }, read: {
            fingerprint(window: window, pid: pid, toggles: toggles)
        }))
    }

    // MARK: - Menu shortcuts

    /// One menu item with a keyboard shortcut.
    struct MenuEntry {
        /// Titles from the menu bar down: `["File", "Save"]`.
        let path: [String]
        let combo: KeyCombo
        let enabled: Bool
        let element: AXUIElement
    }

    /// Every shortcut on the app's menu bar, read without opening any menu. Pressing the item
    /// through accessibility is the only way a shortcut reaches a background app: a posted key
    /// chord is dropped for window-scoped commands, and making the window key would bring the app
    /// forward.
    static func menuShortcuts(pid: Int, limit: Int = 1500) -> [MenuEntry] {
        let appElement = AX.appElement(pid: pid)
        guard let menuBar = AX.element(AX.attribute(appElement, kAXMenuBarAttribute as CFString)) else { return [] }
        var out: [MenuEntry] = []
        var stack: [(element: AXUIElement, path: [String])] = [(menuBar, [])]
        var visited = 0
        // Items without a shortcut are walked past, so the node budget is several times the limit.
        while let (element, path) = stack.popLast() {
            if out.count >= limit || visited >= limit * 4 { break }
            visited += 1
            _ = AXUIElementSetMessagingTimeout(element, 0.3)
            let title = AX.string(AX.attribute(element, kAXTitleAttribute as CFString)) ?? ""
            let nextPath = title.isEmpty ? path : path + [title]
            let cmdChar = AX.string(AX.attribute(element, "AXMenuItemCmdChar" as CFString))
            let cmdVirtualKey = (AX.attribute(element, "AXMenuItemCmdVirtualKey" as CFString) as? NSNumber)?.intValue
            let cmdModifiers = (AX.attribute(element, "AXMenuItemCmdModifiers" as CFString) as? NSNumber)?.intValue ?? 0
            if let combo = ComboParser.fromMenu(cmdChar: cmdChar, cmdVirtualKey: cmdVirtualKey, cmdModifiers: cmdModifiers) {
                out.append(MenuEntry(path: nextPath, combo: combo, enabled: isEnabled(element), element: element))
            }
            if let children = AX.attribute(element, kAXChildrenAttribute as CFString) as? [AXUIElement] {
                for child in children.reversed() { stack.append((child, nextPath)) }
            }
        }
        return out
    }
}
