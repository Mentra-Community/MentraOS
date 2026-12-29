/**
 * The Gallery's photo wall: media packed into justified rows. A row holds a few tiles in their own aspect ratios,
 * scaled together so the row fills the screen's width exactly.
 */

export interface JustifiedRowOptions {
  /** The width every row fills. */
  width: number
  /** The space between two tiles of a row. */
  gap: number
  /** The height a row aims for before it is scaled to fill the width. */
  targetRowHeight: number
  /** The tallest a row may be. A row that would be taller keeps this height, and its tiles are cropped to it. */
  maxRowHeight: number
}

export interface JustifiedTile<T> {
  item: T
  width: number
}

export interface JustifiedRow<T> {
  height: number
  tiles: JustifiedTile<T>[]
}

// A tile is never narrower than a 1:2 portrait or wider than a 4:1 panorama; media beyond that is cropped to it.
const MIN_ASPECT_RATIO = 0.5
const MAX_ASPECT_RATIO = 4

const usable = (aspectRatio: number) =>
  Number.isFinite(aspectRatio) && aspectRatio > 0
    ? Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, aspectRatio))
    : 1

/**
 * Pack items into rows in order. Items join a row until it would be shorter than the target height; the row then
 * ends before or after that item, whichever lands nearer the target, and is scaled to the full width. Whatever is
 * left at the end makes a last row that fills the width too, so no row has an empty end: a single tall photo left
 * over is as wide as the screen and cropped to the maximum height.
 */
export function justifyRows<T>(
  items: readonly T[],
  aspectRatioOf: (item: T) => number,
  {width, gap, targetRowHeight, maxRowHeight}: JustifiedRowOptions,
): JustifiedRow<T>[] {
  const rows: JustifiedRow<T>[] = []
  if (width <= 0) return rows
  const total = (ratios: number[]) => ratios.reduce((sum, ratio) => sum + ratio, 0)
  // The height at which these aspect ratios, side by side with their gaps, are exactly as wide as the row.
  const fill = (ratios: number[]) => (width - gap * (ratios.length - 1)) / total(ratios)
  const close = (rowItems: T[], ratios: number[]) => {
    // The tiles share the row's width in proportion to their shapes, whether or not its height was capped.
    const tilesWidth = width - gap * (ratios.length - 1)
    rows.push({
      height: Math.min(fill(ratios), maxRowHeight),
      tiles: rowItems.map((item, index) => ({item, width: (tilesWidth * ratios[index]) / total(ratios)})),
    })
  }

  let rowItems: T[] = []
  let ratios: number[] = []
  for (const item of items) {
    rowItems.push(item)
    ratios.push(usable(aspectRatioOf(item)))
    const height = fill(ratios)
    if (height > targetRowHeight) continue
    const shorter = ratios.slice(0, -1)
    if (
      shorter.length > 0 &&
      fill(shorter) - targetRowHeight < targetRowHeight - height &&
      fill(shorter) <= maxRowHeight
    ) {
      close(rowItems.slice(0, -1), shorter)
      rowItems = [item]
      ratios = ratios.slice(-1)
    } else {
      close(rowItems, ratios)
      rowItems = []
      ratios = []
    }
  }
  if (rowItems.length > 0) close(rowItems, ratios)
  return rows
}
