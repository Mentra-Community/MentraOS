import {justifyRows} from "./galleryLayout"

const options = {width: 390, gap: 1, targetRowHeight: 176, maxRowHeight: 390}
const rowsOf = (ratios: number[]) => justifyRows(ratios, (ratio) => ratio, options)
const widthOf = (row: {tiles: {width: number}[]}) =>
  row.tiles.reduce((sum, tile) => sum + tile.width, 0) + options.gap * (row.tiles.length - 1)

test("every row is exactly as wide as the screen, with each tile in its own aspect ratio", () => {
  const ratios = [4 / 3, 4 / 3, 16 / 9, 3 / 4, 3 / 4, 1, 4 / 3, 16 / 9, 16 / 9, 9 / 16, 4 / 3, 4 / 3, 3 / 4]
  const rows = rowsOf(ratios)

  expect(rows.flatMap((row) => row.tiles.map((tile) => tile.item))).toEqual(ratios)
  for (const row of rows) {
    expect(widthOf(row)).toBeCloseTo(390, 5)
    if (row.height < 390) for (const tile of row.tiles) expect(tile.width / row.height).toBeCloseTo(tile.item, 5)
  }
})

test("rows hold two or three ordinary photos and stay near the target height", () => {
  const rows = rowsOf(Array.from({length: 24}, (_, index) => [4 / 3, 3 / 4, 16 / 9, 1][index % 4]))

  for (const row of rows) {
    expect(row.tiles.length).toBeGreaterThanOrEqual(2)
    expect(row.tiles.length).toBeLessThanOrEqual(3)
    expect(row.height).toBeGreaterThan(176 * 0.6)
    expect(row.height).toBeLessThan(176 * 1.5)
  }
})

test("landscape photos from the glasses pair up two to a row", () => {
  const rows = rowsOf(Array(6).fill(4 / 3))

  expect(rows.map((row) => row.tiles.length)).toEqual([2, 2, 2])
  expect(rows[0].height).toBeCloseTo(389 / (8 / 3), 5)
})

test("a panorama has a row to itself, and nothing is wider than 4:1 or narrower than 1:2", () => {
  const [panorama] = rowsOf([6])
  expect(panorama.tiles).toHaveLength(1)
  expect(panorama.tiles[0].width).toBeCloseTo(390, 5)
  expect(panorama.height).toBeCloseTo(390 / 4, 5)

  const [tall] = rowsOf([0.1, 0.1, 0.1])
  expect(tall.tiles[0].width / tall.height).toBeCloseTo(0.5, 5)
})

test("a photo left over at the end fills the width, so no row has an empty end", () => {
  const landscape = rowsOf([4 / 3, 4 / 3, 4 / 3])
  expect(landscape.map((row) => row.tiles.length)).toEqual([2, 1])
  expect(landscape[1].tiles[0].width).toBeCloseTo(390, 5)
  expect(landscape[1].height).toBeCloseTo(390 / (4 / 3), 5)

  // A portrait as wide as the screen would be taller than it: it is cropped to the screen's width in height.
  const [portrait] = rowsOf([3 / 4])
  expect(portrait.tiles[0].width).toBeCloseTo(390, 5)
  expect(portrait.height).toBe(390)
})

test("an unknown aspect ratio is laid out as a square, and no width gives no rows", () => {
  expect(rowsOf([NaN, 0, -2]).flatMap((row) => row.tiles).length).toBe(3)
  const [row] = rowsOf([NaN, NaN])
  expect(row.tiles[0].width).toBeCloseTo(row.height, 5)
  expect(justifyRows([1], (ratio) => ratio, {...options, width: 0})).toEqual([])
})
