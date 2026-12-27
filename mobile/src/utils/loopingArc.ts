/**
 * The stroke dash for an arc that goes round a closed shape by its stroke's offset.
 *
 * The dash and its gap add up to exactly the shape's length, so the pattern repeats once per lap: moving the offset by
 * one length draws the same thing again, and the arc runs across the shape's start instead of sliding off its end and
 * reappearing at the beginning on every lap.
 */
export function loopingArcDash(length: number, share: number): string {
  const arc = length * share
  return `${arc} ${length - arc}`
}
