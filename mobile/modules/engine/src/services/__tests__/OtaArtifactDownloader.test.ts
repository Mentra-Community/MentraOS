/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, test} from "bun:test"

// --- In-memory RNFS ---------------------------------------------------------
// Keyed by absolute path; value is the "content" whose sha256 we fake as
// `sha:<content>` so hashes are deterministic and human-readable in failures.
const files = new Map<string, string>()
const hashes: Record<string, string> = {
  apk: "a".repeat(64),
  mtk: "b".repeat(64),
  bes: "c".repeat(64),
  corrupted: "d".repeat(64),
  tampered: "e".repeat(64),
}
const fakeHash = (content: string) => hashes[content] ?? "f".repeat(64)
type DownloadOptions = {
  fromUrl: string
  toFile: string
  headers?: Record<string, string>
  begin?: (result: {statusCode: number; contentLength: number; headers?: Record<string, string>}) => void
  progress?: (result: {bytesWritten: number; contentLength: number}) => void
}
let downloadImpl: (options: DownloadOptions) => Promise<{statusCode: number}> = async () => ({
  statusCode: 200,
})

const rnfsMock = {
  DocumentDirectoryPath: "/docs",
  mkdir: mock(async () => undefined),
  exists: mock(async (path: string) => files.has(path) || [...files.keys()].some((key) => key.startsWith(`${path}/`))),
  hash: mock(async (path: string) => {
    const content = files.get(path)
    if (content === undefined) throw new Error(`no such file ${path}`)
    return fakeHash(content)
  }),
  unlink: mock(async (path: string) => {
    files.delete(path)
  }),
  copyFile: mock(async (from: string, to: string) => {
    const content = files.get(from)
    if (content === undefined) throw new Error(`no such file ${from}`)
    files.set(to, content)
  }),
  moveFile: mock(async (from: string, to: string) => {
    const content = files.get(from)
    if (content === undefined) throw new Error(`no such file ${from}`)
    files.delete(from)
    files.set(to, content)
  }),
  stat: mock(async (path: string) => {
    const content = files.get(path)
    if (content === undefined) throw new Error(`no such file ${path}`)
    return {size: content.length}
  }),
  read: mock(async (path: string, length: number, position: number) =>
    Buffer.from((files.get(path) ?? "").slice(position, position + length)).toString("base64"),
  ),
  appendFile: mock(async (path: string, base64: string) => {
    files.set(path, (files.get(path) ?? "") + Buffer.from(base64, "base64").toString())
  }),
  readDir: mock(async () =>
    [...files.keys()]
      .filter((path) => path.startsWith("/docs/ota_artifacts/"))
      .map((path) => ({
        path,
        name: path.split("/").pop()!,
        isFile: () => true,
      })),
  ),
  downloadFile: mock((options: DownloadOptions) => ({
    jobId: 1,
    promise: downloadImpl(options),
  })),
}

mock.module("@dr.pogodin/react-native-fs", () => ({
  ...rnfsMock,
  default: rnfsMock,
}))

// Resume backoff waits seconds; run its timers at once.
mock.module("../../utils/timers", () => ({
  BgTimer: {setTimeout: (callback: () => void) => setTimeout(callback, 0)},
}))

// A host's offline otaSource, when a test sets one.
const config: {otaSource?: import("../../runtime/bootstrap").OtaSource} = {}
mock.module("../../runtime/bootstrap", () => ({getConfigValues: () => config}))

const {OtaArtifactError, cleanupArtifacts, planArtifacts, prepareArtifacts, rewriteManifestForLocalServer} =
  await import("../OtaArtifactDownloader")

const APK_URL = "https://cdn.example.com/asg.apk"
const MTK_URL = "https://cdn.example.com/mtk.zip"
const BES_URL = "https://cdn.example.com/bes.bin"

const manifest = {
  apps: {
    "com.mentra.asg_client": {
      versionCode: 100,
      versionName: "100",
      apkUrl: APK_URL,
      apkSize: 1234,
      sha256: hashes.apk,
    },
  },
  mtk_patches: [
    {start_firmware: "A", end_firmware: "B", url: MTK_URL, sha256: hashes.mtk},
    {start_firmware: "B", end_firmware: "C", url: "https://cdn.example.com/other.zip"},
  ],
  bes_firmware: {version: "9.9.9", url: BES_URL, sha256: hashes.bes},
}

function checkResult(overrides: Record<string, unknown> = {}) {
  return {
    hasCheckCompleted: true,
    updateAvailable: true,
    latestVersionInfo: null,
    updates: ["apk", "mtk", "bes"],
    mtkPatch: {start_firmware: "A", end_firmware: "B", url: MTK_URL},
    besVersion: "9.9.9",
    isApkDowngrade: false,
    manifestBody: JSON.stringify(manifest),
    updateInfo: null,
    isRequired: false,
    ...overrides,
  } as any
}

beforeEach(() => {
  files.clear()
  delete config.otaSource
  rnfsMock.downloadFile.mockClear()
  downloadImpl = async ({fromUrl, toFile}) => {
    files.set(toFile, contentFor(fromUrl))
    return {statusCode: 200}
  }
})

function contentFor(url: string): string {
  if (url === APK_URL) return "apk"
  if (url === MTK_URL) return "mtk"
  if (url === BES_URL) return "bes"
  return "unknown"
}

describe("planArtifacts", () => {
  test("plans and rewrites the selected full OTA for hotspot serving", () => {
    const full = {end_firmware: "20260908.0", url: MTK_URL, sha256: hashes.mtk, size: 640341205}
    const body = JSON.stringify({mtk_patches: [], mtk_full_ota: full})
    const plan = planArtifacts(checkResult({updates: ["mtk"], mtkPatch: full, manifestBody: body}))
    expect(plan).toEqual([{kind: "mtk", url: MTK_URL, sha256: hashes.mtk}])
    const rewritten = JSON.parse(
      rewriteManifestForLocalServer(body, [{...plan[0], filePath: "/full.zip"}], "http://phone:8791"),
    )
    expect(rewritten.mtk_full_ota).toEqual({...full, url: `http://phone:8791/artifacts/${hashes.mtk}`})
  })
  test("plans and rewrites the downgrade added to the manifest for hotspot serving", () => {
    const downgrade = {
      start_firmware: "MentraLive_20260923.0",
      end_firmware: "MentraLive_20260709",
      url: MTK_URL,
      sha256: hashes.mtk,
      size: 15179481,
    }
    const full = {
      end_firmware: "MentraLive_20260709",
      url: "https://cdn.example.com/old-full.zip",
      sha256: "1".repeat(64),
      size: 1,
    }
    const body = JSON.stringify({mtk_full_ota: full, mtk_downgrade_patches: [downgrade]})
    const plan = planArtifacts(checkResult({updates: ["mtk"], mtkPatch: downgrade, manifestBody: body}))
    expect(plan).toEqual([{kind: "mtk", url: MTK_URL, sha256: hashes.mtk}])
    const rewritten = JSON.parse(
      rewriteManifestForLocalServer(body, [{...plan[0], filePath: "/down.zip"}], "http://phone:8791"),
    )
    expect(rewritten.mtk_downgrade_patches).toEqual([{...downgrade, url: `http://phone:8791/artifacts/${hashes.mtk}`}])
    expect(rewritten.mtk_full_ota).toEqual(full)
  })
  test("plans and rewrites Mentra Live 2's APK, kept in sw5100_apps, for hotspot serving", () => {
    const apk = {versionCode: 306000950, apkUrl: APK_URL, sha256: hashes.apk}
    const body = JSON.stringify({apps: {}, sw5100_apps: {"com.mentra.asg_client": apk}})
    const plan = planArtifacts(checkResult({updates: ["apk"], manifestBody: body}))
    expect(plan).toEqual([{kind: "apk", url: APK_URL, sha256: hashes.apk}])
    const rewritten = JSON.parse(
      rewriteManifestForLocalServer(body, [{...plan[0], filePath: "/asg.apk"}], "http://phone:8791"),
    )
    expect(rewritten.sw5100_apps["com.mentra.asg_client"].apkUrl).toBe(`http://phone:8791/artifacts/${hashes.apk}`)
  })
  test("plans every pending artifact from the raw manifest", () => {
    const plan = planArtifacts(checkResult())
    expect(plan).toEqual([
      {kind: "apk", url: APK_URL, sha256: hashes.apk},
      {kind: "mtk", url: MTK_URL, sha256: hashes.mtk},
      {kind: "bes", url: BES_URL, sha256: hashes.bes},
    ])
  })

  test("plans only the updates the check reported", () => {
    const plan = planArtifacts(checkResult({updates: ["bes"], mtkPatch: null}))
    expect(plan.map((entry) => entry.kind)).toEqual(["bes"])
  })

  test("throws when the check carries no manifest", () => {
    expect(() => planArtifacts(checkResult({manifestBody: null}))).toThrow(OtaArtifactError)
  })

  test("throws when a pending APK update has no URL", () => {
    const broken = {...manifest, apps: {"com.mentra.asg_client": {versionCode: 100}}}
    expect(() => planArtifacts(checkResult({manifestBody: JSON.stringify(broken)}))).toThrow("no apkUrl")
  })

  test("accepts legacy firmwareUrl keys", () => {
    const legacy = {
      ...manifest,
      bes_firmware: {version: "9.9.9", firmwareUrl: BES_URL, sha256: hashes.bes},
    }
    const plan = planArtifacts(checkResult({updates: ["bes"], mtkPatch: null, manifestBody: JSON.stringify(legacy)}))
    expect(plan).toEqual([{kind: "bes", url: BES_URL, sha256: hashes.bes}])
  })

  test("rejects a selected artifact without a manifest hash", () => {
    const broken = {
      ...manifest,
      mtk_patches: [{start_firmware: "A", end_firmware: "B", url: MTK_URL}],
    }
    expect(() => planArtifacts(checkResult({manifestBody: JSON.stringify(broken)}))).toThrow("manifest sha256")
  })
})

describe("prepareArtifacts", () => {
  test("runs one preparation at a time: a second one for the same image reuses the first's file", async () => {
    // Each download writes its part file in two steps; an interleaved one would mix the bytes.
    downloadImpl = async ({fromUrl, toFile}) => {
      files.set(toFile, contentFor(fromUrl).slice(0, 1))
      await new Promise((resolve) => setTimeout(resolve, 5))
      files.set(toFile, (files.get(toFile) ?? "") + contentFor(fromUrl).slice(1))
      return {statusCode: 200}
    }
    const previousDownloads = rnfsMock.downloadFile.mock.calls.length
    const bes = {kind: "bes" as const, url: BES_URL, sha256: hashes.bes}
    const [first, second] = await Promise.all([
      prepareArtifacts([bes]),
      prepareArtifacts([{kind: "mtk", url: MTK_URL, sha256: hashes.mtk}, bes]),
    ])
    expect(first[0].filePath).toBe(`/docs/ota_artifacts/${hashes.bes}`)
    expect(second.map((artifact) => artifact.filePath)).toEqual([
      `/docs/ota_artifacts/${hashes.mtk}`,
      `/docs/ota_artifacts/${hashes.bes}`,
    ])
    // The BES once, the system once.
    expect(rnfsMock.downloadFile.mock.calls.length - previousDownloads).toBe(2)
  })

  test.each([
    ["ENOSPC: No space left on device", "storage"],
    ["EACCES: Permission denied", "save"],
  ])("retains a directory creation failure (%s) before any download", async (message, category) => {
    const original = Object.assign(new Error(`${message} /data/user/0/private/update`), {code: "RNFS"})
    rnfsMock.mkdir.mockRejectedValueOnce(original)
    const previousDownloads = rnfsMock.downloadFile.mock.calls.length
    await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
      code: "artifact_download_failed",
      failure: {artifact: null, stage: "save", category, nativeErrors: [{name: "Error", code: "RNFS"}]},
    })
    expect(rnfsMock.downloadFile.mock.calls.length).toBe(previousDownloads)
    expect(files.size).toBe(0)
  })

  test.each(["EACCES: Permission denied", "Unexpected hash read failure"])(
    "retains a cached hash rejection (%s) without replacing the cache or downloading",
    async (message) => {
      const cachedPath = `/docs/ota_artifacts/${hashes.apk}`
      files.set(cachedPath, "apk")
      rnfsMock.hash.mockRejectedValueOnce(Object.assign(new Error(message), {code: "RNFS"}))
      const previousDownloads = rnfsMock.downloadFile.mock.calls.length
      await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
        code: "artifact_verify_failed",
        failure: {
          artifact: "apk",
          stage: "verify",
          category: "verify",
          nativeErrors: [{name: "Error", code: "RNFS", message}],
        },
      })
      expect(rnfsMock.downloadFile.mock.calls.length).toBe(previousDownloads)
      expect([...files.entries()]).toEqual([[cachedPath, "apk"]])
    },
  )

  test("retains a cache existence check rejection before any download", async () => {
    rnfsMock.exists.mockRejectedValueOnce(Object.assign(new Error("EACCES: Permission denied"), {code: "RNFS"}))
    const previousDownloads = rnfsMock.downloadFile.mock.calls.length
    await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
      code: "artifact_verify_failed",
      failure: {stage: "verify", category: "verify", nativeErrors: [{code: "RNFS"}]},
    })
    expect(rnfsMock.downloadFile.mock.calls.length).toBe(previousDownloads)
  })

  test("preserves a redacted native download failure once its resumes run out", async () => {
    const original = Object.assign(
      new Error("Software caused connection abort https://cdn.example.com/a?token=private"),
      {code: "ECONNABORTED"},
    )
    let attempts = 0
    downloadImpl = async (options) => {
      attempts++
      options.begin?.({statusCode: 200, contentLength: 100})
      options.progress?.({bytesWritten: 40, contentLength: 100})
      throw original
    }
    let failure: unknown
    try {
      await prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(OtaArtifactError)
    expect(failure).toMatchObject({
      code: "artifact_download_failed",
      failure: {category: "connection", stage: "download", nativeErrors: [{code: "ECONNABORTED"}]},
    })
    expect((failure as Error & {cause: unknown}).cause).toBe(original)
    expect(JSON.stringify(failure)).not.toContain("private")
    expect(attempts).toBe(4)
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
  })

  const connectionAbort = () => Object.assign(new Error("Software caused connection abort"), {code: "RNFS"})

  test("resumes a dropped download with a Range request and verifies the whole file", async () => {
    const requests: (string | undefined)[] = []
    const progress = mock((_event: import("../OtaArtifactDownloader").OtaArtifactDownloadProgress) => {})
    downloadImpl = async (options) => {
      const range = options.headers?.Range
      requests.push(range)
      if (!range) {
        options.begin?.({statusCode: 200, contentLength: 3})
        files.set(options.toFile, "ap")
        options.progress?.({bytesWritten: 2, contentLength: 3})
        throw connectionAbort()
      }
      options.begin?.({statusCode: 206, contentLength: 1, headers: {"Content-Range": "bytes 2-2/3"}})
      files.set(options.toFile, "k")
      options.progress?.({bytesWritten: 1, contentLength: 1})
      return {statusCode: 206}
    }
    const [artifact] = await prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}], progress)
    expect(requests).toEqual([undefined, "bytes=2-"])
    expect(files.get(artifact.filePath)).toBe("apk")
    expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({bytesWritten: 3, contentLength: 3, artifactPercent: 100})
    expect([...files.keys()]).toEqual([artifact.filePath])
  })

  // As on air-2 on 2026-12-14: Wi-Fi went off as the BES file started, and its host did not resolve.
  test("retries a drop before the first byte from the start", async () => {
    const requests: (string | undefined)[] = []
    downloadImpl = async (options) => {
      requests.push(options.headers?.Range)
      if (requests.length === 1) {
        throw Object.assign(
          new Error('Unable to resolve host "firmwarecdn.mentraglass.com": No address associated with hostname'),
          {code: "RNFS"},
        )
      }
      options.begin?.({statusCode: 200, contentLength: 3})
      files.set(options.toFile, "apk")
      return {statusCode: 200}
    }
    const [artifact] = await prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])
    expect(requests).toEqual([undefined, undefined])
    expect(files.get(artifact.filePath)).toBe("apk")
  })

  test("takes the whole body when a resumed request is answered with 200", async () => {
    downloadImpl = async (options) => {
      if (!options.headers?.Range) {
        files.set(options.toFile, "ap")
        throw connectionAbort()
      }
      options.begin?.({statusCode: 200, contentLength: 3})
      files.set(options.toFile, "apk")
      return {statusCode: 200}
    }
    const [artifact] = await prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])
    expect(files.get(artifact.filePath)).toBe("apk")
  })

  // As on pro-1 in nightly-2026-11-11: the CDN closed a slow 110 MB APK body at 32.5 MB.
  for (const [what, error] of [
    ["the server ends the body early", Object.assign(new Error("unexpected end of stream"), {code: "RNFS"})],
    // RNFS on Android forwards a SocketTimeoutException as its bare message, "timeout".
    ["the read stalls past its timeout", Object.assign(new Error("timeout"), {code: "RNFS"})],
  ] as const) {
    test(`resumes when ${what}`, async () => {
      const requests: (string | undefined)[] = []
      downloadImpl = async (options) => {
        requests.push(options.headers?.Range)
        if (!options.headers?.Range) {
          options.begin?.({statusCode: 200, contentLength: 3})
          files.set(options.toFile, "ap")
          throw error
        }
        options.begin?.({statusCode: 206, contentLength: 1, headers: {"Content-Range": "bytes 2-2/3"}})
        files.set(options.toFile, "k")
        return {statusCode: 206}
      }
      const [artifact] = await prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])
      expect(requests).toEqual([undefined, "bytes=2-"])
      expect(files.get(artifact.filePath)).toBe("apk")
    })
  }

  test("stops resuming after a bounded number of dropped connections", async () => {
    let attempts = 0
    downloadImpl = async (options) => {
      attempts++
      options.begin?.({statusCode: 206, contentLength: 1, headers: {"content-range": `bytes ${attempts - 1}-`}})
      files.set(options.toFile, "a")
      throw connectionAbort()
    }
    await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
      code: "artifact_download_failed",
      failure: {category: "connection", stage: "download"},
    })
    expect(attempts).toBe(4)
    expect(files.size).toBe(0)
  })

  test("announces every file before its download, including an unknown-length transfer", async () => {
    const progress = mock((_event: import("../OtaArtifactDownloader").OtaArtifactDownloadProgress) => {})
    await prepareArtifacts(planArtifacts(checkResult()), progress, async (entry, destination, report) => {
      expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({kind: entry.kind, artifactPercent: 0, contentLength: 0})
      report?.(100, entry.kind === "mtk" ? 0 : 100)
      files.set(destination, entry.kind)
      return {statusCode: 200}
    })
    expect(
      progress.mock.calls.map(([event]) => [event.kind, event.index, event.totalCount, event.artifactPercent]),
    ).toEqual([
      ["apk", 0, 3, 0],
      ["apk", 0, 3, 100],
      ["mtk", 1, 3, 0],
      ["mtk", 1, 3, 0],
      ["bes", 2, 3, 0],
      ["bes", 2, 3, 100],
    ])
  })

  test("downloads, verifies, and stores by hash", async () => {
    const plan = [{kind: "bes" as const, url: BES_URL, sha256: hashes.bes}]
    const prepared = await prepareArtifacts(plan)
    expect(prepared).toHaveLength(1)
    expect(prepared[0].sha256).toBe(hashes.bes)
    expect(prepared[0].filePath).toBe(`/docs/ota_artifacts/${hashes.bes}`)
    expect(files.has(`/docs/ota_artifacts/${hashes.bes}`)).toBe(true)
  })

  test("reuses a cached artifact that still verifies", async () => {
    files.set(`/docs/ota_artifacts/${hashes.bes}`, "bes")
    downloadImpl = async () => {
      throw new Error("should not download")
    }
    const plan = [{kind: "bes" as const, url: BES_URL, sha256: hashes.bes}]
    const prepared = await prepareArtifacts(plan)
    expect(prepared[0].filePath).toBe(`/docs/ota_artifacts/${hashes.bes}`)
  })

  test("re-downloads when the cached file no longer verifies", async () => {
    files.set(`/docs/ota_artifacts/${hashes.bes}`, "corrupted")
    const plan = [{kind: "bes" as const, url: BES_URL, sha256: hashes.bes}]
    const prepared = await prepareArtifacts(plan)
    expect(prepared[0].sha256).toBe(hashes.bes)
    expect(files.get(`/docs/ota_artifacts/${hashes.bes}`)).toBe("bes")
  })

  test("fails verification on a hash mismatch and cleans the staging file", async () => {
    downloadImpl = async ({toFile}) => {
      files.set(toFile, "tampered")
      return {statusCode: 200}
    }
    const plan = [{kind: "bes" as const, url: BES_URL, sha256: hashes.bes}]
    await expect(prepareArtifacts(plan)).rejects.toThrow("hash mismatch")
    expect([...files.keys()].some((path) => path.endsWith(".part"))).toBe(false)
  })

  test("surfaces HTTP failures as artifact_download_failed", async () => {
    downloadImpl = async () => ({statusCode: 503})
    const plan = [{kind: "bes" as const, url: BES_URL, sha256: hashes.bes}]
    await expect(prepareArtifacts(plan)).rejects.toMatchObject({code: "artifact_download_failed"})
  })

  test("retains an iOS native HTTP rejection without repeating or accepting the download", async () => {
    const nativeDownload = mock(async () => {
      throw new Error("Artifact download failed with HTTP 404")
    })
    await expect(
      prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}], undefined, nativeDownload),
    ).rejects.toMatchObject({
      code: "artifact_download_failed",
      failure: {stage: "download", httpStatus: 404, category: "server"},
    })
    expect(nativeDownload).toHaveBeenCalledTimes(1)
    expect(files.has(`/docs/ota_artifacts/${hashes.apk}`)).toBe(false)
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
  })

  test("accepts a completed native 206 download only after its full-file hash verifies", async () => {
    const nativeDownload = mock(async (_entry: unknown, destination: string) => {
      files.set(destination, "apk")
      return {statusCode: 206}
    })
    const prepared = await prepareArtifacts(
      [{kind: "apk", url: APK_URL, sha256: hashes.apk}],
      undefined,
      nativeDownload,
    )
    expect(nativeDownload).toHaveBeenCalledTimes(1)
    expect(prepared[0].filePath).toBe(`/docs/ota_artifacts/${hashes.apk}`)
    expect(files.get(prepared[0].filePath)).toBe("apk")
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
  })

  test("rejects a partial native 206 body and removes it from staging", async () => {
    const nativeDownload = mock(async (_entry: unknown, destination: string) => {
      files.set(destination, "truncated apk")
      return {statusCode: 206}
    })
    await expect(
      prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}], undefined, nativeDownload),
    ).rejects.toMatchObject({code: "artifact_verify_failed"})
    expect(files.has(`/docs/ota_artifacts/${hashes.apk}`)).toBe(false)
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
  })

  test("does not accept other successful HTTP statuses such as 204", async () => {
    downloadImpl = async ({toFile}) => {
      files.set(toFile, "apk")
      return {statusCode: 204}
    }
    await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
      code: "artifact_download_failed",
    })
    expect(files.has(`/docs/ota_artifacts/${hashes.apk}`)).toBe(false)
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
  })
})

describe("prepareArtifacts from a host's otaSource", () => {
  const asked: string[] = []
  beforeEach(() => {
    asked.length = 0
    config.otaSource = {
      manifest: async () => "{}",
      artifact: async (entry) => {
        asked.push(entry.url)
        return `/apk-assets/${entry.kind}`
      },
    }
  })

  test("copies each file into staging, verifies it and stores it by hash, with no download", async () => {
    files.set("/apk-assets/apk", "apk")
    files.set("/apk-assets/bes", "bes")
    const nativeDownload = mock(async () => ({statusCode: 200}))
    const prepared = await prepareArtifacts(
      [
        {kind: "apk", url: APK_URL, sha256: hashes.apk},
        {kind: "bes", url: BES_URL, sha256: hashes.bes},
      ],
      undefined,
      nativeDownload,
    )
    expect(asked).toEqual([APK_URL, BES_URL])
    expect(prepared.map((artifact) => artifact.filePath)).toEqual([
      `/docs/ota_artifacts/${hashes.apk}`,
      `/docs/ota_artifacts/${hashes.bes}`,
    ])
    expect(files.get(`/docs/ota_artifacts/${hashes.bes}`)).toBe("bes")
    // The host's files stay theirs.
    expect(files.get("/apk-assets/bes")).toBe("bes")
    expect(rnfsMock.downloadFile).not.toHaveBeenCalled()
    expect(nativeDownload).not.toHaveBeenCalled()
  })

  test("rejects a file whose sha256 is not the manifest's, keeping nothing", async () => {
    files.set("/apk-assets/bes", "tampered")
    await expect(prepareArtifacts([{kind: "bes", url: BES_URL, sha256: hashes.bes}])).rejects.toMatchObject({
      code: "artifact_verify_failed",
    })
    expect(files.has(`/docs/ota_artifacts/${hashes.bes}`)).toBe(false)
    expect(files.has("/docs/ota_artifacts/download-0.part")).toBe(false)
    expect(rnfsMock.downloadFile).not.toHaveBeenCalled()
  })

  test("fails the preparation when the host has no file for an artifact", async () => {
    await expect(prepareArtifacts([{kind: "apk", url: APK_URL, sha256: hashes.apk}])).rejects.toMatchObject({
      code: "artifact_download_failed",
    })
    expect(rnfsMock.downloadFile).not.toHaveBeenCalled()
  })
})

describe("rewriteManifestForLocalServer", () => {
  test("changes only hosted URL fields", async () => {
    const prepared = await prepareArtifacts(planArtifacts(checkResult()))
    const rewritten = JSON.parse(
      rewriteManifestForLocalServer(JSON.stringify(manifest), prepared, "http://192.168.43.100:8791"),
    )

    expect(rewritten.apps["com.mentra.asg_client"].apkUrl).toBe(`http://192.168.43.100:8791/artifacts/${hashes.apk}`)
    expect(rewritten.apps["com.mentra.asg_client"].versionCode).toBe(100)
    expect(rewritten.mtk_patches[0].url).toBe(`http://192.168.43.100:8791/artifacts/${hashes.mtk}`)
    expect(rewritten.mtk_patches[0].sha256).toBe(hashes.mtk)
    // Entries the update does not host keep their CDN URLs.
    expect(rewritten.mtk_patches[1].url).toBe("https://cdn.example.com/other.zip")
    expect(rewritten.bes_firmware.url).toBe(`http://192.168.43.100:8791/artifacts/${hashes.bes}`)
  })

  test("overwrites legacy firmwareUrl keys so no build prefers a stale CDN URL", async () => {
    const legacy = {
      bes_firmware: {version: "9.9.9", url: BES_URL, firmwareUrl: BES_URL, sha256: hashes.bes},
    }
    const prepared = await prepareArtifacts([{kind: "bes", url: BES_URL, sha256: hashes.bes}])
    const rewritten = JSON.parse(rewriteManifestForLocalServer(JSON.stringify(legacy), prepared, "http://host:1"))
    expect(rewritten.bes_firmware.url).toBe(`http://host:1/artifacts/${hashes.bes}`)
    expect(rewritten.bes_firmware.firmwareUrl).toBe(`http://host:1/artifacts/${hashes.bes}`)
  })
})

describe("cleanupArtifacts", () => {
  test("removes everything not explicitly kept", async () => {
    files.set(`/docs/ota_artifacts/${hashes.apk}`, "apk")
    files.set(`/docs/ota_artifacts/${hashes.bes}`, "bes")
    files.set("/docs/ota_artifacts/download-0.part", "partial")
    await cleanupArtifacts([hashes.apk])
    expect([...files.keys()]).toEqual([`/docs/ota_artifacts/${hashes.apk}`])
  })
})
