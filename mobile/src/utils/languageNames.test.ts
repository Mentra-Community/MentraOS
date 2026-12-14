// The global mock of the engine has no language names: the real ones, from the protocol.
jest.mock("@mentra/engine-host-internal", () => jest.requireActual("@mentra/cloud-protocol/languages"))

import {searchFinds, searchFindsLanguage} from "./languageNames"

describe("language search", () => {
  it("finds a language by its own name or its English name, ignoring case and accents", () => {
    expect(searchFindsLanguage("ESPA", "es")).toBe(true)
    expect(searchFindsLanguage("espanol", "es")).toBe(true)
    expect(searchFindsLanguage("span", "es-ES")).toBe(true)
    expect(searchFindsLanguage("укр", "uk")).toBe(true)
    expect(searchFindsLanguage("ukrainian", "uk-UA")).toBe(true)
    expect(searchFindsLanguage("francais", "fr")).toBe(true)
    expect(searchFindsLanguage("span", "uk")).toBe(false)
  })

  it("finds everything with an empty search", () => {
    expect(searchFinds("  ", ["Phone language (English)"])).toBe(true)
    expect(searchFinds("phone", ["Phone language (English)"])).toBe(true)
    expect(searchFinds("xyz", ["Phone language (English)", undefined])).toBe(false)
  })
})
