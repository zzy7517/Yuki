import ApplicationServices
import CoreGraphics
import Foundation

/// Whether this process sits in the interactive session the person is looking at, and whether
/// that session is behind the lock screen. Read fresh every time: the person can lock the Mac or
/// switch user while a request is on its way.
enum Session {
    /// Keys of the dictionary CoreGraphics keeps for the login session. Spelled out rather than
    /// by constant: the lock key has no public constant.
    static let onConsoleKey = "kCGSSessionOnConsoleKey"
    static let screenIsLockedKey = "CGSSessionScreenIsLocked"

    /// Nil when the process has no window-server session at all: over SSH, or as a daemon.
    static var dictionary: [String: Any]? {
        CGSessionCopyCurrentDictionary() as? [String: Any]
    }

    /// True only in the session on the physical console. False over SSH, from a launchd job, and
    /// when the person switched to another user.
    static var isConsole: Bool {
        guard let dictionary = dictionary else { return false }
        return (dictionary[onConsoleKey] as? NSNumber)?.boolValue ?? false
    }

    /// No dictionary is not a lock; it is "no session", which `isConsole` already says.
    static var isLocked: Bool {
        (dictionary?[screenIsLockedKey] as? NSNumber)?.boolValue ?? false
    }
}
