#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/export-bluetooth-sdk-ios-spm.sh [target-dir] [--verify]

Exports the SwiftPM-ready iOS and macOS Bluetooth SDK from the MentraOS monorepo into a
standalone package repository. The target defaults to ../mentra-bluetooth-sdk-ios.

Options:
  --target DIR   Export into DIR.
  --verify       Build the exported package for native macOS and generic iOS.
  -h, --help     Show this help.
EOF
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
sdk_root="$repo_root/mobile/modules/bluetooth-sdk"
target_root="$repo_root/../mentra-bluetooth-sdk-ios"
verify=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      target_root="$2"
      shift 2
      ;;
    --target=*)
      target_root="${1#--target=}"
      shift
      ;;
    --verify)
      verify=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      target_root="$1"
      shift
      ;;
  esac
done

if [[ ! -d "$sdk_root/ios/Source" ]]; then
  echo "Could not find Bluetooth SDK source at $sdk_root" >&2
  exit 1
fi

target_parent="$(dirname "$target_root")"
target_name="$(basename "$target_root")"
mkdir -p "$target_parent"
target_parent="$(cd "$target_parent" && pwd -P)"
target_root="$target_parent/$target_name"

if [[ -z "$target_name" || "$target_name" == "." || "$target_name" == ".." || "$target_root" == "/" ]]; then
  echo "Refusing unsafe SwiftPM export target: $target_root" >&2
  exit 1
fi

case "$target_root" in
  "$repo_root"|"$repo_root"/*)
    echo "Refusing to export inside the MentraOS source checkout: $target_root" >&2
    exit 1
    ;;
esac

if [[ -d "$target_root" && ! -d "$target_root/.git" ]] && find "$target_root" -mindepth 1 -maxdepth 1 | read -r _; then
  echo "Refusing to overwrite non-empty non-git directory: $target_root" >&2
  exit 1
fi

sdk_version="$(
  node -e '
    const fs = require("fs")
    const packageJson = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    if (!packageJson.version) {
      throw new Error("Missing version in Bluetooth SDK package.json")
    }
    process.stdout.write(packageJson.version)
  ' "$sdk_root/package.json"
)"

mkdir -p "$target_root"
find "$target_root" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf -- {} +

mkdir -p "$target_root/ios/Source" "$target_root/ios/Packages/CoreObjC" "$target_root/ios/Packages/EchoCanceller"

cat > "$target_root/Package.swift" <<'EOF'
// swift-tools-version: 5.9
import PackageDescription

// The phone mic's echo canceller: WebRTC's AEC3 (ios/Packages/EchoCanceller, see its README).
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
      resources: [
        .process("PrivacyInfo.xcprivacy")
      ]
    ),
    .target(
      name: "MentraBluetoothSDKCoreObjC",
      path: "ios/Packages/CoreObjC",
      publicHeadersPath: "include",
      cSettings: [
        .headerSearchPath(".")
      ]
    ),
    .target(
      name: "MentraEchoCanceller",
      path: "ios/Packages/EchoCanceller",
      exclude: [
        "README.md",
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
    )
  ],
  cxxLanguageStandard: .cxx17
)
EOF

cat > "$target_root/.gitignore" <<'EOF'
.DS_Store
.build/
.swiftpm/
DerivedData/
*.xcuserdata
*.xcuserstate
EOF

cat > "$target_root/README.md" <<'EOF'
# Mentra Bluetooth SDK for iOS and macOS

Native Swift package for building iOS, iPadOS, and macOS apps that connect directly to Mentra smart glasses over Bluetooth. Native macOS apps can use AppKit or SwiftUI on Apple silicon and Intel Macs.

## Installation

Add this repository in Xcode with Swift Package Manager:

```text
https://github.com/Mentra-Community/mentra-bluetooth-sdk-ios.git
```

Then add the `MentraBluetoothSDK` product to your app target.

For `Package.swift` consumers:

```swift
.package(
  url: "https://github.com/Mentra-Community/mentra-bluetooth-sdk-ios.git",
  from: "__SDK_VERSION__"
)
```

```swift
.product(name: "MentraBluetoothSDK", package: "mentra-bluetooth-sdk-ios")
```

## Requirements

- iOS 15.1 or newer
- macOS 13 or newer for native Mac apps
- Xcode 15 or newer
- A physical iPhone, iPad, or Mac for Bluetooth testing

## Usage

```swift
import MentraBluetoothSDK

@MainActor
final class GlassesController: NSObject, MentraBluetoothSDKDelegate {
  private let sdk = MentraBluetoothSDK()
  private var selectedDevice: Device?

  override init() {
    super.init()
    sdk.delegate = self
  }

  func scan() throws {
    try sdk.scan(model: .mentraLive, timeout: 10) { devices in
      self.selectedDevice = devices.first
    }
  }

  func connect() throws {
    guard let selectedDevice else { return }
    try sdk.connect(to: selectedDevice)
  }

  func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateGlasses glasses: GlassesRuntimeState) {
    print("Glasses changed: \(glasses)")
  }
}
```

## Permissions

Add Bluetooth usage text to your app's `Info.plist`:

```xml
<key>NSBluetoothAlwaysUsageDescription</key>
<string>This app connects to your smart glasses over Bluetooth.</string>
```

If your app uses microphone features, also add:

```xml
<key>NSMicrophoneUsageDescription</key>
<string>This app uses the microphone when you enable audio features.</string>
```

For local photo receivers, LAN webhooks, or local OTA servers, also add:

```xml
<key>NSLocalNetworkUsageDescription</key>
<string>This app accesses photo and OTA servers on your local network.</string>
```

On iOS, to keep the BLE link alive while the app is backgrounded, enable Core Bluetooth background mode:

```xml
<key>UIBackgroundModes</key>
<array>
  <string>bluetooth-central</string>
</array>
```

## Scope

Sandboxed macOS apps need the `com.apple.security.device.bluetooth` entitlement. Enable `com.apple.security.network.client` for uploads/OTA and `com.apple.security.device.audio-input` when capturing the Mac microphone. macOS does not use `UIBackgroundModes` or `AVAudioSession`; audio follows the Mac's selected output. ANCS notification relay is iOS-only.

The phone mic's echo canceller is WebRTC's AEC3 (BSD-3-Clause) with parts of Abseil (Apache-2.0), in `ios/Packages/EchoCanceller` with their licenses.

This Swift package contains the core Apple-platform Bluetooth SDK. It intentionally excludes optional MentraOS-internal code paths for local STT, offline TTS, Nex/SwiftProtobuf, Vuzix/Ultralite, and tar.bz2 extraction.
EOF
perl -0pi -e "s/__SDK_VERSION__/${sdk_version}/g" "$target_root/README.md"

cp "$repo_root/LICENSE" "$target_root/LICENSE"

# Keep this list limited to optional/internal code paths that need dependencies
# not exported in the public SwiftPM package.
source_excludes=(
  "/Bridging-Header.h"
  "/sgcs/Mach1.swift"
  "/sgcs/MentraNex.swift"
  "/sgcs/mentraos_ble.pb.swift"
  "/stt/***"
  "/tts/***"
  "/utils/TarBz2Extractor.swift"
)

source_rsync_args=(-a)
for exclude_path in "${source_excludes[@]}"; do
  source_rsync_args+=(--exclude="$exclude_path")
done

rsync "${source_rsync_args[@]}" \
  "$sdk_root/ios/Source/" \
  "$target_root/ios/Source/"

perl -0pi -e "s/__MENTRA_BLUETOOTH_SDK_VERSION__/${sdk_version}/g" \
  "$target_root/ios/Source/BluetoothSdkDefaults.swift"

if grep -R "__MENTRA_BLUETOOTH_SDK_VERSION__" "$target_root/ios/Source" >/dev/null; then
  echo "SwiftPM export still contains the Bluetooth SDK version placeholder." >&2
  exit 1
fi

rsync -a \
  --exclude='CoreObjC.xcodeproj' \
  --exclude='makefile.mk' \
  --exclude='meson.build' \
  "$sdk_root/ios/Packages/CoreObjC/" \
  "$target_root/ios/Packages/CoreObjC/"

# The echo canceller's sources, headers, licenses and README; its tests, CMake
# build (Android's) and vendoring script stay in MentraOS.
rsync -a \
  --exclude='/tests/***' \
  --exclude='/CMakeLists.txt' \
  --exclude='/third_party/vendor.py' \
  "$sdk_root/ios/Packages/EchoCanceller/" \
  "$target_root/ios/Packages/EchoCanceller/"

find "$target_root" -name '.DS_Store' -delete

if [[ "$verify" -eq 1 ]]; then
  (
    cd "$target_root"
    xcrun swift package describe >/dev/null
    xcrun swift build >/dev/null
    # Quiet on success; on failure, show the compiler errors and the end of
    # the log, which "The following build commands failed" alone doesn't say.
    build_log=$(mktemp)
    # Its own DerivedData: the default folder is keyed by this path, which is
    # the same for every run on a CI Mac, so builds with another Xcode (dev and
    # staging pin different ones) leave precompiled modules this one can't use.
    derived_data=$(mktemp -d)
    if ! xcodebuild \
      -scheme MentraBluetoothSDK \
      -derivedDataPath "$derived_data" \
      -destination 'generic/platform=iOS' \
      -sdk iphoneos \
      CODE_SIGNING_ALLOWED=NO \
      build >"$build_log" 2>&1; then
      grep -E ' error: |fatal error' "$build_log" | sort -u | head -n 40 >&2 || true
      tail -n 60 "$build_log" >&2
      rm -rf "$build_log" "$derived_data"
      exit 1
    fi
    rm -rf "$build_log" "$derived_data"
  )
fi

echo "Exported MentraBluetoothSDK Swift package to $target_root"
