import {expect, test} from "bun:test"

import {inLanguage} from "./languages"

test("inLanguage picks the text for the language's primary subtag, else English", () => {
  const texts = {en: "Saved", es: "Guardado", uk: "Збережено"}
  expect(inLanguage(texts, "es-MX")).toBe("Guardado")
  expect(inLanguage(texts, "uk")).toBe("Збережено")
  expect(inLanguage(texts, "fr-FR")).toBe("Saved")
  // A Mentra App that doesn't say the person's language.
  expect(inLanguage(texts, null)).toBe("Saved")
})
