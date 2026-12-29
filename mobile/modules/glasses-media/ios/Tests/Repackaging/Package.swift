// swift-tools-version: 5.9
import PackageDescription

/// RepackagingPublisher.swift as the app compiles it, with the packages GlassesMedia.podspec pins.
let package = Package(
    name: "Repackaging", platforms: [.macOS(.v13), .iOS(.v15)],
    dependencies: [
        .package(url: "https://github.com/HaishinKit/HaishinKit.swift.git", exact: "2.3.3"),
        .package(url: "https://github.com/krzyzanowskim/OpenSSL-Package.git", exact: "3.6.2000"),
    ],
    targets: [
        .target(name: "Repackaging", dependencies: [
            .product(name: "HaishinKit", package: "HaishinKit.swift"),
            .product(name: "RTMPHaishinKit", package: "HaishinKit.swift"),
            .product(name: "SRTHaishinKit", package: "HaishinKit.swift"),
        ]),
        .testTarget(name: "RepackagingTests", dependencies: [
            "Repackaging",
            .product(name: "HaishinKit", package: "HaishinKit.swift"),
            .product(name: "SRTHaishinKit", package: "HaishinKit.swift"),
        ], resources: [.copy("glasses.h264")]),
    ]
)
