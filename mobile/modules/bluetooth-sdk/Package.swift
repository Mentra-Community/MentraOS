// swift-tools-version: 5.9
import PackageDescription

// The phone mic's echo canceller (ios/Packages/EchoCanceller): WebRTC's AEC3, as the podspec and
// Android build it. SwiftPM can't set a define for one architecture, so it runs the generic code.
let echoCancellerHeaderPaths = ["third_party/webrtc", "third_party/abseil-cpp"]
let echoCancellerDefines: [(name: String, value: String?, platforms: [Platform]?)] = [
  ("WEBRTC_POSIX", nil, nil),
  ("WEBRTC_MAC", nil, [.iOS, .macOS]),
  ("WEBRTC_IOS", nil, [.iOS]),
  ("WEBRTC_LINUX", nil, [.linux]),
  ("WEBRTC_APM_DEBUG_DUMP", "0", nil),
  ("RTC_DISABLE_LOGGING", nil, nil),
  ("MENTRA_AEC_GENERIC_X86", nil, nil),
]
let echoCancellerCSettings: [CSetting] =
  echoCancellerHeaderPaths.map { CSetting.headerSearchPath($0) }
    + echoCancellerDefines.map { define -> CSetting in
      CSetting.define(define.name, to: define.value, define.platforms.map { BuildSettingCondition.when(platforms: $0) })
    }
let echoCancellerCxxSettings: [CXXSetting] =
  echoCancellerHeaderPaths.map { CXXSetting.headerSearchPath($0) }
    + echoCancellerDefines.map { define -> CXXSetting in
      CXXSetting.define(define.name, to: define.value, define.platforms.map { BuildSettingCondition.when(platforms: $0) })
    }

let package = Package(
  name: "MentraBluetoothSDK",
  platforms: [
    .iOS("15.1"),
    .macOS(.v13)
  ],
  products: [
    .library(
      name: "MentraBluetoothSDK",
      targets: ["MentraBluetoothSDK"]
    )
  ],
  targets: [
    .target(
      name: "MentraBluetoothSDK",
      dependencies: [
        "MentraBluetoothSDKCoreObjC",
        "MentraEchoCanceller"
      ],
      path: "ios/Source",
      exclude: [
        "Bridging-Header.h",
        "sgcs/Mach1.swift",
        "sgcs/MentraNex.swift",
        "sgcs/mentraos_ble.pb.swift",
        "stt",
        "tts",
        "utils/TarBz2Extractor.swift",
      ],
      resources: [
        .process("PrivacyInfo.xcprivacy")
      ],
      // The same complete concurrency checking as the podspec's SWIFT_STRICT_CONCURRENCY:
      // warnings in Swift 5 mode.
      swiftSettings: [
        .enableExperimentalFeature("StrictConcurrency")
      ]
    ),
    .target(
      name: "MentraBluetoothSDKCoreObjC",
      path: "ios/Packages/CoreObjC",
      exclude: [
        "CoreObjC.xcodeproj",
        "makefile.mk",
        "meson.build",
      ],
      publicHeadersPath: "include",
      cSettings: [
        .headerSearchPath(".")
      ]
    ),
    .target(
      name: "MentraEchoCanceller",
      path: "ios/Packages/EchoCanceller",
      exclude: [
        "CMakeLists.txt",
        "README.md",
        "tests",
        "third_party/vendor.py",
        "third_party/webrtc/LICENSE",
        "third_party/webrtc/PATENTS",
        "third_party/abseil-cpp/LICENSE",
        "third_party/abseil-cpp/absl/numeric/int128_have_intrinsic.inc",
        "third_party/abseil-cpp/absl/numeric/int128_no_intrinsic.inc",
      ],
      sources: ["src", "third_party/webrtc", "third_party/abseil-cpp"],
      publicHeadersPath: "include",
      cSettings: echoCancellerCSettings,
      cxxSettings: echoCancellerCxxSettings
    ),
    .testTarget(
      name: "MentraBluetoothSDKTests",
      dependencies: ["MentraBluetoothSDK"],
      path: "ios/Tests"
    )
  ],
  cxxLanguageStandard: .cxx17
)
