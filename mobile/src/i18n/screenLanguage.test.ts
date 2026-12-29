import {screenLanguage} from "./i18n"

test("the screens follow the person's language when wholly translated, else English", () => {
  expect(screenLanguage("uk-UA")).toBe("uk")
  expect(screenLanguage("en-GB")).toBe("en")
  // Spanish's file is partial: its screens would mix languages.
  expect(screenLanguage("es-ES")).toBe("en")
})
