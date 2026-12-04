Pod::Spec.new do |s|
  s.name = 'AzureCommunicationCalling'
  s.version = '2.18.4'
  s.summary = 'Azure Communication Services Calling client library for iOS'
  s.homepage = 'https://github.com/Azure/Communication'
  s.license = { type: 'MIT', file: 'LICENSE' }
  s.author = { 'Azure SDK Mobile Team' => 'azuresdkmobileteam@microsoft.com' }
  s.platform = :ios, '15.0'
  s.swift_version = '5.0'
  # Microsoft publishes Calling releases since 2.15.1, including the ones that
  # build with Xcode 27, only as this XCFramework (the artifact its SwiftPM
  # package uses), not on CocoaPods trunk.
  s.source = {
    http: 'https://github.com/Azure/Communication/releases/download/v2.18.4/AzureCommunicationCalling-2.18.4.zip',
    sha256: '7797f57a4be07fe66bb09cd16891f07f2f3795d5d1147043855c2a1cb77e24c1',
  }
  s.vendored_frameworks = 'AzureCommunicationCalling.xcframework'
  s.dependency 'AzureCommunicationCommon', '~> 1.3.8'
end
