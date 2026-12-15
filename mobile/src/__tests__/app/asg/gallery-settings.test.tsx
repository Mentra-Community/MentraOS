/* eslint-disable no-restricted-imports -- Exercise the real gallery status projection behind the public engine API. */
import {engine, SETTINGS} from "@mentra/engine"
import {act, fireEvent, render, screen} from "@testing-library/react-native"
import type {ReactNode} from "react"
import {StyleSheet} from "react-native"

import AsgGallerySettings from "@/app/asg/gallery-settings"
import MiniappGallerySettings from "@/app/miniapps/gallery/gallery-settings"
import {useNavigationStore} from "@/stores/navigation"
import {gallery} from "../../../../modules/engine/src/facades/gallery"
import {useGallerySyncStore} from "../../../../modules/engine/src/stores/gallerySync"

const INSETS = {bottom: 48}
let mockFiles: Record<string, {size: number; is_video: boolean}> = {}
let mockStats: Record<string, string> = {}
jest.mock("@/components/settings/SettingsList", () => ({
  ...jest.requireActual("@/components/settings/SettingsList"),
  SettingsStat: ({label, value}: {label: string; value: string}) => {
    mockStats[label] = value
    return null
  },
}))
jest.mock("@/components/glasses/Gallery/GalleryCameraRollSetting", () => ({GalleryCameraRollSetting: () => null}))
jest.mock("@/components/ui/GlassView", () => {
  const {View} = require("react-native")
  return {__esModule: true, default: View}
})
jest.mock("react-native-gesture-handler", () => {
  const gesture: Record<string, unknown> = new Proxy({}, {get: () => () => gesture})
  return {
    Gesture: {Pan: () => gesture, Tap: () => gesture, Race: () => gesture},
    GestureDetector: ({children}: {children: ReactNode}) => children,
  }
})
jest.mock("@/contexts/SaferAreaContext", () => ({
  useSaferAreaInsets: () => ({top: 47, bottom: 48, left: 0, right: 0}),
}))
jest.mock("@mentra/engine-host-internal", () => ({
  cameraRollExportCoordinator: {},
  // The Screen asks which side has a status column: none on this phone.
  sideColumnEdge: jest.requireActual("../../../../modules/engine/src/utils/miniappGlobalsScript").sideColumnEdge,
  localStorageService: {getDownloadedFiles: jest.fn(async () => mockFiles)},
}))

const onGlasses = () => [mockStats["glasses:photosOnGlasses"], mockStats["glasses:videosOnGlasses"]]
const style = (element: {props: {style?: unknown}}) =>
  StyleSheet.flatten(element.props.style as never) as never as Record<string, number>

describe.each([
  ["ASG", AsgGallerySettings],
  ["miniapp", MiniappGallerySettings],
])("%s gallery settings", (_name, Screen) => {
  beforeEach(() => {
    mockFiles = {}
    mockStats = {}
    useGallerySyncStore.getState().reset()
    jest.mocked(engine.glasses.status).mockReturnValue({...engine.glasses.status(), state: "connected"})
    Object.assign(engine.gallery, {
      status: jest.fn(gallery.status),
      onStatus: jest.fn(gallery.onStatus),
      refreshStatus: jest.fn(async () => {}),
    })
  })

  it("shows reported counts, updates while open, and displays zero for empty glasses", async () => {
    useGallerySyncStore.getState().setGlassesGalleryStatus(2, 1, 3, true)
    render(<Screen />)
    await act(async () => {})
    expect(onGlasses()).toEqual(["2", "1"])
    expect(engine.gallery.refreshStatus).toHaveBeenCalledTimes(1)
    act(() => {
      useGallerySyncStore.getState().setGlassesGalleryStatus(3, 2, 5, true)
    })
    expect(onGlasses()).toEqual(["3", "2"])
    act(() => {
      useGallerySyncStore.getState().setGlassesGalleryStatus(0, 0, 0, false)
    })
    expect(onGlasses()).toEqual(["0", "0"])
  })

  it("does not display stale counts or query glasses when disconnected", async () => {
    jest.mocked(engine.glasses.status).mockReturnValue({...engine.glasses.status(), state: "disconnected"})
    useGallerySyncStore.getState().setGlassesGalleryStatus(2, 1, 3, true)
    render(<Screen />)
    await act(async () => {})
    expect(onGlasses()).toEqual(["—", "—"])
    expect(engine.gallery.refreshStatus).not.toHaveBeenCalled()
  })

  it("keeps connected counts unknown until a summary arrives", async () => {
    render(<Screen />)
    await act(async () => {})
    expect(onGlasses()).toEqual(["—", "—"])
    act(() => {
      useGallerySyncStore.getState().setGlassesGalleryStatus(0, 0, 0, false)
    })
    expect(onGlasses()).toEqual(["0", "0"])
  })

  it("counts the phone's photos, videos and storage", async () => {
    mockFiles = {a: {size: 1024 * 1024, is_video: false}, b: {size: 512 * 1024, is_video: true}}
    render(<Screen />)
    await act(async () => {})
    expect(mockStats).toMatchObject({
      "glasses:photosOnPhone": "1",
      "glasses:videosOnPhone": "1",
      "glasses:storageUsed": "1.5 MB",
    })
  })

  it("is a page of the Sync and Storage groups under its title, with no camera settings", async () => {
    await act(async () => {
      await engine.settings.set(SETTINGS.default_wearable.key, "Mentra Live", false)
    })
    render(<Screen />)
    await act(async () => {})
    // The title reads Settings under the eyebrow; its name is the page's, as Gallery's button for it is.
    expect(screen.getByText("glasses:gallerySettingsTitle").props.accessibilityLabel).toBe("glasses:gallerySettings")
    for (const group of ["glasses:gallerySettingsSync", "glasses:gallerySettingsStorage"])
      expect(screen.getByText(group)).toBeTruthy()
    // Camera Settings are in Settings' glasses section, even for glasses with a camera and an action button.
    expect(screen.queryByText("settings:cameraSettings")).toBeNull()
    expect(screen.queryAllByRole("radio")).toHaveLength(0)
    screen.unmount()
  })

  it("lets its last row scroll clear of the system's navigation bar, and keeps its text below the row of floating controls", async () => {
    render(<Screen />)
    await act(async () => {})
    const scroller = screen.UNSAFE_getByType(require("react-native").ScrollView)
    expect(style({props: {style: scroller.props.contentContainerStyle}}).paddingBottom).toBe(INSETS.bottom + 24)
    // The Back button is on the host capsule's line: 8 below the status bar, 32 high. The page scrolls below it.
    expect(style(scroller).marginTop).toBeGreaterThanOrEqual(8 + 32)
  })

  it("goes back with the floating Back button", async () => {
    const goBack = jest.fn()
    useNavigationStore.setState({goBack})
    render(<Screen />)
    await act(async () => {})
    const back = screen.getByTestId("navigation.back")
    expect(back.props.accessibilityLabel).toBe("common:back")
    fireEvent.press(back)
    expect(goBack).toHaveBeenCalledTimes(1)
  })

  it("offers Delete All Photos as a text button, only when the phone has media", async () => {
    render(<Screen />)
    await act(async () => {})
    expect(screen.getByRole("button", {name: "glasses:deleteAllPhotos", disabled: true})).toBeTruthy()
    screen.unmount()

    mockFiles = {a: {size: 1, is_video: false}}
    render(<Screen />)
    await act(async () => {})
    expect(screen.getByRole("button", {name: "glasses:deleteAllPhotos", disabled: false})).toBeTruthy()
  })
})

it("both routes open the one Gallery Settings screen", () => {
  expect(MiniappGallerySettings).toBe(AsgGallerySettings)
})
