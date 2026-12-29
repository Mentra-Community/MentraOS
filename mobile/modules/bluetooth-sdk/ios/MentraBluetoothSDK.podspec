require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))
include_expo_adapter = ENV['MENTRA_BLUETOOTH_SDK_INCLUDE_EXPO_ADAPTER'] == '1'

Pod::Spec.new do |s|
  s.name           = 'MentraBluetoothSDK'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = package['author']
  s.homepage       = package['homepage']
  s.platforms      = {
    :ios => '15.1',
    :osx => '13.0'
  }
  s.swift_version  = '5.9'
  s.source         = {
    :git => 'https://github.com/Mentra-Community/MentraOS.git',
    :tag => "bluetooth-sdk-v#{s.version}"
  }
  s.static_framework = true

  # External dependencies required by Bluetooth SDK native code
  s.dependency 'ExpoModulesCore' if include_expo_adapter
  s.ios.dependency 'SWCompression', '~> 4.8.0'
  s.ios.dependency 'SwiftProtobuf', '~> 1.0'
  # onnxruntime's C library, which the vendored sherpa-onnx speech models link against. Its CocoaPods source,
  # download.onnxruntime.ai, can be unreachable: the config plugin points Expo apps at Mentra's copy
  # (plugin/src/withIos.ts, ONNXRUNTIME_C_PODSPEC), and the README says how for other apps.
  s.ios.dependency 'onnxruntime-c', '1.18.0'
  s.ios.dependency 'UltraliteSDK'

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'CLANG_CXX_LIBRARY' => 'libc++',
    'SWIFT_INCLUDE_PATHS' => '$(PODS_TARGET_SRCROOT)/Packages/libbz2',
    # The phone mic's echo canceller (Packages/EchoCanceller): WebRTC's AEC3, also built for
    # Android. Its headers are found here rather than through source_files, which would flatten
    # them. NEON on arm64; x86 (simulators) runs the generic code.
    'HEADER_SEARCH_PATHS' => '$(inherited) "$(PODS_TARGET_SRCROOT)/Packages/EchoCanceller/include" ' \
      '"$(PODS_TARGET_SRCROOT)/Packages/EchoCanceller/third_party/webrtc" ' \
      '"$(PODS_TARGET_SRCROOT)/Packages/EchoCanceller/third_party/abseil-cpp"',
    'MENTRA_AEC_DEFINES' => 'WEBRTC_POSIX=1 WEBRTC_MAC=1 WEBRTC_APM_DEBUG_DUMP=0 RTC_DISABLE_LOGGING=1 MENTRA_AEC_GENERIC_X86=1',
    'MENTRA_AEC_DEFINES[sdk=iphone*]' => 'WEBRTC_POSIX=1 WEBRTC_MAC=1 WEBRTC_IOS=1 WEBRTC_APM_DEBUG_DUMP=0 RTC_DISABLE_LOGGING=1 MENTRA_AEC_GENERIC_X86=1',
    'MENTRA_AEC_NEON' => '',
    'MENTRA_AEC_NEON[arch=arm64]' => 'WEBRTC_HAS_NEON=1 WEBRTC_ARCH_ARM64=1',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) $(MENTRA_AEC_DEFINES) $(MENTRA_AEC_NEON)',
    # Report every concurrency violation, such as main-actor state reached from a
    # Bluetooth queue. In Swift 5 mode these are warnings, so they don't stop the build.
    'SWIFT_STRICT_CONCURRENCY' => 'complete'
  }

  # iOS frameworks required by Bluetooth SDK
  # Network, NetworkExtension and CoreLocation: the glasses hotspot join (Source/hotspot).
  ios_frameworks = ['AVFoundation', 'CoreBluetooth', 'UIKit', 'CoreGraphics', 'ImageIO', 'Network', 'NetworkExtension', 'CoreLocation']
  s.ios.frameworks = ios_frameworks
  s.osx.frameworks = ['AVFoundation', 'CoreBluetooth', 'CoreAudio', 'AudioToolbox', 'ImageIO', 'JavaScriptCore', 'Network', 'CoreLocation']

  # System libraries required by MentraOS
  s.ios.libraries = 'bz2', 'z'
  s.osx.library = 'z'

  # Vendored frameworks
  s.ios.vendored_frameworks = 'Packages/SherpaOnnx/sherpa-onnx.xcframework'

  s.resource_bundles = {
    'BluetoothSDKPrivacy' => ['Source/PrivacyInfo.xcprivacy'],
    # NIMO firmware the SGC installs when connected glasses report another version.
    'MentraNimoFirmware' => ['Resources/NimoFirmware/*.bin']
  }
  # Phone-side Silero speech activity runs through the iOS-only sherpa-onnx framework.
  s.ios.resource_bundles = {
    'MentraSileroVad' => ['Resources/SileroVad/silero_vad.onnx'],
    # The Hey Mentra verifier's models (Source/stt/HeyMentraModel.swift); the same files as Android's assets/wakeword.
    'MentraWakeWord' => ['Resources/WakeWord/*.onnx']
  }

  echo_canceller_files = [
    "Packages/EchoCanceller/include/mentra_echo_canceller.h",
    "Packages/EchoCanceller/src/*.cc",
    "Packages/EchoCanceller/third_party/webrtc/**/*.{cc,c}",
    "Packages/EchoCanceller/third_party/abseil-cpp/**/*.cc"
  ]
  # The canceller's own headers, found through HEADER_SEARCH_PATHS.
  s.preserve_paths = "Packages/EchoCanceller/third_party/**/*.{h,inc}"

  native_source_files = [
    "Source/**/*.{h,m,mm,swift,hpp,cpp,c}",
    "Packages/CoreObjC/**/*.{h,m,mm,hpp,cpp,c}",
    "Packages/SherpaOnnx/SherpaOnnx.swift",
    "Packages/SherpaOnnx/sherpa-onnx.xcframework/ios-arm64/Headers/**/*.{h,hpp}",
    "Packages/VAD/**/*.swift",
    "Packages/SherpaOnnx/sherpa-onnx.xcframework/Headers/**/*.{h,hpp}",
    "Packages/libbz2/shim.h"
  ]
  adapter_source_files = [
    "BluetoothSdkModule.swift",
    "LocalPhotoUploadServer.swift",
    "MentraPhotoReceiverModule.swift",
    "LocalIPv4.swift",
    "LocalOtaServer.swift",
    "BackgroundOtaArtifactDownloader.swift",
    "MentraOtaServerModule.swift",
    "MentraBesBleOtaModule.swift",
    "MentraLocalNetworkModule.swift"
  ]
  native_source_files.concat(echo_canceller_files)
  native_source_files.concat(adapter_source_files) if include_expo_adapter
  s.ios.source_files = native_source_files
  s.osx.source_files = [
    'Source/**/*.{h,m,mm,swift,hpp,cpp,c}',
    'Packages/CoreObjC/**/*.{h,m,mm,hpp,cpp,c}'
  ] + echo_canceller_files + (include_expo_adapter ? adapter_source_files : [])
  s.osx.exclude_files = [
    'Source/Bridging-Header.h',
    'Source/sgcs/Mach1.swift',
    'Source/sgcs/MentraNex.swift',
    'Source/sgcs/mentraos_ble.pb.swift',
    'Source/stt/**/*',
    'Source/tts/**/*',
    'Source/utils/TarBz2Extractor.swift',
    'Source/BridgeModule.{h,m}',
    'Source/Bridge.m'
  ]

  # Explicitly mark C++ headers and internal headers as private to prevent exposure in public interface
  s.private_header_files = [
    "Packages/CoreObjC/lc3_cpp.h",
    "Packages/CoreObjC/mdct_neon.h",
    "Packages/CoreObjC/ltpf_neon.h",
    "Packages/SherpaOnnx/sherpa-onnx.xcframework/ios-arm64/Headers/sherpa-onnx/c-api/cxx-api.h",
    "Packages/libbz2/shim.h",
    "Source/Bridging-Header.h"
  ]

  # Exclude legacy Obj-C bridge files.
  s.exclude_files = ["Source/BridgeModule.{h,m}", "Source/Bridge.m"]
end
