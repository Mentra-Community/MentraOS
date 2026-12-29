require 'tmpdir'
require 'fileutils'

react_native_path = ARGV.fetch(0, File.expand_path('../node_modules/react-native', __dir__))
require File.join(react_native_path, 'sdks/hermes-engine/hermes-utils.rb')

# Exercise the installed RN selector without network or a CocoaPods install.
def release_artifact_exists(_version)
  $release_exists
end

def hermes_log(_message, _level = :warning); end

overrides = %w[REACT_NATIVE_OVERRIDE_HERMES_DIR HERMES_ENGINE_TARBALL_PATH HERMES_COMMIT RCT_BUILD_HERMES_FROM_SOURCE]
original_env = overrides.to_h { |key| [key, ENV[key]] }
checks = 0
check = lambda do |actual, expected|
  raise "Expected #{expected.inspect}, got #{actual.inspect}" unless actual == expected
  checks += 1
end

begin
  overrides.each { |key| ENV.delete(key) }
  Dir.mktmpdir('mentra-hermes-selector-') do |rn|
    FileUtils.mkdir_p(File.join(rn, 'sdks'))
    File.write(File.join(rn, 'sdks/.hermesv1version'), "hermes-v260318099.0.5\n")

    # No release tarball on Maven: build the tag React Native ships, never the moving stable branch.
    $release_exists = false
    selected = hermes_source_type('260318099.0.5', rn)
    check.call(selected, HermesEngineSourceType::BUILD_FROM_GITHUB_TAG)
    check.call(podspec_source(selected, '260318099.0.5', rn), {git: HERMES_GITHUB_URL, tag: 'hermes-v260318099.0.5'})

    $release_exists = true
    check.call(hermes_source_type('260318099.0.5', rn), HermesEngineSourceType::DOWNLOAD_PREBUILD_RELEASE_TARBALL)

    ENV['HERMES_COMMIT'] = 'explicit-development-commit'
    check.call(hermes_source_type('260318099.0.5', rn), HermesEngineSourceType::BUILD_FROM_GITHUB_COMMIT)
    ENV.delete('HERMES_COMMIT')

    ENV['RCT_BUILD_HERMES_FROM_SOURCE'] = 'true'
    check.call(hermes_source_type('260318099.0.5', rn), HermesEngineSourceType::BUILD_FROM_GITHUB_TAG)
    ENV.delete('RCT_BUILD_HERMES_FROM_SOURCE')

    $release_exists = false
    FileUtils.rm(File.join(rn, 'sdks/.hermesv1version'))
    begin
      podspec_source(hermes_source_type('260318099.0.5', rn), '260318099.0.5', rn)
      raise 'Missing RN version file must refuse source selection'
    rescue Errno::ENOENT
      checks += 1
    end
  end
ensure
  original_env.each { |key, value| value.nil? ? ENV.delete(key) : ENV[key] = value }
end

puts "#{checks} Hermes source-selection checks passed"
