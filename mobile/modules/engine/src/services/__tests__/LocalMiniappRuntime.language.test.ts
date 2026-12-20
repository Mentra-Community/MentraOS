import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The runtime's real methods, without its native imports.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const method = (name: string) => {
  const start = source.search(new RegExp(`^  private ${name}\\(`, "m"))
  return source.slice(start, start + source.slice(start).search(/^ {2}\}$/m) + 3)
}
const code = new Bun.Transpiler({loader: "ts"}).transformSync(
  `class Host {cloudStatusWired = false; ${[
    "ensureCloudStatusWired",
    "onDeviceHintsOf",
    "buildCloudAudioSubscriptions",
  ]
    .map(method)
    .join("\n")}}`,
)

let language = "uk-UA"
const languageListeners: Array<(language: string) => void> = []
const Host = new Function(
  "cloudClientService",
  "sttModelManager",
  "localSttFallbackCoordinator",
  "useSettingsStore",
  "ISLAND_SETTINGS_KEYS",
  "onPreferredLanguageChange",
  "preferredLanguage",
  "toLanguageHint",
  "MiniappResponseType",
  `${code}; return Host`,
)(
  {onStatusChanged: () => {}, onConnectionChange: () => {}},
  {onSelectionChanged: () => {}, getCurrentLanguageFromPreferences: async () => "en"},
  {onModelStatusChanged: () => {}},
  {subscribe: () => () => {}},
  {},
  (listener: (language: string) => void) => languageListeners.push(listener),
  () => language,
  (tag: string) => tag.split("-")[0],
  {LANGUAGE_CHANGE: "miniapp_language_change"},
)

function host() {
  const runtime = new Host()
  const sent: Array<{to: string; payload: unknown}> = []
  let rerouted = 0
  Object.assign(runtime, {
    connectedApps: new Map([
      ["com.docs", {}],
      ["com.captions", {}],
    ]),
    handshookApps: new Set(["com.docs", "com.captions"]),
    transcriptionHintsByApp: new Map([["com.captions", ["fr"]]]),
    sendToMiniapp: (to: string, payload: unknown) => sent.push({to, payload}),
    updateCloudSubscriptions: () => rerouted++,
    redriveMiniappAuthDelivery: () => {},
    broadcastCloudStatus: () => {},
  })
  runtime.ensureCloudStatusWired()
  return {runtime, sent, rerouted: () => rerouted}
}

test("auto transcription carries only the apps' own hints, not the person's language", () => {
  const {runtime} = host()
  expect(runtime.buildCloudAudioSubscriptions(new Set(["transcription:auto"]))).toEqual([
    {kind: "transcription", language: {mode: "auto", hints: ["fr"]}},
  ])
})

test("auto transcription with no app hints sends the cloud no hint, whatever the person's language", () => {
  const {runtime} = host()
  runtime.transcriptionHintsByApp = new Map()
  expect(runtime.buildCloudAudioSubscriptions(new Set(["transcription:auto", "transcription:en-US"]))).toEqual([
    {kind: "transcription", language: {mode: "auto"}},
    {kind: "transcription", language: {mode: "specific", code: "en-US"}},
  ])
})

test("on-device routing still expects the person's language from an app with no hints of its own", () => {
  const {runtime} = host()
  expect(runtime.onDeviceHintsOf("com.docs")).toEqual(["uk"])
  expect(runtime.onDeviceHintsOf("com.captions")).toEqual(["fr"])
})

test("a language change reaches every connected miniapp and re-subscribes transcription", () => {
  const {sent, rerouted} = host()
  language = "es-ES"
  for (const listener of languageListeners) listener("es-ES")
  expect(sent).toEqual([
    {to: "com.docs", payload: {type: "miniapp_language_change", language: "es-ES"}},
    {to: "com.captions", payload: {type: "miniapp_language_change", language: "es-ES"}},
  ])
  expect(rerouted()).toBe(1)
})
