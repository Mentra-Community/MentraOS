import {describe, expect, mock, test} from "bun:test"

import {fakeSession} from "@mentra/miniapp/testing"

import type {TranslationSettings} from "../../shared/types"
import {TranslationController} from "./TranslationController"

/** A fake session in Spanish, with the translation targets it subscribes to recorded. */
function spanish(stored: Record<string, string> = {}) {
  const fake = fakeSession({language: "es-ES"})
  for (const [key, value] of Object.entries(stored)) fake.storage.set(key, value)
  const targets: string[] = []
  Object.assign(fake.session.translation, {
    to: mock((target: string) => {
      targets.push(target)
      return () => {}
    }),
  })
  return {fake, targets}
}

describe("Translation into the person's language", () => {
  test("by default it translates into the person's language, and follows when they change it", async () => {
    const {fake, targets} = spanish()
    const controller = new TranslationController(fake.session)
    await controller.start()
    fake.open()

    expect(targets).toEqual(["es-ES"])
    expect(fake.last("translation:snapshot")?.settings).toMatchObject({targetLanguage: "mine", myLanguage: "es-ES"})

    fake.setLanguage("uk-UA")
    expect(targets).toEqual(["es-ES", "uk-UA"])
    expect((fake.last("translation:settings-update") as TranslationSettings).myLanguage).toBe("uk-UA")
    controller.stop()
  })

  test("a target picked in Translation overrides it, and stays when the person's language changes", async () => {
    const {fake, targets} = spanish({targetLanguage: "fr"})
    const controller = new TranslationController(fake.session)
    await controller.start()
    fake.setLanguage("uk-UA")
    expect(targets).toEqual(["fr"])
    controller.stop()
  })
})
