jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  getPendingResultAsync: jest.fn(),
}))

jest.mock("@/services/phonePhotoFile", () => ({
  preparePhonePhoto: jest.fn(async (picture: {uri: string; width: number; height: number}, maxLongSide?: number) => ({
    fileUri: `${picture.uri}.prepared`,
    width: maxLongSide ?? picture.width,
    height: picture.height,
    size: 123,
  })),
}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: jest.fn()}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))

import * as ImagePicker from "expo-image-picker"
import {AppState, Platform} from "react-native"

import {preparePhonePhoto} from "@/services/phonePhotoFile"
import showAlert from "@/utils/AlertUtils"

import {takePhonePhoto} from "./phonePhoto"

const mockPicker = ImagePicker as unknown as Record<string, jest.Mock>
let mockAppStateListener: ((state: string) => void) | undefined
const setPlatform = (os: string) => Object.defineProperty(Platform, "OS", {value: os, configurable: true})
const mockPrepare = preparePhonePhoto as jest.Mock
const mockAlert = showAlert as unknown as jest.Mock

const PICTURE = {uri: "file:///cache/ImagePicker/1.jpg", width: 4032, height: 3024}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockPrepare.mockImplementation(
    async (picture: {uri: string; width: number; height: number}, maxLongSide?: number) => ({
      fileUri: `${picture.uri}.prepared`,
      width: maxLongSide ?? picture.width,
      height: picture.height,
      size: 123,
    }),
  )
  setPlatform("android")
  mockAppStateListener = undefined
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_event: string, listener: (state: string) => void) => {
    mockAppStateListener = listener
    return {remove: () => (mockAppStateListener = undefined)}
  }) as never)
  mockPicker.getCameraPermissionsAsync.mockResolvedValue({granted: true, canAskAgain: true})
  mockPicker.getPendingResultAsync.mockResolvedValue(null)
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it("takes the photo with the phone's camera app and hands back the prepared file", async () => {
  mockPicker.launchCameraAsync.mockResolvedValue({canceled: false, assets: [PICTURE]})
  await expect(takePhonePhoto({maxLongSide: 2560})).resolves.toEqual({
    fileUri: "file:///cache/ImagePicker/1.jpg.prepared",
    width: 2560,
    height: 3024,
    size: 123,
  })
  expect(mockPicker.launchCameraAsync).toHaveBeenCalledWith(expect.objectContaining({mediaTypes: ["images"]}))
  expect(mockPrepare).toHaveBeenCalledWith(PICTURE, 2560)
})

it("a camera closed without a photo is cancelled", async () => {
  setPlatform("ios")
  mockPicker.launchCameraAsync.mockResolvedValue({canceled: true, assets: null})
  await expect(takePhonePhoto({})).resolves.toEqual({cancelled: true})
  expect(mockPrepare).not.toHaveBeenCalled()
})

it("asks for the camera once, and when refused for good offers Settings and fails as PERMISSION_DENIED", async () => {
  mockPicker.getCameraPermissionsAsync.mockResolvedValue({granted: false, canAskAgain: true})
  mockPicker.requestCameraPermissionsAsync.mockResolvedValue({granted: true})
  mockPicker.launchCameraAsync.mockResolvedValue({canceled: true, assets: null})
  await expect(takePhonePhoto({})).resolves.toEqual({cancelled: true})
  expect(mockPicker.requestCameraPermissionsAsync).toHaveBeenCalledTimes(1)

  mockPicker.getCameraPermissionsAsync.mockResolvedValue({granted: false, canAskAgain: false})
  await expect(takePhonePhoto({})).rejects.toMatchObject({code: "PERMISSION_DENIED"})
  expect(mockAlert).toHaveBeenCalledWith("phoneCamera:permissionTitle", "phoneCamera:permissionBody", expect.any(Array))
  expect(mockPicker.launchCameraAsync).toHaveBeenCalledTimes(1)
})

it("on Android, a photo whose launch was lost with the activity comes back from the pending result", async () => {
  // Android destroyed the Mentra App's activity: the launch never answers.
  mockPicker.launchCameraAsync.mockReturnValue(new Promise(() => {}))
  mockPicker.getPendingResultAsync.mockResolvedValue({canceled: false, assets: [PICTURE]})
  const photo = takePhonePhoto({})
  await Promise.resolve()
  await Promise.resolve()
  mockAppStateListener!("background")
  mockAppStateListener!("active")
  await jest.advanceTimersByTimeAsync(1500)
  await expect(photo).resolves.toMatchObject({fileUri: "file:///cache/ImagePicker/1.jpg.prepared"})
  expect(mockAppStateListener).toBeUndefined()
})

it("on Android, a launch that answers itself is not replaced by the pending result", async () => {
  let answer!: (value: unknown) => void
  mockPicker.launchCameraAsync.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const photo = takePhonePhoto({})
  await Promise.resolve()
  await Promise.resolve()
  mockAppStateListener!("background")
  mockAppStateListener!("active")
  answer({canceled: true, assets: null})
  await jest.advanceTimersByTimeAsync(1500)
  await expect(photo).resolves.toEqual({cancelled: true})
  expect(mockPicker.getPendingResultAsync).not.toHaveBeenCalled()
})

it("on Android, a pending error fails the photo as PHONE_CAMERA_FAILED", async () => {
  mockPicker.launchCameraAsync.mockReturnValue(new Promise(() => {}))
  mockPicker.getPendingResultAsync.mockResolvedValue({code: "ERR_CAMERA", message: "camera app crashed"})
  const failed = expect(takePhonePhoto({})).rejects.toMatchObject({
    code: "PHONE_CAMERA_FAILED",
    message: "camera app crashed",
  })
  await Promise.resolve()
  await Promise.resolve()
  mockAppStateListener!("background")
  mockAppStateListener!("active")
  await jest.advanceTimersByTimeAsync(1500)
  await failed
})

it("on Android, a camera closed with no photo after the activity was lost is cancelled, not left waiting", async () => {
  // The launch was lost with the activity, and Android keeps no pending result for a cancel.
  mockPicker.launchCameraAsync.mockReturnValue(new Promise(() => {}))
  mockPicker.getPendingResultAsync.mockResolvedValue(null)
  const photo = takePhonePhoto({})
  await Promise.resolve()
  await Promise.resolve()
  mockAppStateListener!("background")
  mockAppStateListener!("active")
  await jest.advanceTimersByTimeAsync(5000)
  await expect(photo).resolves.toEqual({cancelled: true})
  expect(mockAppStateListener).toBeUndefined()
})
