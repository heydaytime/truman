// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Truman",
    platforms: [.iOS(.v15), .macOS(.v13)],
    products: [.library(name: "Truman", targets: ["Truman"])],
    targets: [
        .binaryTarget(name: "TrumanFFI", path: "TrumanFFI.xcframework"),
        .target(name: "Truman", dependencies: ["TrumanFFI"]),
        .testTarget(name: "TrumanTests", dependencies: ["Truman"]),
    ]
)
