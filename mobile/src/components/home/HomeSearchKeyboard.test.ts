import {keyboardOnScroll, type ScrollKeyboard, type ScrollMoment} from "@/components/home/HomeSearchKeyboard"

const at = (y: number, more: Partial<ScrollMoment> = {}): ScrollMoment => ({
  y,
  contentHeight: 2000,
  viewportHeight: 800,
  byPerson: true,
  keyboardUp: true,
  ...more,
})

const run = (state: ScrollKeyboard, moments: ScrollMoment[]) => moments.map((m) => keyboardOnScroll(state, m))

describe("search keyboard while the results scroll", () => {
  it("goes once the person scrolls down, and comes back at the top", () => {
    const state = {dismissed: false, lastY: 0}
    expect(run(state, [at(4), at(20), at(60, {keyboardUp: false})])).toEqual([null, "dismiss", null])
    expect(run(state, [at(30, {keyboardUp: false}), at(0, {keyboardUp: false})])).toEqual([null, "show"])
    expect(state.dismissed).toBe(false)
  })

  it("stays up through a small bounce at the top", () => {
    const state = {dismissed: false, lastY: 0}
    expect(run(state, [at(6), at(10), at(3), at(0)])).toEqual([null, null, null, null])
  })

  it("doesn't come back when the list just stops being long enough to scroll", () => {
    const state = {dismissed: false, lastY: 0}
    run(state, [at(40)])
    expect(keyboardOnScroll(state, at(0, {contentHeight: 700, keyboardUp: false}))).toBeNull()
    expect(state.dismissed).toBe(true)
  })

  it("ignores scrolling the person didn't do", () => {
    const state = {dismissed: false, lastY: 0}
    expect(keyboardOnScroll(state, at(40, {byPerson: false}))).toBeNull()
    run(state, [at(50)])
    expect(keyboardOnScroll(state, at(0, {byPerson: false, keyboardUp: false}))).toBeNull()
  })

  it("leaves a keyboard the person put away alone", () => {
    const state = {dismissed: false, lastY: 0}
    expect(run(state, [at(40, {keyboardUp: false}), at(0, {keyboardUp: false})])).toEqual([null, null])
  })
})
