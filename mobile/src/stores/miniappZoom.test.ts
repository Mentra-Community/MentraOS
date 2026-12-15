import {
  cardZoomFrame,
  dismissMiniappZoom,
  LINK_ZOOM_KEY,
  miniappIconRect,
  playMiniappZoomClose,
  playMiniappZoomOpen,
  registerMiniappIcon,
  setMiniappZoomOrigin,
  takeMiniappZoomOrigin,
  useMiniappZoomStore,
  visibleMiniappIcon,
  zoomFrom,
  zoomPhase,
  zoomProgress,
  zoomRectAt,
} from "./miniappZoom"

const WINDOW = {width: 400, height: 800}
const icon = (x: number, y: number, size = 50) =>
  ({getBoundingClientRect: () => ({x, y, width: size, height: size})}) as never

test("opening, the surface is the window's shape from the first frame: as wide as the icon, centred on it", () => {
  const from = {x: 100, y: 600, width: 50, height: 50, radius: 12}
  expect(zoomRectAt(0, from, WINDOW)).toEqual({x: 100, y: 575, width: 50, height: 100, radius: 12})
  expect(zoomRectAt(1, from, WINDOW)).toEqual({x: 0, y: 0, width: 400, height: 800, radius: 0})
  expect(zoomRectAt(0.5, from, WINDOW)).toEqual({x: 50, y: 287.5, width: 225, height: 450, radius: 6})
})

test("closing, it keeps the window's shape, then squares off into the icon at the end", () => {
  const from = {x: 100, y: 600, width: 50, height: 50, radius: 12}
  expect(zoomRectAt(0, from, WINDOW, true)).toEqual(from)
  expect(zoomRectAt(0.5, from, WINDOW, true)).toEqual(zoomRectAt(0.5, from, WINDOW))
  const r = zoomRectAt(0.1, from, WINDOW, true)
  expect(r.height / r.width).toBeLessThan(2)
  expect(r.height / r.width).toBeGreaterThan(1)
})

test("without an icon it grows from a box in the middle of the window", () => {
  const start = zoomRectAt(0, {x: 0, y: 0, width: 0, height: 0, radius: 0}, WINDOW)
  expect(start.x + start.width / 2).toBe(200)
  expect(start.y + start.height / 2).toBe(400)
})

test("an open's origin is taken once", () => {
  setMiniappZoomOrigin(LINK_ZOOM_KEY, {rect: {x: 1, y: 2, width: 24, height: 24, radius: 6}})
  expect(takeMiniappZoomOrigin(LINK_ZOOM_KEY)?.rect?.x).toBe(1)
  expect(takeMiniappZoomOrigin(LINK_ZOOM_KEY)).toBeNull()
})

test("an icon is measured where it is on screen, and not at all when it's off screen", () => {
  expect(miniappIconRect(icon(10, 20), 12, WINDOW)).toEqual({x: 10, y: 20, width: 50, height: 50, radius: 12})
  expect(miniappIconRect(icon(10, 900), 12, WINDOW)).toBeNull()
  expect(miniappIconRect(null, 12, WINDOW)).toBeNull()
})

test("a closing screen goes into the latest icon of it on screen, or nowhere once none is", () => {
  const unregisterTile = registerMiniappIcon("com.example.notes", {view: icon(10, 600), radius: 12})
  const unregisterRow = registerMiniappIcon("com.example.notes", {view: icon(30, 100, 24), radius: 6})
  expect(visibleMiniappIcon("com.example.notes", WINDOW)?.rect).toMatchObject({x: 30, y: 100, radius: 6})
  unregisterRow()
  expect(visibleMiniappIcon("com.example.notes", WINDOW)?.rect).toMatchObject({x: 10, y: 600, radius: 12})
  unregisterTile()
  expect(visibleMiniappIcon("com.example.notes", WINDOW)).toBeNull()
})

test("an open waits for the surface to start it, then fills the screen and hands over", () => {
  jest.useFakeTimers()
  const done = jest.fn()
  playMiniappZoomOpen("compositor", {rect: {x: 10, y: 20, width: 50, height: 50, radius: 12}}, "#123456", done)
  expect(zoomPhase.value).toBe("pending")
  expect(zoomFrom.value.width).toBe(50)
  const {started} = useMiniappZoomStore.getState()
  started!()
  // It moves from the next UI frame; Jest's withTiming then finishes at once.
  jest.advanceTimersByTime(50)
  jest.useRealTimers()
  expect(zoomProgress.value).toBe(1)
  expect(zoomPhase.value).toBe("open")
  expect(done).toHaveBeenCalledTimes(1)
  // A second "shown" (the icon's, after the wait ran out) doesn't play it again.
  started!()
  expect(done).toHaveBeenCalledTimes(1)
})

test("a close shrinks back to the icon and stays there until the screen has gone", () => {
  const done = jest.fn()
  jest.useFakeTimers()
  playMiniappZoomClose("compositor", {rect: {x: 10, y: 20, width: 50, height: 50, radius: 12}}, "#123456", done)
  // It is set up first, and starts moving two frames later.
  expect(zoomPhase.value).toBe("closing")
  expect(zoomProgress.value).toBe(1)
  jest.advanceTimersByTime(100)
  jest.useRealTimers()
  expect(zoomProgress.value).toBe(0)
  expect(zoomPhase.value).toBe("closed")
  expect(done).toHaveBeenCalledTimes(1)
})

describe("a zoom whose screen goes before it has handed over", () => {
  const origin = {rect: {x: 10, y: 20, width: 50, height: 50, radius: 12}}

  it("goes with it while it waits to start, and never plays", () => {
    jest.useFakeTimers()
    const done = jest.fn()
    playMiniappZoomOpen("link", origin, "#123456", done)
    const {started} = useMiniappZoomStore.getState()
    dismissMiniappZoom("link")
    expect(zoomPhase.value).toBe("idle")
    expect(useMiniappZoomStore.getState().started).toBeNull()
    // The surface had its start in hand already.
    started!()
    jest.advanceTimersByTime(50)
    jest.useRealTimers()
    expect(zoomPhase.value).toBe("idle")
    expect(done).not.toHaveBeenCalled()
  })

  it("goes with it once it fills the screen, where nothing else would take it down", () => {
    jest.useFakeTimers()
    playMiniappZoomOpen("link", origin, "#123456", jest.fn())
    useMiniappZoomStore.getState().started!()
    jest.advanceTimersByTime(50)
    jest.useRealTimers()
    expect(zoomPhase.value).toBe("open")
    dismissMiniappZoom("link")
    expect(zoomPhase.value).toBe("idle")
  })

  it("leaves another screen's zoom, and a close, alone", () => {
    jest.useFakeTimers()
    playMiniappZoomOpen("compositor", origin, "#123456", jest.fn())
    dismissMiniappZoom("link")
    expect(zoomPhase.value).toBe("pending")
    expect(useMiniappZoomStore.getState().started).not.toBeNull()
    playMiniappZoomClose("compositor", origin, "#123456", jest.fn())
    dismissMiniappZoom("compositor")
    expect(zoomPhase.value).toBe("closing")
    jest.advanceTimersByTime(100)
    jest.useRealTimers()
    expect(zoomPhase.value).toBe("closed")
  })
})

describe("cardZoomFrame", () => {
  // A card's screenshot box: narrower in proportion than the screen, as on the switcher.
  const card = {x: 60, y: 150, width: 240, height: 470, radius: 32}
  const onScreen = (frame: ReturnType<typeof cardZoomFrame>) => {
    const [tx, ty, sx, sy] = frame.clip as [
      {translateX: number},
      {translateY: number},
      {scaleX: number},
      {scaleY: number},
    ]
    const width = WINDOW.width * sx.scaleX
    const height = WINDOW.height * sy.scaleY
    // A transform scales about the view's centre.
    return {
      x: WINDOW.width / 2 + tx.translateX - width / 2,
      y: WINDOW.height / 2 + ty.translateY - height / 2,
      width,
      height,
      radius: frame.radius * sx.scaleX,
      imageScale: [
        sx.scaleX * (frame.image[0] as {scaleX: number}).scaleX,
        sy.scaleY * (frame.image[1] as {scaleY: number}).scaleY,
      ],
    }
  }

  it("starts on the card, its screenshot covering it unsquashed", () => {
    const at = onScreen(cardZoomFrame(0, card, WINDOW))
    expect(at.x).toBeCloseTo(card.x)
    expect(at.y).toBeCloseTo(card.y)
    expect(at.width).toBeCloseTo(card.width)
    expect(at.height).toBeCloseTo(card.height)
    expect(at.radius).toBeCloseTo(card.radius)
    // One scale for both axes: the larger of the two, as contentFit "cover" draws it on the card.
    expect(at.imageScale[0]).toBeCloseTo(at.imageScale[1])
    expect(at.imageScale[0]).toBeCloseTo(Math.max(card.width / WINDOW.width, card.height / WINDOW.height))
  })

  it("ends as the identity: the screenshot is the whole screen, square-cornered", () => {
    const frame = cardZoomFrame(1, card, WINDOW)
    expect(frame.clip).toEqual([{translateX: 0}, {translateY: 0}, {scaleX: 1}, {scaleY: 1}])
    expect(frame.image).toEqual([{scaleX: 1}, {scaleY: 1}])
    expect(frame.radius).toBe(0)
  })
})
