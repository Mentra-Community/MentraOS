import {appDataProtection} from "@/services/dataProtection"

jest.mock("@mentra/entra-auth", () => ({__esModule: true, default: null}))

describe("appDataProtection", () => {
  it("allows everything where the build has no Microsoft module", async () => {
    const protection = appDataProtection(null)
    await expect(protection.canSaveToPhotoLibrary()).resolves.toBe(true)
    await expect(protection.canOpenFrom("files")).resolves.toBe(true)
    await expect(Promise.resolve(protection.showBlocked())).resolves.toBeUndefined()
  })

  it("asks the SDK each time, so the policy as it is now decides", async () => {
    const saves = [false, true]
    const source = {
      isSaveToPhotoLibraryAllowed: jest.fn(async () => saves.shift()!),
      isOpenFromAllowed: jest.fn(async (location: string) => location === "camera"),
      showSharingBlockedDialog: jest.fn(async () => {}),
    }
    const protection = appDataProtection(source)

    await expect(protection.canSaveToPhotoLibrary()).resolves.toBe(false)
    await expect(protection.canSaveToPhotoLibrary()).resolves.toBe(true)
    await expect(protection.canOpenFrom("files")).resolves.toBe(false)
    await expect(protection.canOpenFrom("camera")).resolves.toBe(true)
    expect(source.isOpenFromAllowed).toHaveBeenCalledWith("files")
    await protection.showBlocked()
    expect(source.showSharingBlockedDialog).toHaveBeenCalledTimes(1)
  })

  it("passes on a check that fails, for the caller to refuse", async () => {
    const protection = appDataProtection({
      isSaveToPhotoLibraryAllowed: async () => {
        throw new Error("SDK unavailable")
      },
      isOpenFromAllowed: async () => true,
      showSharingBlockedDialog: async () => {},
    })
    await expect(protection.canSaveToPhotoLibrary()).rejects.toThrow("SDK unavailable")
  })
})
