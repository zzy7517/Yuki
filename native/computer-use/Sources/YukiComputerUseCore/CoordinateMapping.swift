import Foundation

/// A point in points or pixels; the function that produced it says which.
public struct Point: Equatable {
    public var x: Double
    public var y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// Conversions between the three spaces a window's content lives in.
///
/// Screen space is what the accessibility API reports: points, origin at the top-left corner of
/// the main display. Window space is those same points counted from the window's top-left corner.
/// Image space is the screenshot's pixels. The scales come from the image the system actually
/// returned, never from the size that was asked for, so a Retina display, an external one and a
/// window shrunk to `maxWidth` all come out consistent.
public struct CoordinateMapping: Equatable {
    /// The window on the screen, in points.
    public let window: Rect
    public let imageWidth: Int
    public let imageHeight: Int
    public let pixelsPerPointX: Double
    public let pixelsPerPointY: Double

    /// Scales computed from the image as it came back.
    public init(window: Rect, imageWidth: Int, imageHeight: Int) {
        self.window = window
        self.imageWidth = imageWidth
        self.imageHeight = imageHeight
        pixelsPerPointX = window.width > 0 ? Double(imageWidth) / window.width : 1
        pixelsPerPointY = window.height > 0 ? Double(imageHeight) / window.height : 1
    }

    private init(window: Rect, pixelsPerPoint: Double) {
        self.window = window
        imageWidth = Int(window.width.rounded())
        imageHeight = Int(window.height.rounded())
        pixelsPerPointX = pixelsPerPoint
        pixelsPerPointY = pixelsPerPoint
    }

    /// One pixel per point: for a state reply without a screenshot, whose frames are window points.
    public static func points(window: Rect) -> CoordinateMapping {
        CoordinateMapping(window: window, pixelsPerPoint: 1)
    }

    /// Screenshot pixels per window point, as reported in a state reply.
    public var scale: Double { pixelsPerPointX }

    /// A screen point, counted from the window's corner.
    public func toWindow(_ screen: Point) -> Point {
        Point(x: screen.x - window.x, y: screen.y - window.y)
    }

    /// A screen point, as pixels of the screenshot.
    public func toImage(_ screen: Point) -> Point {
        let local = toWindow(screen)
        return Point(x: local.x * pixelsPerPointX, y: local.y * pixelsPerPointY)
    }

    /// Screenshot pixels, back to a screen point.
    public func toScreen(_ image: Point) -> Point {
        Point(
            x: window.x + image.x / pixelsPerPointX,
            y: window.y + image.y / pixelsPerPointY
        )
    }

    /// Screenshot pixels, as points counted from the window's corner.
    public func toWindowPoints(_ image: Point) -> Point {
        Point(x: image.x / pixelsPerPointX, y: image.y / pixelsPerPointY)
    }

    /// A control's frame on the screen, as pixels of the screenshot.
    public func imageRect(_ screen: Rect) -> Rect {
        let origin = toImage(Point(x: screen.x, y: screen.y))
        return Rect(x: origin.x, y: origin.y, width: screen.width * pixelsPerPointX, height: screen.height * pixelsPerPointY)
    }

    /// Screenshot pixels, as a frame on the screen.
    public func screenRect(_ image: Rect) -> Rect {
        let origin = toScreen(Point(x: image.x, y: image.y))
        return Rect(x: origin.x, y: origin.y, width: image.width / pixelsPerPointX, height: image.height / pixelsPerPointY)
    }

    /// Whether a screen point falls inside the window.
    public func windowContains(_ screen: Point) -> Bool {
        screen.x >= window.x && screen.x < window.x + window.width
            && screen.y >= window.y && screen.y < window.y + window.height
    }

    /// The image size to ask the screen capture for: the window at its display's backing scale,
    /// shrunk proportionally when that is wider than `maxWidth`.
    public static func targetPixels(
        windowWidth: Double, windowHeight: Double, backingScale: Double, maxWidth: Int
    ) -> (width: Int, height: Int) {
        let scale = max(1, backingScale)
        guard windowWidth > 0, windowHeight > 0, maxWidth > 0 else { return (1, 1) }
        let nativeWidth = max(1, (windowWidth * scale).rounded())
        let width = min(maxWidth, Int(nativeWidth))
        let ratio = Double(width) / nativeWidth
        let height = max(1, (windowHeight * scale * ratio).rounded())
        return (width, Int(height))
    }
}
