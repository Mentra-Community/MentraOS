import {pickHomeApps} from "@/components/home/homeApps"

jest.mock("@/utils/storage", () => ({storage: {load: () => ({is_ok: () => false}), save: jest.fn()}}))

const never = () => 0
const names = (count: number) => Array.from({length: count}, (_, index) => `app.${index}`)

describe("pickHomeApps", () => {
  it("starts with Mentra's own miniapps in their order, six at most", () => {
    const installed = ["com.x.z", "com.mentra.notes", "com.mentra.call", "com.mentra.ai", ...names(6)]
    const {shown} = pickHomeApps({shown: [], seen: []}, installed, never)
    expect(shown).toHaveLength(6)
    expect(shown.slice(0, 3)).toEqual(["com.mentra.ai", "com.mentra.call", "com.mentra.notes"])
  })

  it("puts the retired defaults an upgraded phone kept after Docs and Gallery", () => {
    const installed = [
      "com.mentra.recorder",
      "com.mentra.livestreamer",
      "com.mentra.camera",
      "com.mentra.documentation",
    ]
    const {shown} = pickHomeApps({shown: [], seen: []}, [...installed, "com.mentra.notes"], never)
    expect(shown.slice(0, 3)).toEqual(["com.mentra.notes", "com.mentra.documentation", "com.mentra.camera"])
  })

  it("puts a newly installed miniapp first and drops the one opened longest ago", () => {
    const shown = names(6)
    const opened = (name: string) => (name === "app.3" ? 1 : 10)
    const next = pickHomeApps({shown, seen: shown}, [...shown, "new.app"], opened)
    expect(next.shown).toEqual(["new.app", "app.0", "app.1", "app.2", "app.4", "app.5"])
  })

  it("does not bring a dropped miniapp back as new", () => {
    const shown = names(6)
    const all = [...shown, "old.app"]
    expect(pickHomeApps({shown, seen: all}, all, never).shown).toEqual(shown)
  })

  it("fills a place an uninstall left with the most recently opened of the rest", () => {
    const shown = names(6)
    const all = [...shown, "a.rest", "b.rest"]
    const opened = (name: string) => (name === "b.rest" ? 5 : 0)
    const next = pickHomeApps(
      {shown, seen: all},
      all.filter((name) => name !== "app.2"),
      opened,
    )
    expect(next.shown).toEqual(["app.0", "app.1", "app.3", "app.4", "app.5", "b.rest"])
  })

  it("moves a promoted miniapp to the front", () => {
    const shown = names(6)
    const all = [...shown, "old.app"]
    const next = pickHomeApps({shown, seen: all}, all, (name) => (name === "app.5" ? 0 : 3), "old.app")
    expect(next.shown).toEqual(["old.app", "app.0", "app.1", "app.2", "app.3", "app.4"])
  })
})
