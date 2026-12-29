require 'json'
package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))
Pod::Spec.new do |s|
  s.name = 'GlassesMedia'
  s.version = package['version']
  s.summary = package['description']
  s.homepage = package['homepage']
  s.license = package['license']
  s.author = package['author']
  s.source = { git: 'https://github.com/Mentra-Community/MentraOS.git' }
  s.platforms = { :ios => '15.1' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  # The glasses hotspot join (GlassesHotspotNetwork) the relay reads.
  s.dependency 'MentraBluetoothSDK'
  # Keep in sync with the iOS-only @livekit/react-native-webrtc podspec patch.
  s.dependency 'WebRTC-SDK', '144.7559.15'
  # The RTMP(S) and SRT muxers fed the glasses' H.264 as it is, and the AAC encoder for their audio.
  spm_dependency(s,
    url: 'https://github.com/HaishinKit/HaishinKit.swift.git',
    requirement: {kind: 'exactVersion', version: '2.3.3'},
    products: ['HaishinKit', 'RTMPHaishinKit', 'SRTHaishinKit']
  )
  # SRT's encryption is a dynamic framework, which only a pod gets embedded and signed in the app.
  # The Swift package HaishinKit compiles against is the same download: keep the two versions equal.
  openssl = '3.6.2000'
  s.dependency 'OpenSSL-Universal', openssl
  spm_dependency(s,
    url: 'https://github.com/krzyzanowskim/OpenSSL-Package.git',
    requirement: {kind: 'exactVersion', version: openssl},
    products: ['OpenSSL']
  )
  s.frameworks = 'AVFoundation', 'CoreImage', 'CoreMedia', 'CoreVideo', 'ImageIO', 'Network'
  s.source_files = '*.{swift,h,m,mm}', 'CoreKit/Sources/GlassesMediaCore/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
