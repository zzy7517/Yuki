import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// The command line, as `native/computer-use/README.md` documents it:
/// `yuki-computer-use --socket <path> --token-file <path> [--data-dir <dir>] [--idle-seconds 600]`.
struct LaunchOptions {
    var socketPath = ""
    var tokenFile = ""
    var dataDir: URL?
    var idleSeconds: TimeInterval = 600
}

/// A command line that does not make sense, with the sentence to print.
struct UsageError: Error {
    let message: String

    init(_ message: String) {
        self.message = message
    }
}

enum Startup {
    static let usage = "usage: yuki-computer-use --socket <path> --token-file <path> [--data-dir <dir>] [--idle-seconds 600]"

    static func parse(_ arguments: [String]) throws -> LaunchOptions {
        var options = LaunchOptions()
        var index = 0
        func value(of flag: String) throws -> String {
            guard index + 1 < arguments.count else { throw UsageError("\(flag) needs a value") }
            index += 1
            return arguments[index]
        }
        while index < arguments.count {
            let flag = arguments[index]
            switch flag {
            case "--socket":
                options.socketPath = try value(of: flag)
            case "--token-file":
                options.tokenFile = try value(of: flag)
            case "--data-dir":
                options.dataDir = URL(fileURLWithPath: try value(of: flag), isDirectory: true)
            case "--idle-seconds":
                guard let seconds = TimeInterval(try value(of: flag)), seconds >= 0 else {
                    throw UsageError("--idle-seconds needs a number of seconds")
                }
                options.idleSeconds = seconds
            default:
                throw UsageError("unknown argument \(flag)\n\(usage)")
            }
            index += 1
        }
        guard !options.socketPath.isEmpty else { throw UsageError("--socket is required\n\(usage)") }
        guard !options.tokenFile.isEmpty else { throw UsageError("--token-file is required\n\(usage)") }
        return options
    }

    /// The token the host wrote, without its trailing newline. It never appears on the command
    /// line, where other processes could read it.
    static func readToken(atPath path: String) throws -> String {
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        guard let token = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty
        else { throw UsageError("the token file is empty or not UTF-8 text") }
        return token
    }

    /// Where the action journal lives when the host does not say.
    static func defaultDataDir() -> URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?.appendingPathComponent("Yuki Computer Use", isDirectory: true)
    }

    static func fail(_ message: String, code: Int32) -> Never {
        FileHandle.standardError.write(Data("yuki-computer-use: \(message)\n".utf8))
        exit(code)
    }
}

/// Routes AppKit's own quit (a Quit Apple event, logging out) through the daemon's shutdown, which
/// restores the accessibility switches it changed and removes the socket.
final class HelperDelegate: NSObject, NSApplicationDelegate {
    private let onQuit: () -> Void

    init(onQuit: @escaping () -> Void) {
        self.onQuit = onQuit
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        onQuit()
        return .terminateNow
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
}

// MARK: - Entry

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.contains("--help") || arguments.contains("-h") {
    print(Startup.usage)
    exit(0)
}
let options: LaunchOptions
do {
    options = try Startup.parse(arguments)
} catch let error as UsageError {
    Startup.fail(error.message, code: 2)
} catch {
    Startup.fail("\(error)", code: 2)
}

// The helper only works inside the interactive session the person is looking at. Over SSH, as a
// daemon, or with another user switched in, there is no window server to talk to and every
// accessibility and capture call would assert or hang: exit with the code the host reads as
// "unavailable".
guard Session.isConsole else {
    Startup.fail("this process is not in the console session, so it cannot reach the window server", code: 75)
}

let token: String
do {
    token = try Startup.readToken(atPath: options.tokenFile)
} catch {
    Startup.fail("could not read the token file: \(error)", code: 1)
}

// An AppKit application loop, so the window server's pings are answered. With the `.prohibited`
// policy the helper has no Dock icon, no window, and never becomes frontmost, whether or not it
// was started through its app bundle.
// A write to a connection the host already closed must fail, not end the helper. The system
// raises SIGPIPE for it, whose default kills the process without a shutdown: no restored
// accessibility switch, and no end line in the journal of an action in progress. A notification
// broadcast to a connection that just went is enough to meet it.
signal(SIGPIPE, SIG_IGN)

let application = NSApplication.shared
_ = application.setActivationPolicy(.prohibited)

let dataDir = options.dataDir ?? Startup.defaultDataDir()
guard let dataDir else {
    Startup.fail("could not find the Application Support directory", code: 1)
}
let daemon: Daemon
do {
    daemon = try Daemon(dataDir: dataDir, token: token, idleSeconds: options.idleSeconds)
    try daemon.start(socketPath: options.socketPath)
} catch {
    Startup.fail("\(error)", code: 1)
}
log("listening on \(options.socketPath)")

// SIGTERM and SIGINT end the helper the way `shutdown` does.
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler { daemon.shutdown(exitCode: 0) }
    source.resume()
    signalSources.append(source)
}
// NSApplication holds its delegate weakly: the helper keeps it for as long as it runs.
let delegate = HelperDelegate(onQuit: { daemon.shutdown(exitCode: 0) })
application.delegate = delegate
application.run()
