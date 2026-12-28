import XCTest
@testable import YukiComputerUseCore

final class CoordinateMappingTests: XCTestCase {
    // A 1000 by 600 point window with its top-left corner at (100, 50) on the screen.
    private let window = Rect(x: 100, y: 50, width: 1000, height: 600)

    func testTargetPixelsOnARetinaDisplayUnderTheCap() {
        // 400 by 300 points at 2x is 800 by 600 pixels, under 1280: asked for as is.
        let size = CoordinateMapping.targetPixels(windowWidth: 400, windowHeight: 300, backingScale: 2, maxWidth: 1280)
        XCTAssertEqual(size.width, 800)
        XCTAssertEqual(size.height, 600)
    }

    func testTargetPixelsShrinksAWideWindowProportionally() {
        // 1000 points at 2x would be 2000 pixels: shrunk to 1280 wide, height follows.
        let size = CoordinateMapping.targetPixels(windowWidth: 1000, windowHeight: 600, backingScale: 2, maxWidth: 1280)
        XCTAssertEqual(size.width, 1280)
        XCTAssertEqual(size.height, 768)
        // A 1.5x display, and a window on a 1x display capped lower.
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 1000, windowHeight: 600, backingScale: 1.5, maxWidth: 1280).height, 768)
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 1000, windowHeight: 600, backingScale: 1, maxWidth: 640).height, 384)
    }

    func testTargetPixelsNeverAskForNothing() {
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 0, windowHeight: 0, backingScale: 2, maxWidth: 1280).width, 1)
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 0, windowHeight: 0, backingScale: 2, maxWidth: 1280).height, 1)
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 0.4, windowHeight: 0.2, backingScale: 1, maxWidth: 1280).height, 1)
        XCTAssertEqual(CoordinateMapping.targetPixels(windowWidth: 100, windowHeight: 50, backingScale: 0, maxWidth: 1280).width, 100)
    }

    func testRetinaAtNativeScale() {
        let window = Rect(x: 10, y: 20, width: 400, height: 300)
        let mapping = CoordinateMapping(window: window, imageWidth: 800, imageHeight: 600)
        XCTAssertEqual(mapping.scale, 2)
        // The control's frame on the screen becomes pixels in the picture.
        XCTAssertEqual(mapping.toWindow(Point(x: 110, y: 70)), Point(x: 100, y: 50))
        XCTAssertEqual(mapping.toImage(Point(x: 110, y: 70)), Point(x: 200, y: 100))
        XCTAssertEqual(mapping.toScreen(Point(x: 200, y: 100)), Point(x: 110, y: 70))
        XCTAssertEqual(mapping.toWindowPoints(Point(x: 200, y: 100)), Point(x: 100, y: 50))
        XCTAssertEqual(mapping.imageRect(Rect(x: 10, y: 20, width: 400, height: 300)), Rect(x: 0, y: 0, width: 800, height: 600))
    }

    func testShrunkToTheCap() {
        let mapping = CoordinateMapping(window: window, imageWidth: 1280, imageHeight: 768)
        XCTAssertEqual(mapping.scale, 1.28, accuracy: 1e-12)
        XCTAssertEqual(mapping.pixelsPerPointY, 1.28, accuracy: 1e-12)
        // The middle of the window is the middle of the picture.
        let middle = mapping.toImage(Point(x: 600, y: 350))
        XCTAssertEqual(middle.x, 640, accuracy: 1e-9)
        XCTAssertEqual(middle.y, 384, accuracy: 1e-9)
        let back = mapping.toScreen(middle)
        XCTAssertEqual(back.x, 600, accuracy: 1e-9)
        XCTAssertEqual(back.y, 350, accuracy: 1e-9)
        let screen = mapping.screenRect(Rect(x: 0, y: 0, width: 1280, height: 768))
        XCTAssertEqual(screen.x, window.x, accuracy: 1e-9)
        XCTAssertEqual(screen.width, window.width, accuracy: 1e-9)
        XCTAssertEqual(screen.height, window.height, accuracy: 1e-9)
    }

    func testScaleComesFromTheImageThatCameBackNotTheOneAskedFor() {
        // Asked for 1280 by 768; the system delivered 1281 by 768.
        let asked = CoordinateMapping(window: window, imageWidth: 1280, imageHeight: 768)
        let actual = CoordinateMapping(window: window, imageWidth: 1281, imageHeight: 768)
        XCTAssertEqual(actual.pixelsPerPointX, 1.281, accuracy: 1e-12)
        XCTAssertEqual(actual.pixelsPerPointY, asked.pixelsPerPointY, accuracy: 1e-12)
        XCTAssertEqual(actual.toImage(Point(x: 600, y: 350)).x, 640.5, accuracy: 1e-9)
        XCTAssertEqual(actual.toImage(Point(x: 600, y: 350)).y, 384, accuracy: 1e-9)
    }

    func testAWindowSmallerThanItsPictureRoundTrips() {
        // A downscaled picture: 0.5 pixels per point.
        let mapping = CoordinateMapping(window: window, imageWidth: 500, imageHeight: 300)
        XCTAssertEqual(mapping.scale, 0.5)
        XCTAssertEqual(mapping.toImage(Point(x: 300, y: 200)), Point(x: 100, y: 75))
        XCTAssertEqual(mapping.toScreen(Point(x: 100, y: 75)), Point(x: 300, y: 200))
    }

    func testWithoutAPictureFramesAreWindowPoints() {
        let mapping = CoordinateMapping.points(window: window)
        XCTAssertEqual(mapping.scale, 1)
        XCTAssertEqual(mapping.toImage(Point(x: 250, y: 90)), Point(x: 150, y: 40))
        XCTAssertEqual(mapping.toWindowPoints(Point(x: 150, y: 40)), Point(x: 150, y: 40))
    }

    func testOriginsOutsideTheMainDisplayAndFractionalPoints() {
        // A window on a display to the left of the main one has negative coordinates.
        let left = Rect(x: -500, y: 100.5, width: 200, height: 100)
        let mapping = CoordinateMapping(window: left, imageWidth: 400, imageHeight: 200)
        XCTAssertEqual(mapping.toWindow(Point(x: -400, y: 200.5)), Point(x: 100, y: 100))
        XCTAssertEqual(mapping.toImage(Point(x: -400, y: 200.5)), Point(x: 200, y: 200))
        XCTAssertTrue(mapping.windowContains(Point(x: -500, y: 100.5)))
        XCTAssertFalse(mapping.windowContains(Point(x: -300, y: 100.5)), "the right edge belongs to the next window")
        XCTAssertFalse(mapping.windowContains(Point(x: -501, y: 100.5)))
    }

    func testADegenerateWindowDoesNotDivideByZero() {
        let mapping = CoordinateMapping(window: Rect(x: 0, y: 0, width: 0, height: 0), imageWidth: 0, imageHeight: 0)
        XCTAssertEqual(mapping.scale, 1)
        XCTAssertEqual(mapping.toImage(Point(x: 5, y: 5)), Point(x: 5, y: 5))
    }
}
