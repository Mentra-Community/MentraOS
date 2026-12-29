/// <reference types="bun-types" />

import {beforeEach, expect, mock, test} from "bun:test"

const events: string[] = []
let saved = "en"
const available = new Set<string>(["en"])
let failDownload = false
let preferred = "en-US"
const modelFor: Record<string, string> = {"en-US": "en-kroko", "fr-FR": "fr", "es-ES": "es"}
const stt = {
  findModelForLanguage: (language: string) => (modelFor[language] ? {code: modelFor[language]} : undefined),
  getCurrentLanguageFromPreferences: mock(async () => saved),
  getCurrentLanguage: () => saved || "en-kroko",
  getLegacyReplacement: (code: string) => (code === "en" ? "en-kroko" : undefined),
  isModelAvailable: async (code: string) => available.has(code),
  downloadModel: mock(async (code: string, onProgress?: (p: {percentage: number}) => void) => {
    events.push(`download ${code}`)
    onProgress?.({percentage: 50})
    if (failDownload) throw new Error("offline")
    available.add(code)
  }),
  activateLanguage: mock(async (code: string) => {
    events.push(`activate ${code}`)
    saved = code
  }),
  deleteModel: mock(async (code: string) => {
    events.push(`delete ${code}`)
    available.delete(code)
  }),
}
mock.module("../STTModelManager", () => ({default: stt}))
mock.module("../preferredLanguage", () => ({
  preferredLanguage: () => preferred,
  onPreferredLanguageChange: () => () => {},
}))
const tts = {
  getCurrentLanguageFromPreferences: async () => "en",
  getCurrentLanguage: () => "en",
  getAvailableLanguages: () => ["en", "es", "uk"].map((code) => ({code})),
  isModelAvailable: async () => true,
  activateLanguage: mock(async (_code: string) => {}),
}
mock.module("../TTSModelManager", () => ({default: tts}))
const wakeWord = {
  code: "hey-mentra",
  isModelAvailable: mock(async () => true),
  downloadModel: mock(async () => {}),
}
mock.module("../WakeWordModelManager", () => ({default: wakeWord}))
const intentModel = {
  code: "intent-e5-small",
  isModelAvailable: mock(async () => true),
  downloadModel: mock(async () => {}),
}
mock.module("../intent/IntentModelManager", () => ({default: intentModel}))
const {OfflineSpeechModelService} = await import("../OfflineSpeechModelService")

function service() {
  return new (OfflineSpeechModelService as unknown as new () => InstanceType<typeof OfflineSpeechModelService>)()
}

beforeEach(() => {
  events.length = 0
  saved = "en"
  available.clear()
  available.add("en")
  failDownload = false
  preferred = "en-US"
  tts.activateLanguage.mockClear()
  wakeWord.isModelAvailable.mockImplementation(async () => true)
  wakeWord.downloadModel.mockClear()
  intentModel.isModelAvailable.mockImplementation(async () => true)
  intentModel.downloadModel.mockClear()
})

test("an old English selection keeps working until Kroko is downloaded, then moves and frees it", async () => {
  const statuses: string[] = []
  const svc = service()
  svc.subscribe((status) => status && statuses.push(`${status.kind}:${status.languageCode}:${status.stage}`))
  await svc.ensureSttModel()
  expect(events).toEqual(["download en-kroko", "activate en-kroko", "delete en"])
  expect(saved).toBe("en-kroko")
  expect(available.has("en")).toBe(false)
  expect(statuses).toContain("stt:en-kroko:downloading")
  expect(statuses.at(-1)).toBe("stt:en-kroko:complete")
})

test("an old English selection with a Spanish preference gets the Spanish model, then frees the old one", async () => {
  preferred = "es-ES"
  await service().ensureSttModel()
  expect(events).toEqual(["download es", "activate es", "delete en"])
  expect(saved).toBe("es")
})

test("a language change during a download fetches the new language's model next", async () => {
  saved = ""
  available.clear()
  const svc = service()
  stt.downloadModel.mockImplementationOnce(async (code: string) => {
    events.push(`download ${code}`)
    available.add(code)
    preferred = "es-ES" // the person picks Spanish mid-download
    void svc.ensureSttModel()
  })
  await svc.ensureSttModel()
  expect(events).toEqual(["download en-kroko", "download es", "activate es"])
  expect(saved).toBe("es")
})

test("a failed Kroko download leaves the old English model selected", async () => {
  failDownload = true
  await expect(service().ensureSttModel()).rejects.toThrow("offline")
  expect(saved).toBe("en")
  expect(available.has("en")).toBe(true)
  expect(events).toEqual(["download en-kroko"])
})

test("the on-device models follow the person's language; one with no model keeps the saved model", async () => {
  saved = ""
  available.clear()
  preferred = "fr-FR"
  await service().ensureSttModel()
  expect(events).toEqual(["download fr", "activate fr"])
  events.length = 0
  preferred = "uk-UA"
  await service().ensureSttModel()
  expect(events).toEqual(["activate fr"])
})

test("switching to a model already on the phone says it is ready, though nothing downloaded", async () => {
  saved = "en-kroko"
  available.add("fr")
  preferred = "fr-FR"
  const statuses: string[] = []
  const svc = service()
  svc.subscribe((status) => status && statuses.push(`${status.kind}:${status.languageCode}:${status.stage}`))
  await svc.ensureSttModel()
  expect(events).toEqual(["activate fr"])
  expect(statuses).toEqual(["stt:fr:complete"])
})

test("the on-device voice speaks the person's language", async () => {
  preferred = "es-ES"
  await service().ensureTtsModel()
  expect(tts.activateLanguage).toHaveBeenCalledWith("es")
})

test("the startup download includes the wake-word and intent models", async () => {
  saved = "fr"
  available.add("fr")
  wakeWord.isModelAvailable.mockImplementation(async () => false)
  intentModel.isModelAvailable.mockImplementation(async () => false)
  const statuses: string[] = []
  const svc = service()
  svc.subscribe((status) => status && statuses.push(`${status.kind}:${status.stage}`))
  await svc.ensureDefaultModels()
  expect(wakeWord.downloadModel).toHaveBeenCalledTimes(1)
  expect(intentModel.downloadModel).toHaveBeenCalledTimes(1)
  expect(statuses).toContain("wakeword:complete")
  expect(statuses).toContain("intent:downloading")
  expect(statuses.at(-1)).toBe("intent:complete")
})
