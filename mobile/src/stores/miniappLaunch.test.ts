import {
  consumeMiniappOpening,
  peekMiniappOpeningAnimation,
  setMiniappOpeningAnimation,
  useMiniappPresentationStore,
} from "./miniappLaunch"

it("replaces only the named miniapp surface", () => {
  const store = useMiniappPresentationStore
  store.setState({replacementGenerations: {}, revealedPackageName: "com.mentra.notes"})
  store.getState().replaceSurface("com.mentra.notes")
  const notesGeneration = store.getState().replacementGenerations["com.mentra.notes"]
  store.getState().replaceSurface("com.mentra.captions")
  expect(store.getState().replacementGenerations["com.mentra.notes"]).toBe(notesGeneration)
  expect(store.getState().revealedPackageName).toBe("com.mentra.notes")
  store.getState().replaceSurface("com.mentra.notes")
  expect(store.getState().replacementGenerations["com.mentra.notes"]).toBe(notesGeneration + 1)
  expect(store.getState().replacementGenerations["com.mentra.captions"]).toBe(1)
})

const card = {screenshot: "file:///shot.jpg", rect: {x: 10, y: 20, width: 200, height: 400, radius: 30}}

describe("miniapp opening animation", () => {
  it("opens from the switcher card it was given, once", () => {
    setMiniappOpeningAnimation("com.example.notes", "expand", card)
    expect(peekMiniappOpeningAnimation("com.example.notes")).toBe("expand")
    expect(consumeMiniappOpening("com.example.notes")).toEqual({animation: "expand", card})
    expect(consumeMiniappOpening("com.example.notes")).toEqual({animation: "zoom", card: null})
  })

  it("zooms when the switcher card had no screenshot to grow", () => {
    setMiniappOpeningAnimation("com.example.notes", "expand")
    expect(peekMiniappOpeningAnimation("com.example.notes")).toBe("zoom")
    expect(consumeMiniappOpening("com.example.notes")).toEqual({animation: "zoom", card: null})
  })

  it("is another miniapp's to take", () => {
    setMiniappOpeningAnimation("com.example.notes", "expand", card)
    expect(consumeMiniappOpening("com.example.other")).toEqual({animation: "zoom", card: null})
  })
})
