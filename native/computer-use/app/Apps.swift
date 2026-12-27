import AppKit
import Foundation
import Security

/// The apps themselves: which are running, which is installed, what signed them, and how one is
/// started in the background.
enum Apps {
    enum Failure: Error, HelperError {
        case launchFailed(String)
        case notLaunched

        var wire: WireError {
            switch self {
            case .launchFailed(let reason):
                return WireError(code: .internal, message: "The app could not be started: \(reason)")
            case .notLaunched:
                return WireError(code: .internal, message: "The app did not finish starting.")
            }
        }
    }

    /// How long a launch may take: well inside what the host waits for a request.
    static let launchTimeout: TimeInterval = 20

    /// The running app with this pid, nil once it has exited.
    static func running(pid: Int) -> NSRunningApplication? {
        guard let app = NSRunningApplication(processIdentifier: pid_t(pid)), !app.isTerminated else { return nil }
        return app
    }

    /// The running instances of a bundle id, the regular one first.
    static func running(bundleId: String) -> [NSRunningApplication] {
        let matches = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).filter { !$0.isTerminated }
        return matches.sorted { lhs, rhs in
            if lhs.activationPolicy != rhs.activationPolicy { return lhs.activationPolicy == .regular }
            return lhs.processIdentifier < rhs.processIdentifier
        }
    }

    /// Where Launch Services keeps the installed app with this bundle id.
    static func installedURL(bundleId: String) -> URL? {
        NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
    }

    /// The regular apps the model may be shown: those with a Dock icon, minus this helper and
    /// anything on the forbidden list, which is never a valid target and so is not offered.
    static func regularApps() -> [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter { app in
            app.activationPolicy == .regular && !app.isTerminated
                && app.processIdentifier != ProcessInfo.processInfo.processIdentifier
                && !BlockedTargets.isForbidden(bundleId: app.bundleIdentifier)
        }
    }

    static func isForbidden(_ app: NSRunningApplication) -> Bool {
        BlockedTargets.isForbidden(bundleId: app.bundleIdentifier)
    }

    /// The team identifier behind the app's code signature: `"adhoc"` for an ad-hoc signature,
    /// nil when it is unsigned or the signature cannot be read. This is what an approval made
    /// with "always allow" is bound to, so a look-alike app cannot borrow it.
    static func signer(of app: NSRunningApplication) -> String? {
        guard let url = app.bundleURL else { return signer(executable: app.executableURL) }
        return signer(bundle: url) ?? signer(executable: app.executableURL)
    }

    private static func signer(bundle url: URL) -> String? {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else { return nil }
        return signingIdentity(of: code)
    }

    private static func signer(executable url: URL?) -> String? {
        guard let url else { return nil }
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else { return nil }
        return signingIdentity(of: code)
    }

    private static func signingIdentity(of code: SecStaticCode) -> String? {
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dictionary = info as? [String: Any]
        else { return nil }
        if let team = dictionary[kSecCodeInfoTeamIdentifier as String] as? String, !team.isEmpty {
            return team
        }
        // kSecCodeSignatureAdhoc: an ad-hoc signature has no team, only this flag.
        let flags = (dictionary[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
        return flags & 0x0000_0002 != 0 ? "adhoc" : nil
    }

    // An app without a bundle id goes on the wire as an empty one: the host reads `bundleId` as a
    // string and refuses an empty one, where a missing key would only look like a broken reply.
    private static func bundleId(of app: NSRunningApplication) -> String {
        app.bundleIdentifier ?? ""
    }

    static func identity(app: NSRunningApplication, window: AX.WindowRecord?) -> Identity {
        Identity(
            pid: Int(app.processIdentifier), bundleId: bundleId(of: app),
            name: app.localizedName ?? "", path: app.bundleURL?.path, signer: signer(of: app),
            windowId: window?.windowId, windowTitle: window?.title, bounds: window?.bounds
        )
    }

    static func entry(app: NSRunningApplication, windows: [AX.WindowRecord]) -> AppEntry {
        AppEntry(
            pid: Int(app.processIdentifier), bundleId: bundleId(of: app),
            name: app.localizedName ?? "(unknown)", path: app.bundleURL?.path, signer: signer(of: app),
            hidden: app.isHidden,
            windows: windows.map { window in
                AppWindow(
                    windowId: window.windowId, title: window.title, minimized: window.minimized,
                    otherSpace: !window.minimized && !window.onCurrentSpace, bounds: window.bounds
                )
            }
        )
    }

    /// Starts an installed app without bringing it forward and without adding it to the list of
    /// recent items, and waits for it to finish launching.
    ///
    /// A running app is never touched: Launch Services sends a running app a reopen event, which
    /// many apps answer by opening a new window.
    static func launch(url: URL) throws -> NSRunningApplication {
        let app: NSRunningApplication
        do {
            app = try Blocking.run(timeout: launchTimeout) {
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.activates = false
                configuration.addsToRecentItems = false
                return try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
            }
        } catch is Blocking.Failure {
            throw Failure.launchFailed("it did not start within \(Int(launchTimeout)) seconds")
        } catch {
            throw Failure.launchFailed(error.localizedDescription)
        }
        guard !app.isTerminated else { throw Failure.notLaunched }
        // Launch Services reports an app once it checks in; its windows come after it finishes
        // launching.
        let deadline = Date().addingTimeInterval(5)
        while !app.isFinishedLaunching, !app.isTerminated, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        guard !app.isTerminated else { throw Failure.notLaunched }
        return app
    }
}
