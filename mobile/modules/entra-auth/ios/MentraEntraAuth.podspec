require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))
# Microsoft's Intune App SDK, when the app was prebuilt with MENTRA_INTUNE_SDK=1 (plugin/withIntuneIos.js).
properties = File.join(Pod::Config.instance.installation_root.to_s, 'Podfile.properties.json')
intune = File.exist?(properties) && JSON.parse(File.read(properties))['mentraIntune'] == 'true'

Pod::Spec.new do |s|
  s.name           = 'MentraEntraAuth'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'Mentra'
  s.homepage       = 'https://mentra.glass'
  # MSAL's minimum. Intune's SDK raises it to 18 in the builds that have it.
  s.platforms      = { :ios => intune ? '18.0' : '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/Mentra-Community/MentraOS.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # Microsoft asks for its newest MSAL with Intune's SDK. MSAL 2.15 and later need iOS 17.
  s.dependency 'MSAL', '2.19.2'
  s.dependency 'IntuneMAMSwift' if intune
  # EntraAuthKit is a Swift package so its pure logic can be unit tested with `swift test`; its sources are compiled
  # straight into this pod.
  s.source_files = '*.swift', 'EntraAuthKit/Sources/EntraAuthCore/*.swift', intune ? 'Intune/*.swift' : 'NoIntune/*.swift'
end
