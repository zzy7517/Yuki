// swift-tools-version: 5.9

import PackageDescription

// Only the pure core and its tests are SwiftPM targets. `app/` needs AppKit, ScreenCaptureKit and
// the Security framework, none of which exist on Linux, so the release script compiles it with
// `swiftc` next to `Sources/YukiComputerUseCore/*.swift` on a Mac (see README.md).
let package = Package(
    name: "YukiComputerUse",
    // The oldest macOS the helper runs on, the one the release script compiles it for. Without it
    // a Mac builds the tests for the oldest system its toolchain knows, where `Task` and the rest
    // of what the core uses are not available yet. Linux has no such floor.
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "YukiComputerUseCore", targets: ["YukiComputerUseCore"])
    ],
    targets: [
        .target(name: "YukiComputerUseCore", path: "Sources/YukiComputerUseCore"),
        .testTarget(
            name: "YukiComputerUseCoreTests",
            dependencies: ["YukiComputerUseCore"],
            path: "Tests/YukiComputerUseCoreTests"
        )
    ],
    swiftLanguageVersions: [.v5]
)
