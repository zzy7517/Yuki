import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Every method of the README, and the hard rules each one passes through.
///
/// The rules are here and not in the host because the host cannot be trusted with them: the
/// host's processes are the agent's processes. In order, a request meets the session (locked or
/// not on the console refuses everything but `handshake` and `status`), the pause, the action
/// journal (a repeated `actionId` is answered, never performed), the target's identity and the
/// forbidden list, the lease on the app, and only then the control.
final class Daemon {
    /// What a method came to: a result, or a result after which the helper exits.
    private struct Outcome {
        let result: JSONValue
        let shutsDown: Bool
    }

    private let token: String
    private let idle: IdleWatch
    private let clients = ClientRegistry()
    private let elements = ElementStore<AXUIElement>(isSame: { CFEqual($0, $1) })
    private let diffs = SnapshotDiff()
    private let leases = AppLeases()
    private let paused = PauseFlag()
    private let permissions = PermissionCenter()
    private let toggles = AXToggles()
    private let capture = Capture()
    private let journal: ActionJournal
    private var server: Server?
    private var permissionMonitor: PermissionMonitor?
    private var watchdog: DispatchSourceTimer?

    init(dataDir: URL, token: String, idleSeconds: TimeInterval) throws {
        self.token = token
        idle = IdleWatch(limit: idleSeconds)
        try FileManager.default.createDirectory(
            atPath: dataDir.path, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        journal = try ActionJournal(fileURL: dataDir.appendingPathComponent("actions.jsonl"))
        for number in journal.unreadableLines {
            log("actions.jsonl line \(number) could not be read; the file as it was is kept beside it")
        }
    }

    /// Binds the socket and starts serving; returns once the listener is up.
    func start(socketPath: String) throws {
        let server = Server(token: token, handler: { [weak self] id, method, params in
            guard let self else {
                return Server.Reply(message: .failure(id: id, error: .internalError("The helper is shutting down.")), shutsDown: false)
            }
            return self.handle(id: id, method: method, params: params)
        }, onActivity: { [weak self] in self?.idle.touch() })
        try server.serve(on: socketPath)
        server.onShutdown = { [weak self] in self?.shutdown(exitCode: 0) }
        self.server = server
        server.start()
        startPermissionMonitor()
        startWatchdog()
        idle.start { [weak self] in
            log("idle for \(Int(self?.idle.limit ?? 0)) seconds; exiting")
            self?.shutdown(exitCode: 0)
        }
    }

    /// What `SIGTERM`, the Quit Apple event, `shutdown` and the idle timeout all go through.
    /// Restores every accessibility switch this helper changed and removes the socket, so the
    /// next helper can bind it and no app is left with its full tree forced on.
    func shutdown(exitCode: Int32) -> Never {
        permissionMonitor?.stop()
        watchdog?.cancel()
        toggles.restoreAll()
        server?.stop()
        exit(exitCode)
    }

    // MARK: - Dispatch

    private func handle(id: String, method: String, params: JSONValue?) -> Server.Reply {
        do {
            let outcome = try dispatch(method, params)
            return Server.Reply(message: .response(id: id, result: outcome.result), shutsDown: outcome.shutsDown)
        } catch let error as HelperError {
            return Server.Reply(message: .failure(id: id, error: error.wire), shutsDown: false)
        } catch {
            log("request \(method) failed: \(error)")
            return Server.Reply(message: .failure(id: id, error: .internalError("Unexpected failure.")), shutsDown: false)
        }
    }

    private func dispatch(_ method: String, _ params: JSONValue?) throws -> Outcome {
        switch method {
        case "handshake":
            return try ok(HandshakeResult(
                version: Self.version, osVersion: Self.osVersion,
                console: Session.isConsole, locked: Session.isLocked, permissions: permissions.read()
            ))
        case "status":
            pruneClients()
            return try ok(StatusResult(
                console: Session.isConsole, locked: Session.isLocked, permissions: permissions.read(),
                busyApps: leases.busyCount()
            ))
        case "requestPermission":
            let reader = try ParamsReader(params)
            guard let kind = PermissionKind(rawValue: try reader.string("kind")) else {
                throw WireError.invalidArgs("kind must be accessibility or screenRecording")
            }
            return try ok(PermissionResult(permissions.request(kind)))
        case "pause":
            paused.pause(reason: try PauseParams(params).reason)
            return try ok(PauseResult(true))
        case "resume":
            paused.resume()
            return try ok(PauseResult(false))
        case "shutdown":
            return try ok(EmptyResult(), shutsDown: true)

        // Everything below needs the person's session to be there.
        case "apps":
            try requireSession()
            pruneClients()
            return try apps(params)
        case "resolve":
            try requireSession()
            return try resolve(params)
        case "state":
            try requireSession()
            return try state(params)
        case "launch", "click", "type", "set", "key", "scroll":
            try requireSession()
            try requireUnpaused()
            switch method {
            case "launch": return try launch(params)
            case "click": return try click(params)
            case "type": return try type(params)
            case "set": return try set(params)
            case "key": return try key(params)
            default: return try scroll(params)
            }
        default:
            throw WireError.invalidArgs("unknown method \"\(method)\"")
        }
    }

    private func ok(_ result: some Encodable, shutsDown: Bool = false) throws -> Outcome {
        Outcome(result: try JSONValue(encoding: result), shutsDown: shutsDown)
    }

    /// The bundle's version when the helper runs from its app package, as the release builds it.
    private static var version: String {
        if let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String, !short.isEmpty {
            return short
        }
        return "0.1.0"
    }

    private static var osVersion: String {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    }

    // MARK: - The rules

    private func requireSession() throws {
        if Session.isLocked {
            throw WireError(
                code: .screenLocked, message: "The screen is locked: Yuki does not see or operate windows while it is.",
                hint: "Unlock the Mac and try again."
            )
        }
        guard Session.isConsole else {
            throw WireError(
                code: .notOnConsole,
                message: "This session is not the one on the console: another user is signed in, or this is a remote login."
            )
        }
    }

    private func requireUnpaused() throws {
        guard paused.isPaused else { return }
        throw WireError(code: .paused, message: "Computer use is paused.", hint: "A person resumes it in Yuki.")
    }

    private func requireAccessibility() throws {
        guard AXIsProcessTrusted() else { throw AXActions.permissionMissing }
    }

    private func requireAllowed(_ app: NSRunningApplication) throws {
        if app.processIdentifier == ProcessInfo.processInfo.processIdentifier {
            throw forbidden(BlockedTargets.helperBundleId)
        }
        // An app nobody can name cannot be checked against any list, the host's included.
        guard let bundleId = app.bundleIdentifier, !bundleId.isEmpty else {
            throw WireError(
                code: .forbiddenTarget, message: "This app has no bundle id, so Yuki never operates it.",
                hint: "A person uses it themselves."
            )
        }
        if BlockedTargets.isForbidden(bundleId: bundleId) {
            throw forbidden(bundleId)
        }
    }

    private func forbidden(_ bundleId: String) -> WireError {
        WireError(
            code: .forbiddenTarget, message: "\(bundleId) is on the list of apps Yuki never operates.",
            hint: "A person uses it themselves."
        )
    }

    private func requireLease(pid: Int, clientId: String) throws {
        switch leases.acquire(pid: pid, clientId: clientId) {
        case .acquired:
            return
        case .busy:
            throw WireError(
                code: .appBusy, message: "Another session is operating this app.",
                hint: "Wait for it to finish; its turn ends after two idle minutes."
            )
        }
    }

    /// For the requests that only look: they take no lease, but another caller's live lease
    /// means its reads are in the middle of something and must not be mixed up with.
    private func requireNotBusy(pid: Int, clientId: String) throws {
        if leases.inspect(pid: pid, clientId: clientId) != nil {
            throw WireError(code: .appBusy, message: "Another session is operating this app.")
        }
    }

    // MARK: - Looking

    private func apps(_ params: JSONValue?) throws -> Outcome {
        let p = try AppsParams(params)
        clients.touch(p.clientId)
        // Before anything is listed. Without accessibility the windows come from the window server
        // alone and none of them can be read, so every app would come back with no window to
        // read, which reads as a Mac with nothing open.
        try requireAccessibility()
        var entries: [AppEntry] = []
        for app in Apps.regularApps() {
            entries.append(Apps.entry(app: app, windows: AX.windows(of: app)))
        }
        return try ok(AppsResult(entries))
    }

    private func resolve(_ params: JSONValue?) throws -> Outcome {
        let p = try ResolveParams(params)
        clients.touch(p.clientId)
        let app = try app(for: p.target)
        try requireNotBusy(pid: Int(app.processIdentifier), clientId: p.clientId)
        // As in `apps`: without accessibility no window of the app can be read, so the answer
        // would be an app with no window, and the model would be sent looking for one.
        try requireAccessibility()
        return try ok(Apps.identity(app: app, window: try pickWindow(of: app, requested: p.target.windowId)))
    }

    private func state(_ params: JSONValue?) throws -> Outcome {
        let p = try StateParams(params)
        clients.touch(p.clientId)
        let app = try app(for: p.target)
        let pid = Int(app.processIdentifier)
        try requireNotBusy(pid: pid, clientId: p.clientId)
        // Before a window is picked. Without accessibility the windows come from the window
        // server alone and none of them is usable, so the answer would be a `window_not_found`
        // that sends the model looking for a window that is there.
        try requireAccessibility()

        // Unlike `resolve`, a window asked for by id that is on another desktop is reported, not
        // refused: the model is told why nothing can be read and does not retry.
        let windows = AX.windows(of: app)
        let record: AX.WindowRecord
        if let wanted = p.target.windowId {
            guard let found = windows.first(where: { $0.windowId == wanted }) else {
                throw WireError(code: .windowNotFound, message: "Window \(wanted) of \(appName(app)) is gone.", hint: "Resolve the target again.")
            }
            record = found
        } else {
            guard let found = windows.first(where: \.isUsable) else {
                throw WireError(
                    code: .windowNotFound, message: "\(appName(app)) has no window on this desktop; nothing was read.",
                    hint: "It may be minimized, on another desktop, or not have a window yet."
                )
            }
            record = found
        }
        if record.minimized { throw windowMinimized(record) }
        guard record.onCurrentSpace else { return try otherSpaceResult(app, record) }

        let read = readTree(record, pid: pid, depth: p.depth, interactiveOnly: p.interactiveOnly)

        // The picture comes after the tree: its size is what the frames are scaled by.
        var screenshot: Screenshot?
        if p.screenshot, permissions.read().screenRecording {
            do {
                screenshot = try capture.screenshot(
                    windowId: CGWindowID(record.windowId), window: cgRect(record.bounds), maxWidth: p.maxWidth
                )
            } catch let error as HelperError {
                // No picture is not a failure of the read: the tree stands on its own.
                log("screenshot of window \(record.windowId) failed: \(error.wire.message)")
            }
        }
        let mapping = screenshot.map { shot in
            CoordinateMapping(window: record.bounds, imageWidth: shot.width, imageHeight: shot.height)
        } ?? CoordinateMapping.points(window: record.bounds)
        clients.setMapping(mapping, clientId: p.clientId, window: WindowKey(pid: pid, windowId: record.windowId))

        elements.beginSnapshot(clientId: p.clientId)
        let snapshot = read.elements.map { raw in
            SnapshotElement(
                ref: elements.assign(clientId: p.clientId, key: raw.key, handle: raw.element),
                role: raw.role, subrole: raw.subrole, title: raw.title, value: raw.value,
                description: raw.description, enabled: raw.enabled, focused: raw.focused, selected: raw.selected,
                frame: raw.frame.map { mapping.imageRect($0) }, actions: raw.actions, childrenCount: raw.childrenCount
            )
        }
        elements.endSnapshot(clientId: p.clientId)
        // A read that did not see the whole window is not a baseline: what it did not read is not gone.
        let diff = diffs.apply(
            key: SnapshotDiff.Key(clientId: p.clientId, pid: pid, windowId: record.windowId),
            elements: snapshot, full: p.full, complete: read.complete
        )
        return try ok(StateResult(
            pid: pid, bundleId: app.bundleIdentifier ?? "", windowId: record.windowId, windowTitle: record.title,
            window: record.bounds, axStatus: read.status, tree: diff.lines.joined(separator: "\n"), isDiff: diff.isDiff,
            elements: snapshot.count, changed: diff.changed, removed: diff.removed.count, unchanged: diff.unchanged,
            scale: screenshot == nil ? nil : mapping.scale, screenshot: screenshot
        ))
    }

    private func otherSpaceResult(_ app: NSRunningApplication, _ record: AX.WindowRecord) throws -> Outcome {
        try ok(StateResult(
            pid: Int(app.processIdentifier), bundleId: app.bundleIdentifier ?? "", windowId: record.windowId,
            windowTitle: record.title, window: record.bounds, axStatus: .otherSpace, tree: "", isDiff: false,
            elements: 0, changed: 0, removed: 0, unchanged: 0, scale: nil, screenshot: nil
        ))
    }

    /// What one reading of a window came to.
    private struct TreeRead {
        let elements: [AX.RawElement]
        let status: AXStatus
        /// False when the read did not see the whole window: the budget ran out, or nothing came
        /// back at all. Such a read is not compared against the last one, and does not replace it.
        let complete: Bool
    }

    /// Reads the window's controls, waiting through the back-off for an app whose tree fills in
    /// late (Electron and Chromium do). A window that stays empty says so.
    private func readTree(_ record: AX.WindowRecord, pid: Int, depth: Int, interactiveOnly: Bool) -> TreeRead {
        guard let window = record.element else { return TreeRead(elements: [], status: .emptyAfterWakeup, complete: false) }
        return withToggles(pid: pid) {
            let started = Date()
            var walk = AX.walk(root: window, pid: pid, windowId: record.windowId, depth: depth,
                               interactiveOnly: interactiveOnly, budget: .reading)
            let startedEmpty = walk.elements.count <= 1
            var waits: [TimeInterval] = [0.15, 0.25, 0.40]
            // The re-reads share the reading budget with the first read: an app that is slow and
            // stays empty costs one budget, not four, and the reply still reaches the host inside
            // its own wait.
            while walk.elements.count <= 1, let wait = waits.first,
                  Date().timeIntervalSince(started) < AX.Budget.reading.maxSeconds {
                waits.removeFirst()
                Thread.sleep(forTimeInterval: wait)
                toggles.reassert(pid: pid)
                walk = AX.walk(root: window, pid: pid, windowId: record.windowId, depth: depth,
                               interactiveOnly: interactiveOnly, budget: .reading)
            }
            // A lone window shell tells the model as little as nothing does.
            guard startedEmpty else { return TreeRead(elements: walk.elements, status: .populated, complete: walk.complete) }
            return TreeRead(
                elements: walk.elements, status: walk.elements.count <= 1 ? .emptyAfterWakeup : .wokeUp,
                complete: walk.complete && !walk.elements.isEmpty
            )
        }
    }

    private func withToggles<T>(pid: Int, _ body: () throws -> T) rethrows -> T {
        toggles.begin(pid: pid)
        defer { toggles.end(pid: pid) }
        return try body()
    }

    // MARK: - Targets

    /// The running app a target names. By bundle id, one that is installed but not running is
    /// `app_not_found` (the host may launch it); one that is not installed is `app_not_installed`.
    private func app(for target: Target) throws -> NSRunningApplication {
        if let pid = target.pid {
            guard let app = Apps.running(pid: pid) else {
                throw WireError(code: .appNotFound, message: "No running app has pid \(pid).")
            }
            try requireAllowed(app)
            return app
        }
        let bundleId = target.bundleId ?? ""
        let matches = Apps.running(bundleId: bundleId)
        if matches.isEmpty {
            if BlockedTargets.isForbidden(bundleId: bundleId) { throw forbidden(bundleId) }
            if Apps.installedURL(bundleId: bundleId) != nil {
                throw WireError(code: .appNotFound, message: "\(bundleId) is installed but not running.", hint: "Launch it first.")
            }
            throw WireError(code: .appNotInstalled, message: "No installed app has bundle id \(bundleId).")
        }
        let app = matches.first { $0.activationPolicy == .regular } ?? matches[0]
        try requireAllowed(app)
        return app
    }

    private func appName(_ app: NSRunningApplication) -> String {
        app.localizedName ?? app.bundleIdentifier ?? "pid \(app.processIdentifier)"
    }

    /// The app an action's `expect` names, if it is still what `resolve` saw.
    private func app(matching expect: Expect) throws -> NSRunningApplication {
        guard let app = Apps.running(pid: expect.pid) else {
            throw WireError(
                code: .targetChanged, message: "The app resolved earlier (pid \(expect.pid)) is no longer running.",
                hint: "Resolve the target again."
            )
        }
        guard app.bundleIdentifier == expect.bundleId else {
            throw WireError(
                code: .targetChanged,
                message: "pid \(expect.pid) is now \(app.bundleIdentifier ?? "an app without a bundle id"), not the app that was resolved.",
                hint: "Resolve the target again."
            )
        }
        return app
    }

    /// The window a request names, or the one it would use by default.
    ///
    /// With a `windowId` it must exist and be where it can be used: minimized and on another
    /// desktop are refused, so a window is never un-minimized or a desktop switched to. Without
    /// one it is the focused window, else the main one, else the first usable one; nil when the
    /// app has no window at all, which `resolve` reports with nulls.
    private func pickWindow(of app: NSRunningApplication, requested windowId: Int?) throws -> AX.WindowRecord? {
        let windows = AX.windows(of: app)
        guard let windowId else {
            let usable = windows.filter(\.isUsable)
            return usable.first(where: \.isFocused) ?? usable.first(where: \.isMain) ?? usable.first
        }
        guard let record = windows.first(where: { $0.windowId == windowId }) else {
            throw WireError(code: .windowNotFound, message: "Window \(windowId) of \(appName(app)) is gone.", hint: "Resolve the target again.")
        }
        if record.minimized { throw windowMinimized(record) }
        guard record.onCurrentSpace else {
            // The window server lists a hidden app's windows as off screen too, so this is also
            // what an app hidden with ⌘H comes to: the sentence says so, or the person is sent
            // looking for a desktop that is the one they are on.
            throw WireError(
                code: .otherSpace,
                message: "Window \(windowId) of \(appName(app)) is on another desktop, in full screen, or its app is hidden.",
                hint: "A person brings it onto this desktop and unhides the app; Yuki does not."
            )
        }
        return record
    }

    private func windowMinimized(_ record: AX.WindowRecord) -> WireError {
        WireError(
            code: .windowMinimized, message: "Window \(record.windowId) is minimized.",
            hint: "A person restores it; Yuki does not un-minimize windows."
        )
    }

    /// The control a number names, checked to be alive and to belong to the app and the window
    /// the request resolved. The window returned is the one to watch for the action's effect;
    /// nil when the control's own window cannot be read, which makes the action unverifiable.
    private func control(_ ref: String, clientId: String, expect: Expect, app: NSRunningApplication) throws -> (ResolvedElement<AXUIElement>, AX.WindowRecord?) {
        guard let resolved = elements.resolve(clientId: clientId, ref: ref) else {
            throw WireError(code: .refNotFound, message: "No control of this caller has the number \(ref).", hint: "Read the state first.")
        }
        let pid = Int(app.processIdentifier)
        guard resolved.key.pid == pid else {
            throw WireError(
                code: .targetChanged, message: "Control \(ref) belongs to another app than the one resolved.",
                hint: "Resolve the target and read the state again."
            )
        }
        let probe = AXActions.probe(resolved.handle)
        if !probe.alive || (probe.role.map { !$0.isEmpty && $0 != resolved.key.role } ?? false) {
            // Gone, or no longer the kind of control it was numbered as: never re-bound.
            elements.invalidate(clientId: clientId, ref: ref)
            throw refStale(ref)
        }

        if let windowId = expect.windowId {
            if let keyWindow = resolved.key.windowId, keyWindow != windowId {
                throw WireError(
                    code: .targetChanged, message: "Control \(ref) is in another window than the one resolved.",
                    hint: "Resolve the target and read the state again."
                )
            }
            if let record = try pickWindow(of: app, requested: windowId), record.element != nil {
                return (resolved, record)
            }
            return (resolved, nil)
        }
        // No window in `expect`: the control's own window is what the action is watched on.
        guard let keyWindow = resolved.key.windowId,
              let record = AX.windows(of: app).first(where: { $0.windowId == keyWindow }),
              !record.minimized, record.element != nil
        else { return (resolved, nil) }
        return (resolved, record)
    }

    private func refStale(_ ref: String) -> WireError {
        WireError(
            code: .refStale, message: "Control \(ref) is no longer there; it is not re-bound to anything.",
            hint: "Read the state again and use a current number."
        )
    }

    // MARK: - Launch

    private func launch(_ params: JSONValue?) throws -> Outcome {
        let p = try LaunchParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        if BlockedTargets.isForbidden(bundleId: p.bundleId) { throw forbidden(p.bundleId) }
        guard let url = Apps.installedURL(bundleId: p.bundleId) else {
            throw WireError(code: .appNotInstalled, message: "No installed app has bundle id \(p.bundleId).")
        }
        // A running app is left alone: launching it again would reopen its windows. Its start and
        // end lines are written the same way as a launch's, so a failure between them is ended too.
        if let running = Apps.running(bundleId: p.bundleId).first {
            try requireAllowed(running)
            let pid = Int(running.processIdentifier)
            try requireLease(pid: pid, clientId: p.clientId)
            try journal.begin(p.actionId, clientId: p.clientId, method: "launch", pid: pid)
            do {
                let window = try pickWindow(of: running, requested: nil)
                let result = LaunchResult(identity: Apps.identity(app: running, window: window), launched: false)
                try journal.finish(p.actionId, with: .success(try JSONValue(encoding: result)))
                return try ok(result)
            } catch {
                try? journal.finish(p.actionId, with: failure(error))
                throw error
            }
        }
        try journal.begin(p.actionId, clientId: p.clientId, method: "launch", pid: nil)
        do {
            let app = try Apps.launch(url: url)
            try requireLease(pid: Int(app.processIdentifier), clientId: p.clientId)
            let window = try pickWindow(of: app, requested: nil)
            let result = LaunchResult(identity: Apps.identity(app: app, window: window), launched: true)
            try journal.finish(p.actionId, with: .success(try JSONValue(encoding: result)))
            return try ok(result)
        } catch {
            try? journal.finish(p.actionId, with: failure(error))
            throw error
        }
    }

    // MARK: - Actions

    private func click(_ params: JSONValue?) throws -> Outcome {
        let p = try ClickParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        let app = try app(matching: p.expect)
        try requireAllowed(app)
        try requireLease(pid: p.expect.pid, clientId: p.clientId)
        try requireAccessibility()
        let (resolved, window) = try control(p.ref, clientId: p.clientId, expect: p.expect, app: app)
        guard p.button == "left" else {
            throw WireError(code: .actionUnsupported, message: "Only a left single click is available; \"\(p.button)\" is not.")
        }
        try AXActions.requireEnabled(resolved.handle)
        if AXActions.isSecure(resolved.handle) { throw AXActions.secureField }
        guard let action = AXActions.pressAction(for: resolved.handle) else {
            throw WireError(
                code: .actionUnsupported, message: "Control \(p.ref) has no action to press.",
                hint: "It may need a real mouse, which this version does not do."
            )
        }
        return try performAction(
            p.actionId, clientId: p.clientId, method: "click", pid: p.expect.pid, window: window,
            action: { try AXActions.perform(resolved.handle, action) },
            result: { ActionResult(ref: p.ref, action: AXActions.shortName(action), verification: $0) }
        )
    }

    private func type(_ params: JSONValue?) throws -> Outcome {
        let p = try TypeParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        let app = try app(matching: p.expect)
        try requireAllowed(app)
        try requireLease(pid: p.expect.pid, clientId: p.clientId)
        try requireAccessibility()
        let (resolved, _) = try control(p.ref, clientId: p.clientId, expect: p.expect, app: app)
        try AXActions.requireTextInput(resolved.handle)
        return try write(p.actionId, clientId: p.clientId, method: "type", pid: p.expect.pid) {
            try AXActions.type(into: resolved.handle, text: p.text, replace: p.replace)
        }
    }

    private func set(_ params: JSONValue?) throws -> Outcome {
        let p = try SetParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        let app = try app(matching: p.expect)
        try requireAllowed(app)
        try requireLease(pid: p.expect.pid, clientId: p.clientId)
        try requireAccessibility()
        let (resolved, _) = try control(p.ref, clientId: p.clientId, expect: p.expect, app: app)
        if AXActions.isSecure(resolved.handle) { throw AXActions.secureField }
        return try write(p.actionId, clientId: p.clientId, method: "set", pid: p.expect.pid) {
            try AXActions.set(resolved.handle, value: p.value)
        }
    }

    private func key(_ params: JSONValue?) throws -> Outcome {
        let p = try KeyParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        let combo = try ComboParser.parse(p.combo)
        if BlockedTargets.isDangerousCombo(combo) {
            throw WireError(
                code: .keyBlocked, message: "\(combo.description) quits, logs out, locks or powers off; Yuki does not send it.",
                hint: "The person does that themselves."
            )
        }
        let app = try app(matching: p.expect)
        try requireAllowed(app)
        try requireLease(pid: p.expect.pid, clientId: p.clientId)
        try requireAccessibility()
        // A menu command goes to the app's main window. When the request resolved a window, it
        // has to be that one, or the command lands on a document nobody looked at.
        if let windowId = p.expect.windowId {
            let record = try pickWindow(of: app, requested: windowId)
            guard let record, record.isMain || record.isFocused else {
                throw WireError(
                    code: .targetChanged,
                    message: "Window \(windowId) is no longer the app's main window; menu commands go to the main window.",
                    hint: "A person brings that window forward; Yuki does not."
                )
            }
        }
        try journal.begin(p.actionId, clientId: p.clientId, method: "key", pid: p.expect.pid)
        do {
            let result: KeyResult
            if let item = AXActions.menuShortcuts(pid: p.expect.pid).first(where: { $0.enabled && $0.combo.matches(combo) }) {
                // Walking the menu bar can take seconds: the screen can lock while it goes on.
                try requireSession()
                try AXActions.perform(item.element, kAXPressAction as String)
                result = KeyResult(menuPath: item.path)
            } else {
                result = .suppressed
            }
            try journal.finish(p.actionId, with: .success(try JSONValue(encoding: result)))
            return try ok(result)
        } catch {
            try? journal.finish(p.actionId, with: failure(error))
            throw error
        }
    }

    private func scroll(_ params: JSONValue?) throws -> Outcome {
        let p = try ScrollParams(params)
        clients.touch(p.clientId)
        if let prior = journal.entry(p.actionId) { return try replay(prior) }
        let app = try app(matching: p.expect)
        try requireAllowed(app)
        try requireLease(pid: p.expect.pid, clientId: p.clientId)
        try requireAccessibility()
        let (resolved, window) = try control(p.ref, clientId: p.clientId, expect: p.expect, app: app)
        try AXActions.requireEnabled(resolved.handle)
        let action = p.direction.axAction
        guard AX.actionNames(resolved.handle).contains(action) else {
            throw WireError(
                code: .actionUnsupported, message: "Control \(p.ref) cannot scroll \(p.direction.rawValue) by pages.",
                hint: "Aim at the scroll area, not at what is inside it."
            )
        }
        return try performAction(
            p.actionId, clientId: p.clientId, method: "scroll", pid: p.expect.pid, window: window,
            action: {
                // A turn in flight cannot be taken back; the budget keeps the next one from going,
                // so a slow app is not still scrolling after the host has stopped waiting.
                let turned = try ScrollTiming.turn(p.pages, now: { ProcessInfo.processInfo.systemUptime }) { _ in
                    try AXActions.perform(resolved.handle, action)
                }
                if turned < p.pages { throw ScrollTiming.cutShort(turned: turned, of: p.pages) }
            },
            result: { ActionResult(ref: p.ref, action: action, verification: $0) }
        )
    }

    /// The common shape of `click` and `scroll`: journal the start, digest the window, run the
    /// action, wait for the window to change, journal the result.
    private func performAction(_ actionId: String, clientId: String, method: String, pid: Int, window: AX.WindowRecord?,
                               action: () throws -> Void, result: (Verification) -> ActionResult) throws -> Outcome {
        try journal.begin(actionId, clientId: clientId, method: method, pid: pid)
        do {
            let verification = try perform(pid: pid, window: window, action)
            let value = result(verification)
            try journal.finish(actionId, with: .success(try JSONValue(encoding: value)))
            return try ok(value)
        } catch {
            try? journal.finish(actionId, with: failure(error))
            throw error
        }
    }

    /// A value write: the control's own read-back is its verification. The session is read again
    /// before the write, as before a press: the screen can lock while the control was checked.
    private func write(_ actionId: String, clientId: String, method: String, pid: Int, _ body: () throws -> TypeResult) throws -> Outcome {
        try journal.begin(actionId, clientId: clientId, method: method, pid: pid)
        do {
            try requireSession()
            let result = try body()
            try journal.finish(actionId, with: .success(try JSONValue(encoding: result)))
            return try ok(result)
        } catch {
            try? journal.finish(actionId, with: failure(error))
            throw error
        }
    }

    /// Digests the window, runs the action, and waits for the window to change. The second read
    /// of the session is because the screen can lock while the request waited.
    private func perform(pid: Int, window: AX.WindowRecord?, _ action: () throws -> Void) throws -> Verification {
        let before = window?.element.flatMap { AXActions.fingerprint(window: $0, pid: pid, toggles: toggles) }
        try requireSession()
        try action()
        guard let window, let element = window.element else { return Verification(.unverifiable) }
        return AXActions.settle(before: before, window: element, pid: pid, toggles: toggles)
    }

    /// Answers a repeated `actionId` from the journal: the stored result with `replayed`, or the
    /// stored failure, or `duplicate_action` when the earlier attempt never reported.
    private func replay(_ entry: ActionJournal.Entry) throws -> Outcome {
        switch entry.outcome {
        case .success(let result):
            var members = result.members ?? [:]
            members["replayed"] = .bool(true)
            return Outcome(result: .object(members), shutsDown: false)
        case .failure(let code, let message, let hint):
            throw WireError(code: WireError.Code(rawValue: code) ?? .internal, message: message, hint: hint)
        case nil:
            throw WireError(
                code: .duplicateAction,
                message: "Action \(entry.actionId) was started earlier and never reported a result. Whether it happened is not known, so it was not run again.",
                hint: "Read the state to see whether it did."
            )
        }
    }

    private func failure(_ error: Error) -> ActionJournal.Outcome {
        let wire = (error as? HelperError)?.wire ?? .internalError("The action failed.")
        return .failure(code: wire.code.rawValue, message: wire.message, hint: wire.hint)
    }

    // MARK: - Housekeeping

    /// Callers nobody has heard from for an hour lose their numbers and baselines.
    private func pruneClients() {
        for clientId in clients.prune() {
            elements.removeClient(clientId: clientId)
            diffs.removeClient(clientId)
        }
    }

    private func startPermissionMonitor() {
        let monitor = PermissionMonitor(center: permissions) { [weak self] current in
            guard let self, let params = try? JSONValue(encoding: PermissionResult(current)) else { return }
            self.server?.broadcast(.notification(method: OutgoingMessage.permissionsChangedMethod, params: params))
        }
        monitor.start()
        permissionMonitor = monitor
    }

    /// A capture stuck past its limit means the screen capture daemon stopped answering this
    /// process; exit so the host starts a fresh helper, as for a lost window server.
    private func startWatchdog() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 5, repeating: 5)
        timer.setEventHandler { [weak self] in
            guard let self, let oldest = self.capture.oldestInFlight, oldest.age > Capture.wedgedAfter else { return }
            log("\(oldest.what) stuck for \(Int(oldest.age)) seconds; exiting so the host restarts the helper")
            self.shutdown(exitCode: 75)
        }
        timer.resume()
        watchdog = timer
    }

    private func cgRect(_ rect: Rect) -> CGRect {
        CGRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
    }
}

/// The idle clock: the helper exits after `limit` seconds without a request, so a Mac where
/// nobody uses computer use does not keep a process with two powerful permissions around.
final class IdleWatch {
    private let lock = NSLock()
    private var lastActivity = Date()
    private var timer: DispatchSourceTimer?
    let limit: TimeInterval

    init(limit: TimeInterval) {
        self.limit = limit
    }

    func touch() {
        lock.lock()
        lastActivity = Date()
        lock.unlock()
    }

    /// Checks on the main queue; `onIdle` runs at most once.
    func start(onIdle: @escaping () -> Void) {
        guard timer == nil, limit > 0 else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let idleFor = Date().timeIntervalSince(self.lastActivity)
            self.lock.unlock()
            guard idleFor > self.limit else { return }
            self.timer?.cancel()
            self.timer = nil
            onIdle()
        }
        timer.resume()
        self.timer = timer
    }
}
