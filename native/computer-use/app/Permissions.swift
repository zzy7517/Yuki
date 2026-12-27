import ApplicationServices
import CoreGraphics
import Foundation

/// The two macOS permissions the helper holds: accessibility (reading and operating controls) and
/// screen recording (capturing one window). Both are recorded against this helper alone, so the
/// host's other processes never inherit them.
final class PermissionCenter {
    private let lock = NSLock()
    /// Whether screen recording was granted at any point in this helper's life.
    private var sawScreenRecordingGranted = false

    /// Read now.
    ///
    /// `screenRecordingExpired` can only be told from "never granted" by having seen the grant
    /// earlier: macOS gives no public signal for the monthly re-confirmation it asks for. A helper
    /// started after the grant lapsed reports plain "not granted" until it is granted again.
    func read() -> Permissions {
        let accessibility = AXIsProcessTrusted()
        let screenRecording = CGPreflightScreenCaptureAccess()
        lock.lock()
        if screenRecording { sawScreenRecordingGranted = true }
        let expired = !screenRecording && sawScreenRecordingGranted
        lock.unlock()
        return Permissions(
            accessibility: accessibility, screenRecording: screenRecording, screenRecordingExpired: expired
        )
    }

    /// Asks macOS for the system prompt, then reads the state as it is right now; the person's
    /// answer arrives later and is reported by `PermissionMonitor`.
    func request(_ kind: PermissionKind) -> Permissions {
        switch kind {
        case .accessibility:
            // The key is the value of `kAXTrustedCheckOptionPrompt`, spelled out: the SDK brings
            // that constant over as a `CFString`, not as the `String` its attribute names are.
            let options: [CFString: CFBoolean] = ["AXTrustedCheckOptionPrompt" as CFString: kCFBooleanTrue]
            _ = AXIsProcessTrustedWithOptions(options as CFDictionary)
        case .screenRecording:
            _ = CGRequestScreenCaptureAccess()
        }
        return read()
    }
}

/// Tells the host when a permission changed, so the settings page follows the person's answer to
/// a system prompt without being asked.
final class PermissionMonitor {
    private let center: PermissionCenter
    private let onChange: (Permissions) -> Void
    private var timer: DispatchSourceTimer?
    private var last: Permissions

    init(center: PermissionCenter, onChange: @escaping (Permissions) -> Void) {
        self.center = center
        self.onChange = onChange
        last = center.read()
    }

    /// Polls on the main queue. Both reads are a preflight and cost nothing worth measuring.
    func start(interval: TimeInterval = 2) {
        guard timer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + interval, repeating: interval)
        timer.setEventHandler { [weak self] in self?.poll() }
        timer.resume()
        self.timer = timer
    }

    func stop() {
        timer?.cancel()
        timer = nil
    }

    private func poll() {
        let current = center.read()
        guard current != last else { return }
        last = current
        onChange(current)
    }
}
