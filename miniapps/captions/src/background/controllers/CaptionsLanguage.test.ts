import {describe, expect, mock, test} from "bun:test"

import {fakeSession} from "@mentra/miniapp/testing"

import {CaptionsController} from "./CaptionsController"

/** A fake session in `language`, with its transcription subscriptions recorded (the fake keeps only their handlers). */
function session(language: "es-ES", stored: Record<string, string> = {}) {
  const fake = fakeSession({language})
  for (const [key, value] of Object.entries(stored)) fake.storage.set(key, value)
  const on = mock(() => () => {})
  const forLanguage = mock((_language: string) => () => {})
  Object.assign(fake.session.transcription, {on, forLanguage})
  return {fake, on, forLanguage}
}

describe("Captions' language", () => {
  test("by default it is Auto detect: it names no language and sets no hints, so any spoken language is captioned", async () => {
    const {fake, on, forLanguage} = session("es-ES")
    const controller = new CaptionsController(fake.session)
    await controller.start()
    fake.open()

    // No language and no hints: transcription detects the language spoken.
    expect(on).toHaveBeenCalledTimes(1)
    expect(forLanguage).not.toHaveBeenCalled()
    expect(fake.calls.some((call) => call.api === "transcription.configure")).toBe(false)
    expect(fake.last("captions:snapshot")?.settings).toMatchObject({language: "auto"})

    // The person switches the Mentra App to Ukrainian: Captions keeps detecting, without resubscribing.
    fake.setLanguage("uk-UA")
    expect(on).toHaveBeenCalledTimes(1)
    expect(forLanguage).not.toHaveBeenCalled()
    controller.stop()
  })

  test("a language picked in Captions still overrides it", async () => {
    const {fake, on, forLanguage} = session("es-ES", {language: "fr"})
    const controller = new CaptionsController(fake.session)
    await controller.start()
    expect(forLanguage.mock.calls[0]?.[0]).toBe("fr")
    expect(on).not.toHaveBeenCalled()
    controller.stop()
  })
})
