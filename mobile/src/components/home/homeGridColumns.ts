/** A window at least this wide shows the apps in eight columns. */
export const WIDE_HOME_WIDTH = 600

/**
 * How many columns of apps a window of this width shows: four on a phone and a foldable's cover screen, eight on a
 * wider one, like a foldable open. Home's eight tiles are then two rows of four or one row of eight, never a full row
 * with two tiles left over under it.
 */
export function homeGridColumns(windowWidth: number): number {
  return windowWidth >= WIDE_HOME_WIDTH ? 8 : 4
}
