// swift-tools-version: 6.2
import PackageDescription

// FluidAudio 0.18.8, pinned by commit (a tag can move). No traits: only
// speech recognition is compiled in, not text-to-speech, diarization or
// the prebuilt text normalizer.
let package = Package(
    name: "axe-parakeet",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(
            url: "https://github.com/FluidInference/FluidAudio",
            revision: "7e73ea3099706a21cf06e478c4440d1e9cdd0830",
            traits: [])
    ],
    targets: [
        .executableTarget(
            name: "axe-parakeet",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            path: "Sources")
    ],
    swiftLanguageModes: [.v5]
)
