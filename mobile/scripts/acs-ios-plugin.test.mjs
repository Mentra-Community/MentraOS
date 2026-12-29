import assert from "node:assert/strict"
import {existsSync, readFileSync} from "node:fs"
import path from "node:path"
import {createRequire} from "node:module"
import test from "node:test"

const require = createRequire(import.meta.url)
const withAcsMeeting = require("../modules/acs-meeting/app.plugin.js")

const PODFILE_DIR = path.resolve(import.meta.dirname, "../../examples/bluetooth/react-native/ios")

async function applyPlugin(contents) {
  const config = withAcsMeeting({name: "Test", slug: "test"})
  const result = await config.mods.ios.podfile({
    ...config,
    modRequest: {platform: "ios", modName: "podfile", platformProjectRoot: PODFILE_DIR},
    modResults: {contents, language: "ruby"},
  })
  return result.modResults.contents
}

const podfile = "platform :ios, '15.1'\ntarget 'Test' do\n  use_expo_modules!\nend\n"

test("ACS plugin adds both vendored ACS pods to the app target, once", async () => {
  const generated = await applyPlugin(podfile)
  assert.match(generated, /use_expo_modules!\n# @generated begin acs-vendored-pods/)
  assert.match(
    generated,
    /pod 'AzureCommunicationCommon', :podspec => File.join\(acs_meeting_ios, 'AzureCommunicationCommon.podspec'\)/,
  )
  assert.match(
    generated,
    /pod 'AzureCommunicationCalling', :podspec => File.join\(acs_meeting_ios, 'AzureCommunicationCalling.podspec'\)/,
  )
  // Found from the Podfile's folder, not by package name: the Bluetooth example
  // has the module only through @mentra/engine.
  const relative = generated.match(/acs_meeting_ios = File.expand_path\('([^']+)', __dir__\)/)?.[1]
  assert.ok(relative, generated)
  assert.ok(existsSync(path.join(PODFILE_DIR, relative, "AzureCommunicationCalling.podspec")), relative)
  assert.ok(generated.trimEnd().endsWith("end"))
  assert.equal(await applyPlugin(generated), generated)
  assert.equal(generated.match(/pod 'AzureCommunicationCalling'/g).length, 1)
})

test("ACS plugin replaces the old hook that built Common from source", async () => {
  const old = [
    "pre_install do |installer|",
    "# @generated begin acs-common-framework - expo prebuild (DO NOT MODIFY) sync-0",
    "  installer.pod_targets.each do |pod|",
    "  end",
    "# @generated end acs-common-framework",
    "end",
    "",
  ].join("\n")
  const generated = await applyPlugin(podfile + old)
  assert.doesNotMatch(generated, /acs-common-framework/)
  assert.match(generated, /acs-vendored-pods/)
})

test("ACS plugin refuses a Podfile without an Expo app target", async () => {
  await assert.rejects(applyPlugin("platform :ios, '15.1'\n"), /use_expo_modules!/)
})

test("the ACS module autolinks only its own podspec", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8")
  const config = JSON.parse(read("../modules/acs-meeting/expo-module.config.json"))
  assert.equal(config.apple.podspecPath, "ios/AcsMeeting.podspec")
  for (const name of ["AzureCommunicationCalling", "AzureCommunicationCommon"]) {
    const spec = read(`../modules/acs-meeting/ios/${name}.podspec`)
    assert.match(spec, /s.vendored_frameworks = '[A-Za-z]+.xcframework'/)
    assert.match(spec, /s.platform = :ios, '15.0'/)
  }
})

test("the public ACS package and both shipped host configs include the plugin", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8")
  const acs = JSON.parse(read("../modules/acs-meeting/package.json"))
  const oem = JSON.parse(read("../../examples/oem-app/app.json"))
  assert.ok(acs.files.includes("app.plugin.js"))
  assert.ok(acs.dependencies["@expo/config-plugins"])
  assert.ok(oem.expo.plugins.includes("@mentra/acs-meeting"))
  assert.match(read("../app.config.ts"), /"@mentra\/acs-meeting"/)
})
