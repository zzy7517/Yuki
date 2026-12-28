import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

/// One window's picture as the screen capture returned it, held in memory only.
struct CapturedImage {
    let image: CGImage
    let width: Int
    let height: Int
}

/// Captures a single window with ScreenCaptureKit and hands it back as a JPEG.
///
/// Capturing by window id is what keeps the target app in the background: nothing is raised to
/// the front and no other window's content is in the picture. The size asked for is the window at
/// its display's scale, shrunk to `maxWidth`; the size used afterwards is whatever came back.
final class Capture {
    enum Failure: Error, HelperError {
        case notPermitted
        case noWindow
        case timedOut
        case encodingFailed
        case failed(String)

        var wire: WireError {
            switch self {
            case .notPermitted:
                return WireError(
                    code: .permissionMissing, message: "Yuki Computer Use has no Screen Recording permission.",
                    hint: "System Settings › Privacy & Security › Screen & System Audio Recording."
                )
            case .noWindow:
                return .internalError("The window could not be captured: it is closed, or macOS will not capture it here.")
            case .timedOut:
                return .internalError("Screen capture did not answer in time; nothing was captured.")
            case .encodingFailed:
                return .internalError("The captured picture could not be encoded.")
            case .failed(let reason):
                return .internalError("The window could not be captured: \(reason)")
            }
        }
    }

    /// How long one capture may take before the request gives up on it, and how long one may be
    /// stuck before the helper exits so the host restarts it. The two belong together, which is
    /// why they live in the core (`CaptureTiming`) with a test on their order.
    static let timeout: TimeInterval = CaptureTiming.requestGivesUpAfter
    static let wedgedAfter: TimeInterval = CaptureTiming.wedgedAfter
    static let jpegQuality: Double = 0.8

    private let watch = CaptureWatch()

    /// The capture that has been running longest, for the wedge watchdog.
    var oldestInFlight: (what: String, age: TimeInterval)? { watch.oldest() }

    func screenshot(windowId: CGWindowID, window: CGRect, maxWidth: Int) throws -> Screenshot {
        let captured = try capture(windowId: windowId, window: window, maxWidth: maxWidth)
        let image: CGImage
        if captured.width > maxWidth {
            image = try resized(captured.image, toWidth: maxWidth)
        } else {
            image = captured.image
        }
        let jpeg = try Self.jpeg(image)
        return Screenshot(width: image.width, height: image.height, data: jpeg.base64EncodedString())
    }

    func capture(windowId: CGWindowID, window: CGRect, maxWidth: Int) throws -> CapturedImage {
        let scale = Self.backingScale(for: window)
        let size = CoordinateMapping.targetPixels(
            windowWidth: Double(window.width), windowHeight: Double(window.height),
            backingScale: scale, maxWidth: maxWidth
        )
        // Counted until the system's call is over, not until this request gives up on it: a
        // capture the daemon never answers has to stay in flight for the wedge watchdog to see.
        let token = watch.begin("window capture")
        do {
            return try Blocking.run(timeout: Self.timeout, onSettled: { [watch] in watch.end(token) }) {
                // `SCScreenshotManager` is what macOS 14 offers for a still frame.
                guard #available(macOS 14.0, *) else { throw Failure.noWindow }
                let content = try await SCShareableContent.current
                guard let target = content.windows.first(where: { $0.windowID == windowId }) else {
                    throw Failure.noWindow
                }
                let filter = SCContentFilter(desktopIndependentWindow: target)
                let configuration = SCStreamConfiguration()
                configuration.width = size.width
                configuration.height = size.height
                configuration.scalesToFit = true
                configuration.preservesAspectRatio = true
                configuration.showsCursor = false
                configuration.capturesAudio = false
                configuration.ignoreShadowsSingleWindow = true
                configuration.ignoreGlobalClipSingleWindow = true
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                return CapturedImage(image: image, width: image.width, height: image.height)
            }
        } catch let failure as Failure {
            throw failure
        } catch is Blocking.Failure {
            throw Failure.timedOut
        } catch {
            throw Failure.failed(error.localizedDescription)
        }
    }

    // MARK: - Encoding

    /// JPEG, on a white backing: JPEG has no alpha, and a window's transparent corners would turn
    /// black without it.
    static func jpeg(_ image: CGImage) throws -> Data {
        let frame = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        guard let context = CGContext(
            data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else { throw Failure.encodingFailed }
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(frame)
        context.draw(image, in: frame)
        guard let flat = context.makeImage() else { throw Failure.encodingFailed }

        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else {
            throw Failure.encodingFailed
        }
        let quality = kCGImageDestinationLossyCompressionQuality as String
        let properties: [String: Double] = [quality: jpegQuality]
        CGImageDestinationAddImage(destination, flat, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw Failure.encodingFailed }
        return data as Data
    }

    /// Only when the system returned a picture wider than asked for.
    private func resized(_ image: CGImage, toWidth maxWidth: Int) throws -> CGImage {
        let ratio = Double(maxWidth) / Double(image.width)
        let width = maxWidth
        let height = max(1, Int((Double(image.height) * ratio).rounded()))
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else { throw Failure.encodingFailed }
        context.interpolationQuality = .medium
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let scaled = context.makeImage() else { throw Failure.encodingFailed }
        return scaled
    }

    /// The backing scale of the display the window is mostly on, as the screen capture does.
    private static func backingScale(for window: CGRect) -> Double {
        let screen = NSScreen.screens.first { $0.frame.intersects(window) } ?? NSScreen.main
        return Double(screen?.backingScaleFactor ?? 2)
    }
}
