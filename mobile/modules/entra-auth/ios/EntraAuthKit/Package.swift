// swift-tools-version: 5.9
import PackageDescription

// The MentraEntraAuth pod compiles Sources/EntraAuthCore into its own module; this package
// exists so the rules can be unit tested on a Mac with `swift test`.
let package = Package(
    name: "EntraAuthKit", platforms: [.macOS(.v13), .iOS(.v17)],
    products: [.library(name: "EntraAuthCore", targets: ["EntraAuthCore"])],
    targets: [
        .target(name: "EntraAuthCore"),
        .testTarget(name: "EntraAuthCoreTests", dependencies: ["EntraAuthCore"]),
    ]
)
