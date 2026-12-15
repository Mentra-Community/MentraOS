import {homeGridColumns} from "./homeGridColumns"

describe("homeGridColumns", () => {
  test("shows four columns on a phone and a foldable's cover screen", () => {
    expect(homeGridColumns(390)).toBe(4)
    expect(homeGridColumns(466)).toBe(4)
    expect(homeGridColumns(599)).toBe(4)
  })

  test("shows eight columns on a wider window, so Home's eight tiles are one row", () => {
    expect(homeGridColumns(600)).toBe(8)
    expect(homeGridColumns(669)).toBe(8)
    expect(homeGridColumns(951)).toBe(8)
    expect(homeGridColumns(1366)).toBe(8)
  })
})
