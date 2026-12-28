import XCTest
@testable import YukiComputerUseCore

final class BlockedTargetsTests: XCTestCase {
    // MARK: - The bundle list

    func testEveryCategoryOfTheReadmeIsForbidden() {
        for bundleId in [
            // System Settings.
            "com.apple.systempreferences",
            // The lock screen and the login window.
            "com.apple.loginwindow",
            // Authorisation and keychain prompts.
            "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent",
            "com.apple.security.Keychain-Circle-Notification",
            // Password managers.
            "com.apple.Passwords", "com.1password.1password", "com.bitwarden.desktop", "org.keepassxc.keepassxc",
            // The desktop's furniture.
            "com.apple.dock", "com.apple.launchpad", "com.apple.notificationcenterui", "com.apple.controlcenter",
            "com.apple.Spotlight",
            // The screen saver.
            "com.apple.ScreenSaver.Engine",
            // Yuki itself and the helper: nobody approves or loosens anything through them.
            BlockedTargets.yukiBundleId, "DEV.YUKI.CLIENT",
            BlockedTargets.helperBundleId,
        ] {
            XCTAssertTrue(BlockedTargets.isForbidden(bundleId: bundleId), bundleId)
        }
        // Stored lowercased, so a differently cased id from an app does not slip through.
        XCTAssertTrue(BlockedTargets.isForbidden(bundleId: "Com.Apple.SystemPreferences"))
        XCTAssertTrue(BlockedTargets.isForbidden(bundleId: "COM.APPLE.DOCK"))
    }

    func testOrdinaryAppsAndUnknownIdsAreNotForbidden() {
        for bundleId in ["com.apple.finder", "com.apple.Safari", "com.tinyspeck.slack", "com.microsoft.VSCode",
                         "com.example.settings", "dev.yuki.app", "com.apple.app"] {
            XCTAssertFalse(BlockedTargets.isForbidden(bundleId: bundleId), bundleId)
        }
        XCTAssertFalse(BlockedTargets.isForbidden(bundleId: nil))
        XCTAssertFalse(BlockedTargets.isForbidden(bundleId: ""))
    }

    // MARK: - Combo parsing

    func testParsesModifiersAndKeysInAnyCase() throws {
        func combo(_ text: String) throws -> KeyCombo { try ComboParser.parse(text) }
        XCTAssertEqual(try combo("cmd+s"), KeyCombo(command: true, key: "s"))
        XCTAssertEqual(try combo("CMD+S"), KeyCombo(command: true, key: "s"))
        XCTAssertEqual(try combo("Shift+A"), KeyCombo(shift: true, key: "a"))
        XCTAssertEqual(try combo(" ctrl + alt + delete "), KeyCombo(control: true, option: true, key: "delete"))
        XCTAssertEqual(try combo("ctrl+shift+t"), KeyCombo(control: true, shift: true, key: "t"))
        // The aliases the README names.
        for command in ["cmd", "command", "meta", "super"] {
            XCTAssertEqual(try combo("\(command)+s").command, true, command)
        }
        XCTAssertEqual(try combo("control+s").control, true)
        XCTAssertEqual(try combo("shift+s").shift, true)
        for option in ["opt", "option", "alt"] {
            XCTAssertEqual(try combo("\(option)+s").option, true, option)
        }
        XCTAssertEqual(try combo("fn+up").function, true)
        // A repeated modifier is one modifier.
        XCTAssertEqual(try combo("cmd+cmd+s"), KeyCombo(command: true, key: "s"))
    }

    func testParsesNamedKeysToOneSpelling() throws {
        func key(_ text: String) throws -> String { try ComboParser.parse(text).key }
        XCTAssertEqual(try key("Return"), "return")
        XCTAssertEqual(try key("enter"), "return")
        XCTAssertEqual(try key("Tab"), "tab")
        XCTAssertEqual(try key("space"), "space")
        XCTAssertEqual(try key("BackSpace"), "backspace")
        XCTAssertEqual(try key("Delete"), "delete")
        XCTAssertEqual(try key("Esc"), "escape")
        XCTAssertEqual(try key("cmd+Page_Up"), "pageup")
        XCTAssertEqual(try key("cmd+prior"), "pageup")
        XCTAssertEqual(try key("cmd+Page-Down"), "pagedown")
        XCTAssertEqual(try key("home"), "home")
        XCTAssertEqual(try key("end"), "end")
        XCTAssertEqual(try key("Left"), "left")
        XCTAssertEqual(try key("Down"), "down")
        XCTAssertEqual(try key("f5"), "f5")
        XCTAssertEqual(try key("F19"), "f19")
        XCTAssertEqual(try key("cmd+plus"), "+")
        XCTAssertEqual(try key("="), "=")
        XCTAssertEqual(try key("/"), "/")
        XCTAssertEqual(try key("7"), "7")
        // A character is the same key whether the model wrote it in upper or lower case.
        XCTAssertEqual(try key("cmd+S"), "s")
    }

    func testRefusesCombinationsThatAreNotOneKey() {
        assertThrows(.invalidArgs) { try ComboParser.parse("") }
        assertThrows(.invalidArgs) { try ComboParser.parse("   ") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd") }
        assertThrows(.invalidArgs) { try ComboParser.parse("ctrl+shift") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd+a+b") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd++s") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd+") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd+probablyakey") }
        assertThrows(.invalidArgs) { try ComboParser.parse("cmd+f99") }
    }

    func testDescribesItselfAsGiven() throws {
        XCTAssertEqual(try ComboParser.parse("shift+ctrl+alt+cmd+s").description, "cmd+ctrl+opt+shift+s")
        XCTAssertEqual(try ComboParser.parse("Return").description, "return")
    }

    // MARK: - The dangerous list

    func testQuitLogoutLockForceQuitAndPowerAreBlocked() throws {
        for text in ["cmd+q", "cmd+shift+q", "ctrl+cmd+q", "cmd+opt+shift+q", "cmd+opt+esc", "cmd+shift+opt+esc",
                     "ctrl+cmd+power", "power", "cmd+opt+power", "sleep", "cmd+fn+q"] {
            XCTAssertTrue(BlockedTargets.isDangerousCombo(try ComboParser.parse(text)), text)
        }
    }

    func testOrdinaryShortcutsAreNotBlocked() throws {
        for text in ["cmd+s", "cmd+shift+s", "cmd+w", "cmd+shift+n", "ctrl+a", "escape", "cmd+space", "q",
                     "cmd+a", "cmd+opt+h", "cmd+tab", "ctrl+cmd+f", "shift+q", "opt+esc", "ctrl+q", "cmd+delete"] {
            XCTAssertFalse(BlockedTargets.isDangerousCombo(try ComboParser.parse(text)), text)
        }
    }

    // MARK: - Menu items

    func testReadsAShortcutOffAMenuItem() {
        // The Menu Manager's flags: 0 is Command alone, 1 shift, 2 option, 4 control, 8 no Command.
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 0), KeyCombo(command: true, key: "s"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "S", cmdVirtualKey: nil, cmdModifiers: 1), KeyCombo(command: true, shift: true, key: "s"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 2), KeyCombo(command: true, option: true, key: "s"))
        // Control with Command, and control without it.
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 4), KeyCombo(command: true, control: true, key: "s"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 4 | 8), KeyCombo(control: true, key: "s"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: nil, cmdModifiers: 0), nil)
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "", cmdVirtualKey: nil, cmdModifiers: 0), nil)
    }

    func testReadsAShortcutThatHasOnlyAVirtualKey() {
        let ret = ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x24, cmdModifiers: 0)
        XCTAssertEqual(ret, KeyCombo(command: true, key: "return"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x75, cmdModifiers: 0)?.key, "delete")
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x7E, cmdModifiers: 1)?.key, "up")
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x6F, cmdModifiers: 0)?.key, "f12")
        XCTAssertNil(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x99, cmdModifiers: 0), "a key with no name is no match for anything")
    }

    // The bug this pins: the menu reports Return, the arrows, Escape and the function keys as a
    // control character or a function-key code point, and that character was taken as the key's
    // name. No request can spell it, so `cmd+return`, `cmd+up` and the like never matched a menu
    // item and always came back `suppressed`.
    func testReadsAShortcutWhoseKeyHasNoCharacterToType() throws {
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "\r", cmdVirtualKey: 0x24, cmdModifiers: 0), KeyCombo(command: true, key: "return"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "\u{F700}", cmdVirtualKey: 0x7E, cmdModifiers: 0), KeyCombo(command: true, key: "up"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "\u{1B}", cmdVirtualKey: 0x35, cmdModifiers: 8), KeyCombo(key: "escape"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "\u{F704}", cmdVirtualKey: 0x7A, cmdModifiers: 0)?.key, "f1")
        XCTAssertTrue(try ComboParser.parse("cmd+return").matches(ComboParser.fromMenu(cmdChar: "\r", cmdVirtualKey: 0x24, cmdModifiers: 0)!))
        XCTAssertTrue(try ComboParser.parse("cmd+up").matches(ComboParser.fromMenu(cmdChar: "\u{F700}", cmdVirtualKey: 0x7E, cmdModifiers: 0)!))
        // A control character with no virtual key behind it names no key at all.
        XCTAssertNil(ComboParser.fromMenu(cmdChar: "\r", cmdVirtualKey: nil, cmdModifiers: 0))
        XCTAssertNil(ComboParser.fromMenu(cmdChar: "\u{F700}", cmdVirtualKey: 0x99, cmdModifiers: 0))
        // A character a person could type is still read as itself.
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: 0x01, cmdModifiers: 0), KeyCombo(command: true, key: "s"))
        XCTAssertEqual(ComboParser.fromMenu(cmdChar: " ", cmdVirtualKey: 0x31, cmdModifiers: 0)?.key, "space")
    }

    func testTheMachinesOwnKeysAreNamedAndRefused() throws {
        // The README promises `key_blocked` for the machine's keys. A key the parser does not
        // know is `invalid_args`, which made the list so many words nothing could produce.
        XCTAssertEqual(BlockedTargets.machineKeys, ["power", "eject", "sleep", "suspend", "hibernate", "reboot", "shutdown", "restart", "logoff", "logout", "lock"])
        for key in BlockedTargets.machineKeys.sorted() {
            let combo = try ComboParser.parse("cmd+\(key)")
            XCTAssertEqual(combo.key, key)
            XCTAssertTrue(combo.command, key)
            XCTAssertTrue(BlockedTargets.isDangerousCombo(combo), key)
            // No menu item carries one, so nothing is pressed for it either.
            XCTAssertNil(ComboParser.fromMenu(cmdChar: key, cmdVirtualKey: nil, cmdModifiers: 0), key)
        }
    }

    func testMatchesARequestedComboAgainstMenuItems() throws {
        let save = try ComboParser.parse("cmd+s")
        let saveAs = try ComboParser.parse("cmd+shift+s")
        let item = ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 0)!
        let itemAs = ComboParser.fromMenu(cmdChar: "S", cmdVirtualKey: nil, cmdModifiers: 1)!
        XCTAssertTrue(save.matches(item))
        XCTAssertTrue(saveAs.matches(itemAs))
        XCTAssertFalse(save.matches(itemAs), "shift changes the item")
        XCTAssertFalse(saveAs.matches(item))
        // The character's case is not the model's to get wrong.
        XCTAssertTrue(try ComboParser.parse("cmd+shift+S").matches(itemAs))
        // A key with no character matches through its virtual key.
        XCTAssertTrue(try ComboParser.parse("cmd+return").matches(ComboParser.fromMenu(cmdChar: nil, cmdVirtualKey: 0x24, cmdModifiers: 0)!))
        XCTAssertFalse(try ComboParser.parse("cmd+enter").matches(item))
        // fn is not something a menu shortcut carries.
        XCTAssertFalse(try ComboParser.parse("fn+s").matches(item))
        XCTAssertFalse(try ComboParser.parse("cmd+s").matches(ComboParser.fromMenu(cmdChar: "s", cmdVirtualKey: nil, cmdModifiers: 4 | 8)!))
    }
}
