/* eslint-disable no-restricted-imports -- Exercise the real gallery status projection behind the public engine API. */
import {engine} from "@mentra/engine"
import {act, fireEvent, render, screen, within} from "@testing-library/react-native"
import {LinearGradient} from "expo-linear-gradient"
import type {ReactElement} from "react"
import {Dimensions, StyleSheet, TouchableOpacity, type TextProps, type ViewProps} from "react-native"

import glyphMap from "@assets/icons/tabler/glyph-map.json"
import {GalleryScreen} from "@/components/glasses/Gallery/GalleryScreen"
import {initI18n} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import {gallery} from "../../../../modules/engine/src/facades/gallery"
import {useGallerySyncStore} from "../../../../modules/engine/src/stores/gallerySync"

const INSETS = {top: 47, bottom: 34}
// What CapsuleMenu draws at the top right of a miniapp: an 80 x 32 pill, 8 below the top inset, 16 from the edge.
const CAPSULE = {width: 80, height: 32, top: INSETS.top + 8, side: 16}

type MockFile = {name: string; filePath: string; is_video?: boolean; width?: number; height?: number}
let mockFiles: Record<string, MockFile> = {}
let mockIcons: string[] = []
let mockWall: {
  data: unknown[]
  ListHeaderComponent: ReactElement
  ListFooterComponent: ReactElement<{style: {height: number}}>
  onScroll: (event: {nativeEvent: {contentOffset: {y: number}}}) => void
  scrollToOffset: jest.Mock
}

// Every effect the screen runs on focus, so a test can bring the screen back into focus.
const mockFocusEffects = new Set<() => void>()
jest.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void) => {
    mockFocusEffects.add(effect)
    require("react").useEffect(effect, [])
  },
}))
const refocus = () => act(() => mockFocusEffects.forEach((effect) => effect()))
// Another screen comes in front: each focus effect is undone, as when the screen loses the focus.
const blur = () =>
  act(() =>
    mockFocusEffects.forEach((effect) => {
      const undo = (effect as () => unknown)()
      if (typeof undo === "function") undo()
    }),
  )
// What the screen gives the capsule: its action and what a press of it does.
let mockCapsule: {
  packageName: string
  visibleOnRoutes?: string[]
  chrome?: {actions: {id: string; label: string; icon: string}[]}
  onChromePress?: (event: {type: "action"; id: string}) => void
}
jest.mock("@/stores/capsule", () => ({
  useRegisterCapsule: (registration: typeof mockCapsule) => {
    mockCapsule = registration
  },
}))
const capsuleActions = () => mockCapsule.chrome?.actions ?? []
jest.mock("expo-status-bar", () => ({
  StatusBar: ({style}: {style: string}) => {
    const {View} = require("react-native")
    return <View testID={`statusBar.${style}`} />
  },
}))
jest.mock("@shopify/flash-list", () => {
  const {useImperativeHandle} = require("react")
  const {View} = require("react-native")
  const scrollToOffset = jest.fn()
  return {
    FlashList: ({
      ref,
      ...props
    }: typeof mockWall & {ref: unknown; renderItem: (info: {item: unknown}) => ReactElement}) => {
      mockWall = {...props, scrollToOffset}
      useImperativeHandle(ref, () => ({scrollToOffset}))
      return (
        <View testID="wall">
          <View testID="wall-header">{props.ListHeaderComponent}</View>
          {props.data.map((item, index) => (
            <View key={index} testID="wall-row">
              {props.renderItem({item})}
            </View>
          ))}
        </View>
      )
    },
  }
})
// The screen makes its placeholder as it loads, before this file's variables exist: the mock keeps what it was given.
jest.mock("react-native-shimmer-placeholder", () => {
  const gradients: unknown[] = []
  return {
    gradients,
    createShimmerPlaceholder: (gradient: unknown) => {
      gradients.push(gradient)
      return () => null
    },
  }
})
jest.mock("react-native-share", () => ({__esModule: true, default: {open: jest.fn()}}))
jest.mock("@/components/ignite", () => {
  const {Text} = require("react-native")
  return {
    Text: ({text, children, ...props}: TextProps & {text?: string}) => <Text {...props}>{text ?? children}</Text>,
    Icon: ({name}: {name: string}) => {
      mockIcons.push(name)
      return null
    },
  }
})
jest.mock("@/components/ui/GlassView", () => {
  const {View} = require("react-native")
  return {__esModule: true, default: (props: ViewProps) => <View {...props} />}
})
jest.mock("@/components/glasses/Gallery/MediaViewer", () => ({
  MediaViewer: () => null,
  createMediaViewerSnapshot: jest.fn(),
}))
// The picture reports its own pixel size once it has "loaded", as the real one does.
jest.mock("@/components/glasses/Gallery/PhotoImage", () => {
  const {useEffect} = require("react")
  const {View} = require("react-native")
  return {
    PhotoImage: ({
      photo,
      style,
      onDimensions,
    }: ViewProps & {
      photo: {naturalWidth?: number; naturalHeight?: number}
      onDimensions: (...size: unknown[]) => void
    }) => {
      useEffect(() => {
        if (photo.naturalWidth && photo.naturalHeight) onDimensions(photo, photo.naturalWidth, photo.naturalHeight)
      }, [photo, onDimensions])
      return <View testID="photo" style={style} />
    },
  }
})
jest.mock("@/components/glasses/Gallery/validateGalleryFiles", () => ({
  validateGalleryFiles: async (entries: [string, unknown][]) =>
    entries.map(([name, file]) => ({name, file, status: "ok", shouldUnlink: false})),
}))
jest.mock("@/contexts/SaferAreaContext", () => ({
  useSaferAreaInsets: () => ({top: 47, bottom: 34, left: 0, right: 0}),
}))
jest.mock("@mentra/engine-host-internal", () => ({
  cameraRollExportCoordinator: {},
  localStorageService: {
    getDownloadedFiles: jest.fn(async () => mockFiles),
    convertToPhotoInfo: (file: (typeof mockFiles)[string]) => ({
      name: file.name,
      url: file.filePath,
      download: file.filePath,
      filePath: file.filePath,
      size: 1,
      modified: 1,
      is_video: file.is_video ?? false,
      duration: file.is_video ? 15000 : undefined,
      naturalWidth: file.width,
      naturalHeight: file.height,
    }),
  },
}))

const photos = (count: number, each: (index: number) => Partial<MockFile> = () => ({})) =>
  Object.fromEntries(
    Array.from({length: count}, (_, index) => {
      // Each test names its media apart: the screen remembers a picture's shape by name for the app's run.
      const name = `${expect.getState().currentTestName}-${index}.jpg`
      return [name, {name, filePath: `/photos/${name}`, ...each(index)}]
    }),
  )
const style = (element: {props: {style?: unknown}}) =>
  StyleSheet.flatten(element.props.style as never) as never as Record<string, number>
const open = async () => {
  render(<GalleryScreen viewShotRef={{current: null}} />)
  await act(async () => {})
}
/** Each row of the wall as it is drawn: its height, and its tiles' widths. */
const rows = () =>
  screen.getAllByTestId("wall-row").map((row) => {
    const tiles = within(row)
      .getAllByTestId("photo")
      .map((tile) => style(tile))
    return {height: tiles[0].height, widths: tiles.map((tile) => tile.width)}
  })
const {width: SCREEN_WIDTH, height: SCREEN_HEIGHT} = Dimensions.get("window")

beforeAll(async () => {
  await initI18n()
})

beforeEach(() => {
  mockFiles = photos(7)
  mockIcons = []
  jest.useRealTimers()
  useGallerySyncStore.getState().reset()
  Object.assign(engine.gallery, {
    status: jest.fn(gallery.status),
    onStatus: jest.fn(gallery.onStatus),
    clearGlassesGalleryStatus: jest.fn(),
  })
  useNavigationStore.setState({push: jest.fn()})
})

test("the title and counts are the first of the wall's content, so they scroll away and leave the photos the screen", async () => {
  mockFiles = photos(7, (index) => ({is_video: index === 2}))
  await open()

  const header = within(screen.getByTestId("wall-header"))
  expect(header.getByText("Gallery")).toBeTruthy()
  expect(header.getByText("6 photos · 1 video")).toBeTruthy()
  // Nowhere else: nothing with the title stays behind when the wall scrolls.
  expect(screen.getAllByText("Gallery")).toHaveLength(1)
  // The home screen's tile is also called Gallery, so the open screen's title has its own name.
  expect(screen.getByRole("header", {name: "Glasses Gallery"})).toBeTruthy()
  // The screen has no top inset of its own: the header starts below the status bar and the floating controls.
  expect(style(header.getByTestId("gallery.header")).paddingTop).toBeGreaterThanOrEqual(CAPSULE.top + CAPSULE.height)
})

test("the wall is one unbroken run of rows that each fill the screen's width, a hairline apart", async () => {
  await open()

  const wall = rows()
  // Seven of the camera's 4:3 photos: three pairs, and the last one as wide as the screen.
  expect(wall.map((row) => row.widths.length)).toEqual([2, 2, 2, 1])
  for (const row of wall)
    expect(row.widths.reduce((sum, width) => sum + width, 0) + (row.widths.length - 1)).toBeCloseTo(SCREEN_WIDTH)
  expect(wall[0].widths[0] / wall[0].height).toBeCloseTo(4 / 3)
  expect(wall[3].widths[0]).toBeCloseTo(SCREEN_WIDTH)
  // Nothing between the rows but the hairline, and nothing at the sides.
  for (const row of screen.getAllByTestId("wall-row"))
    expect(style(row.children[0] as never)).toMatchObject({flexDirection: "row", gap: 1, marginBottom: 1})
  expect(style(screen.getByTestId("gallery.wall"))).not.toHaveProperty("marginHorizontal")
})

test("a picture's own shape is used the next time the wall is laid out, not while its rows are on screen", async () => {
  // A portrait and a square among the camera's photos.
  mockFiles = photos(5, (index) => [{}, {width: 1088, height: 1440}, {width: 1200, height: 1200}, {}, {}][index])
  await open()
  // Laid out in the camera's shape: nothing moves when the pictures load and report theirs.
  expect(rows()[0].widths[1] / rows()[0].height).toBeCloseTo(4 / 3)
  screen.unmount()

  await open()
  const wall = rows()
  const shapes = wall.flatMap((row) => (row.height < SCREEN_WIDTH ? row.widths.map((width) => width / row.height) : []))
  expect(shapes[0]).toBeCloseTo(4 / 3)
  expect(shapes[1]).toBeCloseTo(1088 / 1440)
  expect(shapes[2]).toBeCloseTo(1)
  for (const row of wall)
    expect(row.widths.reduce((sum, width) => sum + width, 0) + (row.widths.length - 1)).toBeCloseTo(SCREEN_WIDTH)
})

test("a video's tile starts in the 4:3 of the thumbnail the glasses make for it", async () => {
  mockFiles = photos(2, () => ({is_video: true}))
  await open()

  expect(rows()[0].widths.map((width) => width / rows()[0].height)).toEqual([
    expect.closeTo(4 / 3),
    expect.closeTo(4 / 3),
  ])
})

test("while a sync is being prepared the wall shows a placeholder for each item on the glasses, not a blank screen", async () => {
  mockFiles = {}
  useGallerySyncStore.getState().setGlassesGalleryStatus(3, 1, 4, true)
  useGallerySyncStore.setState({syncState: "preparing"})
  await open()

  expect(screen.getByText("Gallery")).toBeTruthy()
  expect(screen.queryByText("No photos yet")).toBeNull()
  // Four placeholder tiles, two to a row.
  expect(screen.getAllByTestId("wall-row")).toHaveLength(2)
})

test("Gallery Settings is the capsule's action, its gear, and pressing it opens Gallery Settings", async () => {
  await open()

  expect(mockCapsule).toMatchObject({packageName: "com.mentra.camera", visibleOnRoutes: ["/asg/gallery"]})
  expect(capsuleActions()).toEqual([{id: "settings", label: "Gallery Settings", icon: "settings"}])
  // Gallery draws no gear of its own.
  expect(screen.queryByRole("button", {name: "Gallery Settings"})).toBeNull()

  act(() => mockCapsule.onChromePress?.({type: "action", id: "settings"}))
  expect(useNavigationStore.getState().push).toHaveBeenCalledWith("/asg/gallery-settings")
})

test("the capsule's gear is Gallery's only while Gallery is in front", async () => {
  await open()

  blur()
  expect(capsuleActions()).toEqual([])
  refocus()
  expect(capsuleActions()).toHaveLength(1)
})

test("nothing of Gallery's is at the top of the screen until photos are selected", async () => {
  await open()

  expect(screen.queryByTestId("gallery.topLeftControls")).toBeNull()
  expect(screen.queryAllByRole("button")).toEqual([])
  expect(style(screen.getByTestId("gallery.header")).paddingTop).toBeGreaterThanOrEqual(CAPSULE.top + CAPSULE.height)
})

test("an empty gallery still has its title and the capsule's gear, and no count", async () => {
  mockFiles = {}
  await open()

  expect(screen.getByText("Gallery")).toBeTruthy()
  expect(screen.queryByText(/\d (photo|video)/)).toBeNull()
  expect(screen.getByText("No photos yet")).toBeTruthy()
  expect(capsuleActions()).toHaveLength(1)
  expect(screen.queryByTestId("wall")).toBeNull()
})

test("selecting photos takes the gear out of the capsule and floats the selection's controls on its line", async () => {
  await open()

  fireEvent(screen.getAllByTestId("photo")[0], "longPress")

  expect(capsuleActions()).toEqual([])
  const controls = screen.getByTestId("gallery.topLeftControls")
  // Outside the wall, so they stay put while the photos scroll under them.
  expect(within(screen.getByTestId("wall")).queryByTestId("gallery.topLeftControls")).toBeNull()
  // The count of selected photos.
  expect(within(controls).getByText("1")).toBeTruthy()
  // The pill fills its 48-point row at the left, which is centred on the capsule's line: 8 points above and below it.
  expect(style(controls)).toMatchObject({
    position: "absolute",
    top: CAPSULE.top - 8,
    left: CAPSULE.side - 8,
    height: 48,
  })
  expect(style(controls)).not.toHaveProperty("right")
  expect(CAPSULE.top - 8 + 48 / 2).toBe(CAPSULE.top + CAPSULE.height / 2)
  const surface = style(within(controls).getByTestId("gallery.selectionSurface"))
  expect(surface).toMatchObject({top: 0, bottom: 0, borderRadius: 24})
  // Each of its three actions is a touch target of its own, at least 48 points each way.
  const actions = within(controls)
    .UNSAFE_getAllByType(TouchableOpacity)
    .map((action) => style(action))
  expect(actions).toHaveLength(3)
  for (const action of actions) {
    expect(action.height).toBe(48)
    expect(action.minWidth).toBeGreaterThanOrEqual(48)
  }
  expect(style(within(controls).getByText("1"))).toMatchObject({fontSize: 18})
  // The header stays where it is, so the photos do not jump.
  expect(within(screen.getByTestId("wall-header")).getByText("Gallery")).toBeTruthy()

  // Leaving the selection gives the capsule its gear again.
  fireEvent.press(within(controls).UNSAFE_getAllByType(TouchableOpacity)[0])
  expect(capsuleActions()).toHaveLength(1)
})

test("the Sync button is the card it was before the redesign, named for what it offers", async () => {
  useGallerySyncStore.getState().setGlassesGalleryStatus(2, 1, 3, true)
  await open()

  const sync = screen.getByLabelText("Sync 3 items")
  expect(sync).toBe(screen.getByTestId("gallery.syncControl"))
  expect(within(sync).getByText("Sync 3 items")).toBeTruthy()
  // The screen's width less its margins, 48 points above the bottom inset, on the theme's surface with a border.
  expect(style(sync)).toMatchObject({
    position: "absolute",
    left: 24,
    right: 24,
    bottom: INSETS.bottom + 48,
    borderRadius: 16,
    borderWidth: 1,
    paddingVertical: 24,
    paddingHorizontal: 24,
  })
  expect(style(within(sync).getByText("Sync 3 items"))).toMatchObject({fontSize: 16, fontWeight: "600"})
  // The wall runs to the bottom of the screen under the button. It ends with the space the button takes, at
  // whatever height it is laid out, so its last row can be scrolled clear of it and no further.
  expect(mockWall.ListFooterComponent.props.style.height).toBe(INSETS.bottom + 48 + 72 + 8)
  act(() => fireEvent(sync, "layout", {nativeEvent: {layout: {height: 90}}}))
  expect(mockWall.ListFooterComponent.props.style.height).toBe(INSETS.bottom + 48 + 90 + 8)
})

test("with no Sync button the wall ends at the navigation bar, and nothing offers a way back to the top", async () => {
  await open()

  expect(mockWall.ListFooterComponent.props.style.height).toBe(INSETS.bottom)
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: SCREEN_HEIGHT + 1}}}))
  expect(screen.queryByRole("button", {name: "Back to top"})).toBeNull()
})

test("the wall starts at the top when Gallery is opened again, and stays put after Gallery Settings", async () => {
  mockFocusEffects.clear()
  await open()
  mockWall.scrollToOffset.mockClear()

  // Back from Gallery Settings: the wall is where it was left.
  act(() => mockCapsule.onChromePress?.({type: "action", id: "settings"}))
  refocus()
  expect(mockWall.scrollToOffset).not.toHaveBeenCalled()

  // Opened again after being closed or minimised: back at the top, without an animation.
  refocus()
  expect(mockWall.scrollToOffset).toHaveBeenCalledWith({offset: 0, animated: false})
})

test("the count's line is there before the count, so the wall does not move when it arrives", async () => {
  mockFiles = {}
  await open()

  // A space lays the line out at its full height, whatever the text size.
  expect(screen.getByTestId("gallery.counts").props.children).toBe(" ")
})

test("the header scrolls with the wall unchanged, under a cover that hides its text behind the controls and never the photos", async () => {
  await open()
  const HEADER = INSETS.top + 8 + 32 + 16 + 42 + 20 + 16
  const COVER = INSETS.top + 8 + 32 + 8
  act(() => fireEvent(screen.getByTestId("gallery.header"), "layout", {nativeEvent: {layout: {height: HEADER}}}))
  const header = () =>
    JSON.stringify([
      screen.getByTestId("gallery.header").props.style,
      screen.getByTestId("gallery.headerText").props.style,
    ])
  const atRest = header()
  // The text carries no opacity or transform at all.
  expect(screen.getByTestId("gallery.headerText").props.style).toBeUndefined()

  // Nothing about the header depends on the offset: every point of the scroll, the old fade's start and end
  // included, leaves its position and opacity exactly as they were, so it can only move one for one with the wall.
  for (let y = 0; y <= 40; y += 1) {
    act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y}}}))
    expect(header()).toBe(atRest)
    // The page's background covers the status bar and the row of controls, so the title is never seen under them.
    expect(style(screen.getByTestId("gallery.headerCover").children[0] as never)).toMatchObject({height: COVER})
  }

  // The cover rests in place while the header's lower edge is below it, then rides up with that edge, point for
  // point, so it never reaches over the photos.
  const coverShift = () =>
    JSON.parse(JSON.stringify(style(screen.getByTestId("gallery.headerCover")).transform))[0].translateY
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: HEADER - COVER - 8}}}))
  expect(coverShift()).toBe(0)
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: HEADER - COVER - 7}}}))
  expect(coverShift()).toBe(-1)
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: HEADER}}}))
  expect(coverShift()).toBe(-(COVER + 8))

  // While only the header is under the status bar it keeps its dark icons.
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: HEADER - INSETS.top}}}))
  expect(screen.queryByTestId("statusBar.light")).toBeNull()
  // As soon as the first row passes under the status bar its icons turn light, over the shade.
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: HEADER - INSETS.top + 1}}}))
  expect(screen.getByTestId("statusBar.light")).toBeTruthy()
  expect(screen.getByTestId("gallery.statusBarShade")).toBeTruthy()

  // Back at the top the cover is in place again.
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: 0}}}))
  expect(coverShift()).toBe(0)
})

test("while photos are being selected the offer to sync steps aside", async () => {
  useGallerySyncStore.getState().setGlassesGalleryStatus(2, 1, 3, true)
  await open()
  expect(screen.getByLabelText("Sync 3 items")).toBeTruthy()

  fireEvent(screen.getAllByTestId("photo")[0], "longPress")
  expect(screen.queryByLabelText("Sync 3 items")).toBeNull()
})

test("a selected tile is dimmed in a frame, and a video keeps its duration while selecting", async () => {
  mockFiles = photos(3, (index) => ({is_video: index === 0}))
  await open()
  expect(screen.getByText("0:15")).toBeTruthy()

  fireEvent(screen.getAllByTestId("photo")[0], "longPress")

  expect(screen.getByText("0:15")).toBeTruthy()
  expect(screen.getAllByTestId("gallery.selectedTile")).toHaveLength(1)
})

test("every icon the screen draws is in the app's icon font", async () => {
  // Media waiting on the glasses brings up the Sync pill, with its icon; a video has its play mark.
  useGallerySyncStore.getState().setGlassesGalleryStatus(2, 1, 3, true)
  mockFiles = photos(7, (index) => ({is_video: index === 1}))
  await open()
  act(() => mockWall.onScroll({nativeEvent: {contentOffset: {y: SCREEN_HEIGHT + 1}}}))
  fireEvent(screen.getAllByTestId("photo")[0], "longPress")
  screen.unmount()
  mockFiles = {}
  useGallerySyncStore.getState().reset()
  await open()

  expect([...new Set(mockIcons)].sort()).toEqual([
    "check",
    "circle",
    "download",
    "photo",
    "player-play-filled",
    "share",
    "trash",
    "x",
  ])
  for (const name of mockIcons) expect(glyphMap).toHaveProperty(name)
})

test("the loading placeholders shimmer with the gradient component", () => {
  expect(LinearGradient).toBeDefined()
  expect(jest.requireMock("react-native-shimmer-placeholder").gradients).toEqual([LinearGradient])
})
