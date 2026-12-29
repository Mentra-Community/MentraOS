import {loopingArcDash} from "./loopingArc"

/** Whether the point `at` along a shape `length` long is inside a dash, the pattern shifted by `offset`. */
function drawn(dash: string, length: number, offset: number, at: number): boolean {
  const [on, off] = dash.split(" ").map(Number)
  const period = on + off
  const p = (((at + offset) % period) + period) % period
  return p < on
}

describe("loopingArcDash", () => {
  const length = 2 * Math.PI * 25.5

  it("repeats exactly once per lap", () => {
    const [on, off] = loopingArcDash(length, 0.28).split(" ").map(Number)
    expect(on + off).toBeCloseTo(length, 9)
    expect(on / length).toBeCloseTo(0.28, 9)
  })

  it("draws the same arc a lap later, so the turn has no seam", () => {
    const dash = loopingArcDash(length, 0.28)
    for (let i = 0; i < 100; i++) {
      const at = (length * i) / 100 + 0.01
      expect(drawn(dash, length, length * 0.25, at)).toBe(drawn(dash, length, length * 0.25 - length, at))
    }
  })

  it("keeps the whole arc as it crosses the shape's start", () => {
    const dash = loopingArcDash(length, 0.28)
    // Near the end of a lap the arc straddles the start: part at the end of the shape, the rest at its beginning.
    const offset = -0.9 * length
    let shown = 0
    for (let i = 0; i < 1000; i++) if (drawn(dash, length, offset, (length * (i + 0.5)) / 1000)) shown++
    expect(shown / 1000).toBeCloseTo(0.28, 2)
  })
})
