import Foundation

/// The hard rules the helper keeps whatever the host asks for: the apps nobody may operate
/// through Yuki, the key combinations nobody may press through it, and the parsing that decides
/// whether a requested shortcut is one of them or is on an app's menu bar.
public enum BlockedTargets {
    public static let helperBundleId = "dev.yuki.computer-use"
    /// Yuki itself: its window holds the cards that approve an app and the settings that loosen
    /// these rules, and the proof code that guards them is text on that window.
    public static let yukiBundleId = "dev.yuki.client"

    /// Bundle ids, lowercased, matched exactly.
    ///
    /// An agent clicking in these can only do harm or act on a person's behalf where a person has
    /// to decide: the privacy settings that gate the helper itself, the login window, the prompts
    /// that ask for a password, the places a password manager keeps its vault, and the desktop's
    /// own furniture, which an agent rearranging it does not help anyone. Exact ids rather than
    /// prefixes: a third-party app with "settings" in its id is not System Settings.
    ///
    /// The host keeps this same list in `apps/host/src/computer/blocked.ts`, and refuses there
    /// before asking the helper; a test of the host's reads this literal and holds it to that copy.
    public static let bundleIds: Set<String> = [
        // System Settings and its panes.
        "com.apple.systempreferences",
        "com.apple.preference.general",
        "com.apple.systempreferences.extension",
        // The lock screen and the login window.
        "com.apple.loginwindow",
        // Authorisation and keychain prompts, and the system's own alert panels.
        "com.apple.securityagent",
        "com.apple.localauthentication.uiagent",
        "com.apple.coreauthui",
        "com.apple.passphraseagent",
        "com.apple.passwordbreachagent",
        "com.apple.usernotificationcenter",
        "com.apple.security.keychain-circle-notification",
        "com.apple.accessibility.universalaccessauthwarn",
        "com.apple.universalaccessauthwarn",
        "com.apple.tcc.authorizationpromptservice",
        "com.apple.tccd",
        // Password managers.
        "com.apple.passwords",
        "com.apple.keychainaccess",
        "com.1password.1password",
        "com.1password.safari",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.bitwarden.desktop",
        "com.lastpass.lastpass",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane",
        "org.keepassxc.keepassxc",
        "me.proton.pass.electron",
        "me.proton.pass.catalyst",
        "com.nordsec.nordpass",
        "in.sinew.enpass-desktop",
        // The desktop's own furniture: Launchpad up to macOS 15, Apps from macOS 26.
        "com.apple.windowserver",
        "com.apple.dock",
        "com.apple.launchpad",
        "com.apple.apps",
        "com.apple.notificationcenterui",
        "com.apple.controlcenter",
        "com.apple.spotlight",
        // The screen saver: the engine, and the older home.
        "com.apple.screensaver.engine",
        "com.apple.screensaverengine",
        "com.apple.screensaver",
        // Yuki and the helper itself.
        yukiBundleId,
        helperBundleId,
    ]

    /// Nil is not forbidden: an app without a bundle id is judged by the host's approval, which
    /// it cannot pass either.
    public static func isForbidden(bundleId: String?) -> Bool {
        guard let bundleId else { return false }
        return bundleIds.contains(bundleId.lowercased())
    }

    /// Keys that are the machine's, not an app's: the host's list and this one are the same.
    public static let machineKeys: Set<String> = [
        "power", "eject", "sleep", "suspend", "hibernate", "reboot", "shutdown", "restart",
        "logoff", "logout", "lock",
    ]

    /// Quitting, logging out, locking, forcing an app to quit and powering off. These are the
    /// shortcuts a person uses to end a session or throw work away, and an app's own menu carries
    /// some of them (Quit above all), so they are refused before the menu is looked at.
    public static func isDangerousCombo(_ combo: KeyCombo) -> Bool {
        if machineKeys.contains(combo.key) {
            return true
        }
        if combo.key == "q", combo.command {
            return true
        }
        if combo.key == "escape", combo.command, combo.option {
            return true
        }
        return false
    }
}

/// A key with its modifiers, in the shape a person would name it.
public struct KeyCombo: Equatable {
    public var command = false
    public var control = false
    public var option = false
    public var shift = false
    public var function = false
    /// Canonical key name: one character, or `return`, `escape`, `up`, `f5`, …
    public var key = ""

    public init(command: Bool = false, control: Bool = false, option: Bool = false, shift: Bool = false,
                function: Bool = false, key: String) {
        self.command = command
        self.control = control
        self.option = option
        self.shift = shift
        self.function = function
        self.key = key
    }

    /// Whether a menu item's shortcut is this combination. Menu shortcuts never carry `fn`.
    public func matches(_ other: KeyCombo) -> Bool {
        !function && !other.function && key == other.key && command == other.command
            && control == other.control && option == other.option && shift == other.shift
    }

    /// `cmd+shift+s`, as given to the model and the journal.
    public var description: String {
        var parts: [String] = []
        if command { parts.append("cmd") }
        if control { parts.append("ctrl") }
        if option { parts.append("opt") }
        if shift { parts.append("shift") }
        if function { parts.append("fn") }
        parts.append(key)
        return parts.joined(separator: "+")
    }
}

/// Reads xdotool-style combinations: modifiers joined with `+`, the key last.
public enum ComboParser {
    public static func parse(_ text: String) throws -> KeyCombo {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw invalid("a combo is required") }
        let tokens = trimmed.split(separator: "+", omittingEmptySubsequences: false)
        var combo = KeyCombo(key: "")
        for token in tokens {
            let part = token.trimmingCharacters(in: .whitespaces).lowercased()
            if let modifier = modifier(part) {
                setModifier(&combo, modifier)
            } else if let key = keyName(part) {
                guard combo.key.isEmpty else { throw invalid("\"\(text)\" names two keys") }
                combo.key = key
            } else {
                throw invalid("\"\(part)\" is not a key Yuki knows")
            }
        }
        guard !combo.key.isEmpty else { throw invalid("\"\(text)\" has no key, only modifiers") }
        return combo
    }

    /// The combination a menu item's `AXMenuItemCmd*` attributes describe, or nil when the item
    /// has no shortcut.
    ///
    /// `AXMenuItemCmdModifiers` is a mask over the Menu Manager's flags: bit 0 shift, bit 1 option,
    /// bit 2 control, and bit 3 set means Command is *not* part of it. A mask of 0 is Command
    /// alone. The key is the character when the item has one to type, else the virtual key.
    public static func fromMenu(cmdChar: String?, cmdVirtualKey: Int?, cmdModifiers: Int) -> KeyCombo? {
        var combo = KeyCombo(key: "")
        combo.shift = cmdModifiers & 0x1 != 0
        combo.option = cmdModifiers & 0x2 != 0
        combo.control = cmdModifiers & 0x4 != 0
        combo.command = cmdModifiers & 0x8 == 0
        // Return, the arrows, Escape and the function keys are reported as a control character or
        // a function-key code point, which no request can name; they are read by virtual key.
        if let character = cmdChar.flatMap(typeable), let key = keyName(character.lowercased()) {
            combo.key = key
        } else if let cmdVirtualKey, let key = virtualKeyName(cmdVirtualKey) {
            combo.key = key
        } else {
            return nil
        }
        return combo
    }

    /// The character of a menu shortcut when it is one a person could type. Nil for a control
    /// character (Return is `\r`, Escape is `\u{1B}`) and for the function keys, which the menu
    /// reports in Unicode's private-use area (U+F700 to U+F8FF).
    static func typeable(_ character: String) -> String? {
        guard character.unicodeScalars.count == 1, let scalar = character.unicodeScalars.first else { return nil }
        if CharacterSet.controlCharacters.contains(scalar) || (0xF700...0xF8FF).contains(scalar.value) { return nil }
        return character
    }

    /// Virtual key codes for the keys that have no character, as the menu reports them.
    static func virtualKeyName(_ code: Int) -> String? {
        switch code {
        case 0x24: return "return"
        case 0x30: return "tab"
        case 0x31: return "space"
        case 0x33: return "backspace"
        case 0x75: return "delete"
        case 0x35: return "escape"
        case 0x7B: return "left"
        case 0x7C: return "right"
        case 0x7D: return "down"
        case 0x7E: return "up"
        case 0x73: return "home"
        case 0x77: return "end"
        case 0x74: return "pageup"
        case 0x79: return "pagedown"
        case 0x7A: return "f1"
        case 0x78: return "f2"
        case 0x63: return "f3"
        case 0x76: return "f4"
        case 0x60: return "f5"
        case 0x61: return "f6"
        case 0x62: return "f7"
        case 0x64: return "f8"
        case 0x65: return "f9"
        case 0x6D: return "f10"
        case 0x67: return "f11"
        case 0x6F: return "f12"
        default: return nil
        }
    }

    private enum Modifier { case command, control, option, shift, function }

    private static func modifier(_ part: String) -> Modifier? {
        switch part {
        case "cmd", "command", "meta", "super": return .command
        case "ctrl", "control": return .control
        case "opt", "option", "alt": return .option
        case "shift": return .shift
        case "fn", "function": return .function
        default: return nil
        }
    }

    private static func setModifier(_ combo: inout KeyCombo, _ modifier: Modifier) {
        switch modifier {
        case .command: combo.command = true
        case .control: combo.control = true
        case .option: combo.option = true
        case .shift: combo.shift = true
        case .function: combo.function = true
        }
    }

    /// The canonical name of a key as xdotool spells it, whatever its case or alias.
    static func keyName(_ part: String) -> String? {
        if part.isEmpty { return nil }
        if part.count == 1 {
            let character = part.lowercased()
            return character == " " ? "space" : character
        }
        switch part.replacingOccurrences(of: "-", with: "_") {
        case "return", "enter", "cr": return "return"
        case "tab": return "tab"
        case "space", "spacebar": return "space"
        case "backspace", "bs": return "backspace"
        case "delete", "del", "forwarddelete", "forward_delete": return "delete"
        case "escape", "esc": return "escape"
        case "left", "leftarrow": return "left"
        case "right", "rightarrow": return "right"
        case "up", "uparrow": return "up"
        case "down", "downarrow": return "down"
        case "home": return "home"
        case "end": return "end"
        case "pageup", "page_up", "prior", "pgup": return "pageup"
        case "pagedown", "page_down", "next", "pgdn": return "pagedown"
        case "insert", "ins": return "insert"
        // The machine's own keys, which a request may name only to be refused with `key_blocked`.
        case "power": return "power"
        case "sleep": return "sleep"
        case "suspend": return "suspend"
        case "hibernate": return "hibernate"
        case "reboot": return "reboot"
        case "shutdown": return "shutdown"
        case "restart": return "restart"
        case "logoff": return "logoff"
        case "logout": return "logout"
        case "lock": return "lock"
        case "eject": return "eject"
        case "plus": return "+"
        case "minus": return "-"
        case "equal": return "="
        case "comma": return ","
        case "period": return "."
        case "slash": return "/"
        case "backslash": return "\\"
        case "semicolon": return ";"
        case "apostrophe", "quote": return "'"
        case "grave", "graveaccent": return "`"
        case "bracketleft": return "["
        case "bracketright": return "]"
        default:
            if part.hasPrefix("f"), let number = Int(part.dropFirst()), (1...24).contains(number) {
                return "f\(number)"
            }
            return nil
        }
    }

    private static func invalid(_ detail: String) -> WireError {
        .invalidArgs("combo: \(detail)")
    }
}
