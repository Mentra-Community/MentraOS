import {knownListingIconUrl, listingIconUrl, type DirectoryMiniapp} from "./miniappDirectory"

const listing = (packageName: string, iconUrl: string | null = null): DirectoryMiniapp => ({
  url: `https://miniapps.example.com/${packageName}/`,
  packageName,
  name: packageName,
  description: null,
  iconUrl,
})

const served = (body: unknown, status = 200) =>
  jest.fn(
    async (_url: string, _init?: RequestInit) =>
      ({ok: status >= 200 && status < 300, status, json: async () => body}) as unknown as Response,
  )

describe("listingIconUrl", () => {
  it("uses the directory's icon without reading the manifest", async () => {
    const fetchImpl = served({})
    const app = listing("com.example.listed", "https://cdn.example.com/icon.png")
    expect(await listingIconUrl(app, fetchImpl)).toBe("https://cdn.example.com/icon.png")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("reads the icon the miniapp's manifest declares when the directory names none", async () => {
    const fetchImpl = served({packageName: "com.example.captions", icon: "assets/icon.png"})
    const app = listing("com.example.captions")
    expect(knownListingIconUrl(app)).toBeUndefined()
    expect(await listingIconUrl(app, fetchImpl)).toBe(
      "https://miniapps.example.com/com.example.captions/assets/icon.png",
    )
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://miniapps.example.com/com.example.captions/miniapp.json",
      expect.anything(),
    )
    // Read once: the answer is known from then on.
    expect(knownListingIconUrl(app)).toBe("https://miniapps.example.com/com.example.captions/assets/icon.png")
    expect(await listingIconUrl(app, fetchImpl)).toBe(
      "https://miniapps.example.com/com.example.captions/assets/icon.png",
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("falls back to icon.png when the manifest names no icon", async () => {
    const app = listing("com.example.noicon")
    expect(await listingIconUrl(app, served({packageName: "com.example.noicon"}))).toBe(
      "https://miniapps.example.com/com.example.noicon/icon.png",
    )
  })

  it("refuses an icon that isn't HTTPS", async () => {
    const app = listing("com.example.unsafe")
    expect(await listingIconUrl(app, served({icon: "javascript:alert(1)"}))).toBeNull()
    expect(knownListingIconUrl(app)).toBeNull()
  })

  it("tries again after a read that fails", async () => {
    const app = listing("com.example.flaky")
    expect(await listingIconUrl(app, served({}, 503))).toBeNull()
    expect(knownListingIconUrl(app)).toBeUndefined()
    expect(await listingIconUrl(app, served({icon: "icon.png"}))).toBe(
      "https://miniapps.example.com/com.example.flaky/icon.png",
    )
  })
})
