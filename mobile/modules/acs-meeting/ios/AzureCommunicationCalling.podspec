Pod::Spec.new do |s|
  s.name = 'AzureCommunicationCalling'
  s.version = '2.18.3-beta.6'
  s.summary = 'Azure Communication Services Calling client library for iOS'
  s.homepage = 'https://github.com/Azure/Communication'
  s.license = { type: 'MIT', file: 'LICENSE' }
  s.author = { 'Azure SDK Mobile Team' => 'azuresdkmobileteam@microsoft.com' }
  s.platform = :ios, '15.0'
  s.swift_version = '5.0'
  # Microsoft publishes Calling releases since 2.15.1, including the ones that
  # build with Xcode 27, only as this XCFramework (the artifact its SwiftPM
  # package uses), not on CocoaPods trunk.
  # A beta because only betas can add a person to a Teams user's call
  # (TeamsCall.add(participant:options:)). This one is the closest to 2.18.4,
  # which the app shipped before it: same line, compiler and license terms.
  s.source = {
    http: 'https://github.com/Azure/Communication/releases/download/v2.18.3-beta.6/AzureCommunicationCalling-2.18.3-beta.6.zip',
    sha256: '0f75e8a4c1c66ae1a88606f1a6d25e805eb91fa3f7f65e2fa2136263922af528',
  }
  s.vendored_frameworks = 'AzureCommunicationCalling.xcframework'
  s.dependency 'AzureCommunicationCommon', '~> 1.3.8'
end
