import {describe, expect, mock, test} from "bun:test"

import {fakeSession} from "@mentra/miniapp/testing"

import type {CaptionSettings} from "../../shared/types"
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

describe("Captions in the person's language", () => {
  test("by default it names no language, so the platform captions in the person's, and shows which one", async () => {
    const {fake, on, forLanguage} = session("es-ES")
    const controller = new CaptionsController(fake.session)
    await controller.start()
    fake.open()

    // No language and no hints: transcription favors the person's language (Spanish) by itself.
    expect(on).toHaveBeenCalledTimes(1)
    expect(forLanguage).not.toHaveBeenCalled()
    expect(fake.calls.some((call) => call.api === "transcription.configure")).toBe(false)
    expect(fake.last("captions:snapshot")?.settings).toMatchObject({language: "auto", myLanguage: "es-ES"})

    // The person switches to Ukrainian in the Mentra App: the screen hears it.
    fake.setLanguage("uk-UA")
    expect((fake.last("captions:settings-update") as CaptionSettings).myLanguage).toBe("uk-UA")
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
