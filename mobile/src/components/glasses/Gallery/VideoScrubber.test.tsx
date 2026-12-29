import {act, fireEvent, render, screen} from "@testing-library/react-native"
import type {ReactNode} from "react"

import {sliderPosition} from "@/components/ui/sliderGestures"

import {VideoScrubber} from "./VideoScrubber"

// Gesture Handler's gestures need its native side. The test records the callbacks the scrubber gives the pan and
// the tap, and calls them as Gesture Handler would, with the events it sends: `x` is the touch within the
// scrubber's own view, `absoluteX` within the window.
type Handler = (...args: unknown[]) => void
const mockGestures: Record<"pan" | "tap", {enabled: boolean; on: Record<string, Handler>}> = {
  pan: {enabled: true, on: {}},
  tap: {enabled: true, on: {}},
}
jest.mock("react-native-gesture-handler", () => {
  const builder = (kind: "pan" | "tap") => () => {
    mockGestures[kind] = {enabled: true, on: {}}
    const gesture: Record<string, unknown> = new Proxy(
      {},
      {
        get: (_target, name: string) => (arg: unknown) => {
          if (name === "enabled") mockGestures[kind].enabled = arg as boolean
          else if (name.startsWith("on")) mockGestures[kind].on[name] = arg as Handler
          return gesture
        },
      },
    )
    return gesture
  }
  return {
    Gesture: {Pan: builder("pan"), Tap: builder("tap"), Race: () => ({})},
    GestureDetector: ({children}: {children: ReactNode}) => children,
  }
})
jest.mock("react-native-reanimated", () => ({runOnJS: (fn: unknown) => fn}))

// The scrubber is laid out 316 wide; its thumb is 16, so its centre travels 300, from x = 8 to x = 308.
const WIDTH = 316
const at = (fraction: number) => 8 + fraction * 300
// Where the gallery's pager has moved the page: the window x of a touch says nothing about where it is on the track.
const PAGE_OFFSET = 1200

const touch = (x: number) => ({x, absoluteX: x + PAGE_OFFSET})
const pan = (name: string, ...args: unknown[]) => act(() => mockGestures.pan.on[name](...args))
const tap = (name: string, ...args: unknown[]) => act(() => mockGestures.tap.on[name](...args))

/** A finger that goes down and lifts at x without moving: the pan begins and fails, and the tap ends. */
function tapAt(x: number) {
  pan("onBegin", touch(x))
  tap("onEnd", touch(x), true)
  pan("onFinalize", touch(x), false)
}

const callbacks = () => ({
  onSlidingStart: jest.fn(),
  onValueChange: jest.fn(),
  onSlidingComplete: jest.fn(),
  onSlidingCancel: jest.fn(),
})
const scrubber = () => screen.getByTestId("video-scrubber")
const now = () => scrubber().props.accessibilityValue.now

function renderScrubber(props: Partial<Parameters<typeof VideoScrubber>[0]> = {}) {
  const on = callbacks()
  render(<VideoScrubber value={0} minimumValue={0} maximumValue={60} {...on} {...props} />)
  fireEvent(scrubber(), "layout", {nativeEvent: {layout: {x: 0, y: 0, width: WIDTH, height: 48}}})
  return on
}

describe("tapping the track", () => {
  it.each([
    [0.25, 0.5],
    [0.5, 1],
    [0.75, 1.5],
  ])("on a 2 s video, a tap at %p of the track seeks to %p s", (fraction, seconds) => {
    const on = renderScrubber({maximumValue: 2})
    tapAt(at(fraction))
    expect(on.onSlidingComplete).toHaveBeenCalledTimes(1)
    expect(on.onSlidingComplete.mock.calls[0][0]).toBeCloseTo(seconds, 6)
    expect(on.onSlidingCancel).not.toHaveBeenCalled()
  })

  it("on a long video, a tap seeks to the exact point under the finger", () => {
    const on = renderScrubber({maximumValue: 600})
    tapAt(at(0.4))
    expect(on.onSlidingComplete.mock.calls[0][0]).toBeCloseTo(240, 6)
  })

  it("a tap on either end of the track, outside the thumb's travel, seeks to that end", () => {
    const on = renderScrubber({maximumValue: 2})
    tapAt(2)
    tapAt(WIDTH - 2)
    expect(on.onSlidingComplete.mock.calls.map(([value]) => value)).toEqual([0, 2])
  })

  it("a tap the tap gesture did not recognise seeks nowhere", () => {
    const on = renderScrubber({maximumValue: 2})
    pan("onBegin", touch(at(0.5)))
    tap("onEnd", touch(at(0.5)), false)
    pan("onFinalize", touch(at(0.5)), false)
    expect(on.onSlidingComplete).not.toHaveBeenCalled()
    expect(on.onSlidingCancel).toHaveBeenCalledTimes(1)
  })
})

describe("dragging the thumb", () => {
  it("follows the finger and seeks once, where the finger lifts", () => {
    const on = renderScrubber({value: 10})
    expect(now()).toBe(10)

    pan("onBegin", touch(at(0.25)))
    pan("onUpdate", touch(at(0.5)))
    expect(on.onSlidingStart).toHaveBeenCalledTimes(1)
    expect(on.onValueChange).toHaveBeenLastCalledWith(30)
    // The thumb is under the finger, not at the player's position.
    expect(now()).toBe(30)
    expect(on.onSlidingComplete).not.toHaveBeenCalled()

    pan("onUpdate", touch(at(0.9)))
    pan("onEnd", touch(at(0.9)))
    pan("onFinalize", touch(at(0.9)), true)
    expect(on.onSlidingComplete).toHaveBeenCalledTimes(1)
    expect(on.onSlidingComplete.mock.calls[0][0]).toBeCloseTo(54, 6)
    expect(on.onSlidingCancel).not.toHaveBeenCalled()
    expect(now()).toBe(10)
  })

  it("on a 2 s video, ends where the finger lifts", () => {
    const on = renderScrubber({maximumValue: 2})
    pan("onBegin", touch(at(0.1)))
    pan("onUpdate", touch(at(0.6)))
    pan("onEnd", touch(at(0.6)))
    pan("onFinalize", touch(at(0.6)), true)
    expect(on.onSlidingComplete.mock.calls[0][0]).toBeCloseTo(1.2, 6)
  })

  it("a touch that turns into something else is cancelled, and seeks nowhere", () => {
    const on = renderScrubber({value: 10})
    pan("onBegin", touch(at(0.5)))
    pan("onFinalize", touch(at(0.5)), false)
    expect(on.onSlidingCancel).toHaveBeenCalledTimes(1)
    expect(on.onSlidingComplete).not.toHaveBeenCalled()
    expect(now()).toBe(10)
  })
})

it("is at least 44 tall, a full touch target, while the track and thumb drawn in it stay thin", () => {
  renderScrubber()
  const styles = [scrubber().props.style].flat(Infinity) as ({height?: number} | false | undefined)[]
  const height = styles.reduce<number | undefined>((last, style) => (style && style.height) || last, undefined)
  expect(height).toBeGreaterThanOrEqual(44)
})

it("takes no touches while disabled or before the video's length is known", () => {
  const {rerender} = render(<VideoScrubber value={0} minimumValue={0} maximumValue={0} {...callbacks()} />)
  expect(mockGestures.pan.enabled).toBe(false)
  expect(mockGestures.tap.enabled).toBe(false)
  rerender(<VideoScrubber value={0} minimumValue={0} maximumValue={60} disabled {...callbacks()} />)
  expect(mockGestures.pan.enabled).toBe(false)
  rerender(<VideoScrubber value={0} minimumValue={0} maximumValue={60} {...callbacks()} />)
  expect(mockGestures.pan.enabled).toBe(true)
  expect(mockGestures.tap.enabled).toBe(true)
})

describe("sliderPosition", () => {
  it("maps x within the view, less the inset at each end, to 0..1", () => {
    expect(sliderPosition(158, 316, 8)).toBe(0.5)
    expect(sliderPosition(8, 316, 8)).toBe(0)
    expect(sliderPosition(308, 316, 8)).toBe(1)
    expect(sliderPosition(-50, 316, 8)).toBe(0)
    expect(sliderPosition(900, 316, 8)).toBe(1)
  })

  it("is at the start before the view has a width", () => {
    expect(sliderPosition(100, 0, 8)).toBe(0)
    expect(sliderPosition(NaN, 316, 8)).toBe(0)
  })
})
