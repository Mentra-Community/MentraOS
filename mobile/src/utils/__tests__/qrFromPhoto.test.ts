const mockScanFromURLAsync = jest.fn()
const mockLaunchImageLibraryAsync = jest.fn()
const mockShowAlert = jest.fn()

jest.mock("expo-camera", () => ({scanFromURLAsync: (...args: unknown[]) => mockScanFromURLAsync(...args)}))
jest.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: (...args: unknown[]) => mockLaunchImageLibraryAsync(...args),
}))
jest.mock("@/utils/AlertUtils", () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockShowAlert(...args),
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))

import {pickQrFromPhoto, showNoQrInPhotoAlert} from "@/utils/qrFromPhoto"

describe("pickQrFromPhoto", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, "warn").mockImplementation(() => {})
  })

  it("returns the QR text from the picked photo", async () => {
    mockLaunchImageLibraryAsync.mockResolvedValue({canceled: false, assets: [{uri: "file:///shot.png"}]})
    mockScanFromURLAsync.mockResolvedValue([{type: "qr", data: "miniapp://release?url=https%3A%2F%2Fx"}])

    await expect(pickQrFromPhoto()).resolves.toEqual({data: "miniapp://release?url=https%3A%2F%2Fx"})
    expect(mockScanFromURLAsync).toHaveBeenCalledWith("file:///shot.png", ["qr"])
    expect(mockLaunchImageLibraryAsync).toHaveBeenCalledWith(expect.objectContaining({mediaTypes: ["images"]}))
  })

  it("reports a cancelled picker without scanning", async () => {
    mockLaunchImageLibraryAsync.mockResolvedValue({canceled: true, assets: null})

    await expect(pickQrFromPhoto()).resolves.toEqual({cancelled: true})
    expect(mockScanFromURLAsync).not.toHaveBeenCalled()
  })

  it("reports a photo with no QR code", async () => {
    mockLaunchImageLibraryAsync.mockResolvedValue({canceled: false, assets: [{uri: "file:///cat.jpg"}]})
    mockScanFromURLAsync.mockResolvedValue([])

    await expect(pickQrFromPhoto()).resolves.toEqual({notFound: true})
  })

  it("treats a decoder failure as no QR code", async () => {
    mockLaunchImageLibraryAsync.mockResolvedValue({canceled: false, assets: [{uri: "file:///broken.heic"}]})
    mockScanFromURLAsync.mockRejectedValue(new Error("decode failed"))

    await expect(pickQrFromPhoto()).resolves.toEqual({notFound: true})
  })

  it("shows the no-QR alert", () => {
    showNoQrInPhotoAlert()
    expect(mockShowAlert).toHaveBeenCalledWith("phoneCamera:noQrInPhotoTitle", "phoneCamera:noQrInPhotoBody", [
      expect.objectContaining({text: "OK"}),
    ])
  })
})
