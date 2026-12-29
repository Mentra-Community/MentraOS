import {execFileSync} from "node:child_process"
import {createHash, randomUUID} from "node:crypto"
import {createReadStream, createWriteStream, existsSync, statSync} from "node:fs"
import {mkdir, mkdtemp, rename, rm} from "node:fs/promises"
import {createRequire} from "node:module"
import {tmpdir} from "node:os"
import path from "node:path"
import {Readable} from "node:stream"
import {pipeline} from "node:stream/promises"
import {setTimeout as sleep} from "node:timers/promises"

export const ARTIFACT_ORIGIN = "https://artifactscdn.mentraglass.com"
const INDEX_NAME = "_assets.json"
// The Android install page every release folder has, beside index.html.
const ANDROID_PAGE = "android.html"
const RESERVED_NAMES = new Set([INDEX_NAME, "index.html", ANDROID_PAGE])

// A runner can kill the process before a network promise rejects. Emit the
// phase before awaiting it, without putting diagnostics in JSON CLI stdout.
async function artifactPhase(label, operation, log) {
  log(`[artifact-storage] ${label}: started`)
  try {
    const result = await operation()
    log(`[artifact-storage] ${label}: completed`)
    return result
  } catch (error) {
    // Do not echo SDK errors here: they may contain request/authentication data.
    log(`[artifact-storage] ${label}: failed`)
    throw error
  }
}

export function usesPrivateArtifactStorage(release) {
  return release.draft && !/^mentra-v\d+\.\d+\.\d+$/.test(release.tag_name)
}

export function artifactPrefix(repository, tag) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || "")) throw new Error("Invalid artifact repository")
  if (!tag || tag === "." || tag === ".." || /[\\/\r\n]/.test(tag)) throw new Error("Invalid artifact release tag")
  return `${repository}/releases/${tag}/`
}

export function artifactKey(repository, tag, name) {
  if (!name || name === "." || name === ".." || /[\\/\r\n]/.test(name) || RESERVED_NAMES.has(name)) {
    throw new Error("Invalid or reserved artifact name")
  }
  return artifactPrefix(repository, tag) + name
}

export function keyUrl(key) {
  return `${ARTIFACT_ORIGIN}/${key.split("/").map(encodeURIComponent).join("/")}`
}

export function artifactUrl(repository, tag, name) {
  return keyUrl(artifactKey(repository, tag, name))
}

export function artifactBaseUrl(repository, tag) {
  return keyUrl(artifactPrefix(repository, tag)).replace(/\/$/, "")
}

export function legacyArtifactUrl(repository, tag, name) {
  artifactKey(repository, tag, name)
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
}

export function resolveArtifactUrl(repository, release, name, assets, {legacy = [], allowMissing = false} = {}) {
  artifactKey(repository, release.tag_name, name)
  // Frozen records retain their original GitHub URLs even after mirroring.
  for (const source of [legacy, assets]) {
    const matches = source.filter((asset) => asset.name === name && asset.state === "uploaded")
    if (matches.length > 1) throw new Error(`Duplicate artifact ${name}`)
    if (matches.length === 1) return matches[0].browser_download_url
  }
  if (!allowMissing) throw new Error(`Expected an existing artifact ${name}`)
  return usesPrivateArtifactStorage(release)
    ? legacyArtifactUrl(repository, release.tag_name, name)
    : artifactUrl(repository, release.tag_name, name)
}

export function gh(args, options = {}) {
  return execFileSync("gh", args, {encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options})
}

export function resolveRelease(repository, {releaseId, tag}) {
  artifactPrefix(repository, tag || "lookup")
  const route = releaseId ? String(releaseId) : `tags/${encodeURIComponent(tag)}`
  if (releaseId && !/^\d+$/.test(String(releaseId))) throw new Error("Invalid release ID")
  return JSON.parse(gh(["api", `repos/${repository}/releases/${route}`]))
}

export function mergeAssets(legacy, current) {
  const names = new Set()
  for (const asset of current) {
    if (names.has(asset.name)) throw new Error(`Duplicate R2 artifact ${asset.name}`)
    names.add(asset.name)
  }
  return [...legacy.filter((asset) => !names.has(asset.name)), ...current]
}

export function validateIndex(index, repository, tag) {
  if (
    index.schemaVersion !== 1 ||
    index.repository !== repository ||
    index.tag !== tag ||
    !Array.isArray(index.assets)
  ) {
    throw new Error("Artifact index does not match its release")
  }
  mergeAssets([], index.assets)
  for (const asset of index.assets) {
    const key = artifactKey(repository, tag, asset.name)
    if (
      asset.id !== `r2:${key}` ||
      asset.url !== keyUrl(key) ||
      asset.browser_download_url !== asset.url ||
      asset.state !== "uploaded" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size < 0 ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest || "")
    )
      throw new Error(`Invalid artifact record ${asset.name}`)
  }
  return index
}

// The committed index, read-only. The one to use for an optional lookup (is a
// build cached?): readArtifactIndex also lists the whole release, downloads what
// other jobs are still publishing and rewrites the index they are writing.
export async function readPublicIndex(repository, tag, fetchImpl = fetch) {
  const url = keyUrl(artifactPrefix(repository, tag) + INDEX_NAME)
  const response = await fetchImpl(`${url}?read=${randomUUID()}`, {
    signal: AbortSignal.timeout(30_000),
    cache: "no-store",
  })
  if (response.status === 404) return {schemaVersion: 1, repository, tag, assets: []}
  if (!response.ok)
    throw Object.assign(new Error(`Reading artifact index failed with HTTP ${response.status}`), {status: response.status})
  return validateIndex(await response.json(), repository, tag)
}

export async function listReleaseAssets(repository, release) {
  const legacy = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repository}/releases/${release.id}/assets?per_page=100`]),
  ).flat()
  // Promotion evidence in a private draft must not become public as a side
  // effect of changing the transport used for public download artifacts.
  if (usesPrivateArtifactStorage(release)) return legacy
  return mergeAssets(legacy, (await readArtifactIndex(repository, release.tag_name)).assets)
}

export async function readArtifactIndex(
  repository,
  tag,
  {store, env = process.env, verify = downloadAsset, phaseLog = console.error} = {},
) {
  // CI must discover committed objects even if the previous job died before
  // indexing them. Public/operator reads can still work without S3 credentials.
  if (!store && !env.ARTIFACTS_R2_ACCESS_KEY_ID && !env.ARTIFACTS_R2_SECRET_ACCESS_KEY)
    return readPublicIndex(repository, tag)
  const prefix = artifactPrefix(repository, tag)
  const phase = (name, operation) => artifactPhase(`${prefix} recovery ${name}`, operation, phaseLog)
  store ||= await phase("initialize storage", () => createR2Store(env))
  const previous = await phase("read index", () => store.read(prefix + INDEX_NAME))
  const index = previous
    ? validateIndex(JSON.parse(previous.body), repository, tag)
    : {schemaVersion: 1, repository, tag, assets: []}
  const known = new Map(index.assets.map((asset) => [asset.name, asset]))
  const recovered = []
  const retentionDays = {"pr-builds": 7, "oem-app-builds": 14}[tag]
  for (const object of await phase("list committed objects", () => store.list(prefix))) {
    const name = object.Key.slice(prefix.length)
    if (RESERVED_NAMES.has(name)) continue
    artifactKey(repository, tag, name)
    if (known.get(name)?.etag === object.ETag) continue
    // Lifecycle deletion is asynchronous. Do not resurrect an expired rolling
    // build that a sweep already removed from the download index.
    if (retentionDays && object.LastModified.getTime() < Date.now() - retentionDays * 86400000) continue
    const head = await phase(`inspect ${name}`, () => store.head(object.Key))
    if (!head) continue // It expired between listing and HEAD.
    const asset = recordFromObject(repository, tag, name, head)
    const directory = await mkdtemp(path.join(tmpdir(), "mentra-artifact-recovery-"))
    try {
      // A corrupt/unavailable committed object is a failure, never "not built".
      await phase(`verify public bytes ${name}`, () => verify(repository, asset, path.join(directory, "artifact")))
    } finally {
      await rm(directory, {recursive: true, force: true})
    }
    recovered.push(asset)
  }
  if (!recovered.length) return index
  const next = await phase("commit recovered index", () =>
    updateIndex(store, repository, tag, (assets) => {
      const current = new Map(assets.map((asset) => [asset.name, asset]))
      for (const asset of recovered) {
        // A concurrent publisher may have indexed a newer replacement while we
        // verified this one. Preserve its record and only repair our snapshot.
        if (JSON.stringify(current.get(asset.name)) === JSON.stringify(known.get(asset.name)))
          current.set(asset.name, asset)
      }
      return [...current.values()]
    }),
  )
  await phase("write download page", () => writeDownloadPage(store, repository, tag))
  return next
}

function recordFromObject(repository, tag, name, head) {
  const key = artifactKey(repository, tag, name)
  const digest = head.Metadata?.sha256
  const fingerprint = head.Metadata?.fingerprint
  if (!/^[a-f0-9]{64}$/.test(digest || "") || (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint)))
    throw new Error(`Committed R2 artifact ${name} has invalid checksum/fingerprint metadata`)
  return validateIndex(
    {
      schemaVersion: 1,
      repository,
      tag,
      assets: [
        {
          id: `r2:${key}`,
          name,
          size: head.ContentLength,
          digest: `sha256:${digest}`,
          state: "uploaded",
          url: keyUrl(key),
          browser_download_url: keyUrl(key),
          created_at: head.LastModified.toISOString(),
          updated_at: head.LastModified.toISOString(),
          etag: head.ETag,
          ...(fingerprint ? {label: `mobile-v1:${fingerprint}:${digest}`} : {}),
        },
      ],
    },
    repository,
    tag,
  ).assets[0]
}

export async function sha256File(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

export async function downloadAsset(repository, asset, file, {store} = {}) {
  await mkdir(path.dirname(path.resolve(file)), {recursive: true})
  const temporary = `${file}.${randomUUID()}.part`
  try {
    if (String(asset.id).startsWith("r2:")) {
      const key = asset.id.slice(3)
      if (!key.startsWith(`${repository}/releases/`) || key.split("/").some((part) => part === ".." || part === ".")) {
        throw new Error("R2 asset belongs to a different repository")
      }
      if (store) {
        const parts = key.split("/")
        if (parts.length !== 5 || artifactKey(repository, parts[3], parts[4]) !== key)
          throw new Error("Invalid R2 asset ID")
        const signal = AbortSignal.timeout(15 * 60_000)
        const object = await store.get(key, {signal})
        if (!object) throw new Error(`R2 artifact ${key} is missing`)
        try {
          // Internal release recovery reads the authoritative object, not its
          // public CDN projection. Verify its immutable metadata and bytes.
          const record = recordFromObject(repository, parts[3], parts[4], object)
          if ((asset.size !== undefined && asset.size !== record.size) || (asset.digest && asset.digest !== record.digest))
            throw new Error("R2 artifact metadata does not match its record")
          asset = record
          await pipeline(object.Body, createWriteStream(temporary), {signal})
        } finally {
          object.Body?.destroy()
        }
      } else {
        const response = await fetch(keyUrl(key), {signal: AbortSignal.timeout(15 * 60_000)})
        if (!response.ok) throw new Error(`Downloading ${asset.name || key} failed with HTTP ${response.status}`)
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary))
      }
    } else {
      if (!/^\d+$/.test(String(asset.id))) throw new Error("Invalid GitHub asset ID")
      const {openSync, closeSync} = await import("node:fs")
      const fd = openSync(temporary, "w")
      try {
        gh(["api", "-H", "Accept: application/octet-stream", `repos/${repository}/releases/assets/${asset.id}`], {
          stdio: ["ignore", fd, "inherit"],
        })
      } finally {
        closeSync(fd)
      }
    }
    if (asset.size !== undefined && statSync(temporary).size !== asset.size)
      throw new Error("Downloaded artifact size mismatch")
    if (asset.digest && `sha256:${await sha256File(temporary)}` !== asset.digest)
      throw new Error("Downloaded artifact SHA-256 mismatch")
    await rename(temporary, file)
  } finally {
    await rm(temporary, {force: true})
  }
}

export async function createR2Store(env = process.env) {
  const {
    ARTIFACTS_R2_ACCESS_KEY_ID: accessKeyId,
    ARTIFACTS_R2_SECRET_ACCESS_KEY: secretAccessKey,
    ARTIFACTS_R2_ACCOUNT_ID: accountId,
    ARTIFACTS_R2_BUCKET: bucket = "artifactscdn",
  } = env
  if (!accessKeyId || !secretAccessKey || !/^[a-f0-9]{32}$/.test(accountId || "")) {
    throw new Error(
      "ARTIFACTS_R2_ACCOUNT_ID, ARTIFACTS_R2_ACCESS_KEY_ID and ARTIFACTS_R2_SECRET_ACCESS_KEY are required",
    )
  }
  const require = createRequire(new URL("../artifact-storage/package.json", import.meta.url))
  // Keep CI tooling isolated from the monorepo's install/build hooks. Runners
  // only need Node/npm; the committed lockfile pins this small S3 client.
  if (
    !existsSync(new URL("../artifact-storage/node_modules/@aws-sdk/client-s3/package.json", import.meta.url)) ||
    !existsSync(new URL("../artifact-storage/node_modules/@aws-sdk/lib-storage/package.json", import.meta.url))
  ) {
    const {fileURLToPath} = await import("node:url")
    execFileSync(
      "npm",
      [
        "ci",
        "--prefix",
        fileURLToPath(new URL("../artifact-storage/", import.meta.url)),
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      // Listing commands write JSON to stdout. Keep installation output out
      // of that data stream, including the first call on a fresh runner.
      {stdio: ["ignore", 2, 2]},
    )
  }
  const sdk = require("@aws-sdk/client-s3")
  const {Upload} = require("@aws-sdk/lib-storage")
  const client = new sdk.S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {accessKeyId, secretAccessKey},
    maxAttempts: 5,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  })
  const send = (command, input, options) => client.send(new sdk[command]({Bucket: bucket, ...input}), options)
  return {
    async list(prefix) {
      const objects = []
      let token
      do {
        const result = await send("ListObjectsV2Command", {Prefix: prefix, ContinuationToken: token})
        objects.push(...(result.Contents || []))
        token = result.NextContinuationToken
      } while (token)
      return objects
    },
    // `source` is another bucket of the same account (a copy's source).
    async head(key, source) {
      try {
        return await send("HeadObjectCommand", {Key: key, ...(source ? {Bucket: source} : {})})
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) return null
        throw error
      }
    },
    async get(key, {signal} = {}) {
      try {
        return await send("GetObjectCommand", {Key: key}, {abortSignal: signal})
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) return null
        throw error
      }
    },
    async read(key) {
      const result = await this.get(key)
      return result ? {etag: result.ETag, body: await result.Body.transformToString()} : null
    },
    put(key, body, options = {}) {
      return send("PutObjectCommand", {Key: key, Body: body, ...options})
    },
    async upload(key, file, digest, {etag, replace = false, fingerprint} = {}) {
      const upload = new Upload({
        client,
        queueSize: 4,
        partSize: 16 * 1024 * 1024,
        leavePartsOnError: false,
        params: {
          Bucket: bucket,
          Key: key,
          Body: createReadStream(file),
          ...artifactHeaders(file, digest, fingerprint),
          ...(etag ? {IfMatch: etag} : {IfNoneMatch: "*"}),
        },
      })
      return upload.done()
    },
    // Within R2: the bytes never pass through the runner. `source` is {bucket, key}, `bucket` defaulting
    // to this store's. CopyObject ignores If-None-Match on R2, so this is no atomic create: the caller
    // copies only to a name no other writer can give different bytes (publishR2Artifact).
    copy(key, source, file, digest, {fingerprint} = {}) {
      const {ContentLength, ...headers} = artifactHeaders(file, digest, fingerprint)
      return send("CopyObjectCommand", {
        Key: key,
        CopySource: [source.bucket || bucket, ...source.key.split("/")].map(encodeURIComponent).join("/"),
        MetadataDirective: "REPLACE",
        ...headers,
      })
    },
    remove: (key) => send("DeleteObjectCommand", {Key: key}),
  }
}

export function artifactHeaders(file, digest, fingerprint) {
  return {
    ContentLength: statSync(file).size,
    ContentType:
      {".json": "application/json", ".html": "text/html; charset=utf-8", ".plist": "text/xml; charset=utf-8"}[
        path.extname(file)
      ] || "application/octet-stream",
    // Recovery can discard an incomplete artifact pair or failed deployment
    // record and rebuild that key. Keep no-store even if the hostname's cache
    // bypass rule changes: the zone default rewrites no-cache to four hours.
    CacheControl: "no-store",
    Metadata: {sha256: digest, ...(fingerprint ? {fingerprint} : {})},
  }
}

const preconditionFailed = (error) => [409, 412].includes(error.$metadata?.httpStatusCode)

// The smallest PR artifact worth copying within R2 rather than uploading. Smaller files are records and
// manifests, which concurrent writers may race to create: they keep the upload's atomic If-None-Match.
const COPY_MIN_BYTES = 1024 * 1024

/**
 * Copy the bytes of `file` to `key` from where R2 already holds them, instead of uploading them from the
 * runner, whose uplink AWS bills: `copyFrom` ({bucket, key}, the shadow bucket's handoff of the iOS
 * build), else an earlier publication in the same folder with the same SHA-256 and size (a reused ASG
 * client, the same BES firmware). Returns the source copied, or null to upload: a missing or different
 * source, or a refused copy, is never an error. The caller's public verification hashes the copy.
 */
async function copyWithinR2({store, key, file, digest, size, fingerprint, copyFrom, repository, tag, name, log}) {
  async function* sources() {
    if (copyFrom) yield copyFrom
    const index = await store.read(artifactPrefix(repository, tag) + INDEX_NAME)
    if (!index) return
    const same = validateIndex(JSON.parse(index.body), repository, tag).assets
      .filter((asset) => asset.name !== name && asset.digest === `sha256:${digest}` && asset.size === size)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    for (const asset of same.slice(0, 3)) yield {key: artifactKey(repository, tag, asset.name), indexed: true}
  }
  try {
    for await (const source of sources()) {
      const head = await store.head(source.key, source.bucket)
      // An indexed object must still hold the bytes its record names: the sweep deletes them. A handoff
      // carries no checksum metadata; its size must match, and verification hashes the copy.
      if (!head || head.ContentLength !== size || (source.indexed && head.Metadata?.sha256 !== digest)) continue
      try {
        await store.copy(key, source, file, digest, {fingerprint})
        return source
      } catch {
        // Not the SDK's error: it may carry request details.
        log(`Could not copy ${name} within R2 from ${source.bucket ? `${source.bucket}/` : ""}${source.key}`)
      }
    }
  } catch {
    log(`Could not look for ${name} in R2: uploading it`)
  }
  return null
}

export async function updateIndex(store, repository, tag, change, wait = sleep) {
  const key = artifactPrefix(repository, tag) + INDEX_NAME
  for (let attempt = 0; attempt < 8; attempt++) {
    const previous = await store.read(key)
    const index = previous
      ? validateIndex(JSON.parse(previous.body), repository, tag)
      : {schemaVersion: 1, repository, tag, assets: []}
    const next = validateIndex(
      {...index, assets: change(index.assets).sort((a, b) => a.name.localeCompare(b.name))},
      repository,
      tag,
    )
    try {
      await store.put(key, JSON.stringify(next, null, 2) + "\n", {
        ContentType: "application/json",
        CacheControl: "no-store",
        ...(previous ? {IfMatch: previous.etag} : {IfNoneMatch: "*"}),
      })
      return next
    } catch (error) {
      if (!preconditionFailed(error) || attempt === 7) throw error
      await wait(100 * 2 ** attempt)
    }
  }
}

// GitHub resets a draft release's tag to `untagged-<hash>` when an update
// omits tag_name. The stable `mentra-vX.Y.Z` draft is found by its tag, so
// losing it makes the next workflow allocate a second draft and split the
// release records between them.
export function releaseBodyUpdate(current, tag, body) {
  return current.draft ? {body, tag_name: tag} : {body}
}

export function releaseDownloadBody(body, repository, tag) {
  const url = `${artifactBaseUrl(repository, tag)}/index.html`
  if ((body || "").includes(url)) return body
  return `${body || ""}\n\n[Download release artifacts](${url}) — files are hosted on Mentra's artifact CDN.\n`
}

const INDEX_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mentra release artifacts</title><style>body{font:16px system-ui;max-width:1000px;margin:48px auto;padding:0 24px}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:12px;border-bottom:1px solid #ddd}code{font-size:12px;overflow-wrap:anywhere}a{color:#1765ce}</style><h1>Mentra release artifacts</h1><p id="status">Loading downloads…</p><table><thead><tr><th>File</th><th>Size</th><th>SHA-256</th></tr></thead><tbody></tbody></table><noscript><a href="_assets.json">Download the artifact manifest</a></noscript><script>fetch('_assets.json?read='+Date.now(),{cache:'no-store'}).then(r=>{if(!r.ok)throw Error('Could not load downloads');return r.json()}).then(index=>{document.querySelector('#status').textContent=index.repository+' · '+index.tag;for(const a of index.assets){const row=document.createElement('tr'),name=document.createElement('td'),size=document.createElement('td'),hash=document.createElement('td'),link=document.createElement('a'),code=document.createElement('code');link.textContent=a.name;link.href=a.browser_download_url;name.append(link);size.textContent=(a.size/1000000).toFixed(1)+' MB';code.textContent=a.digest.replace('sha256:','');hash.append(code);row.append(name,size,hash);document.querySelector('tbody').append(row)}}).catch(e=>document.querySelector('#status').textContent=e.message)</script></html>`

// Slack's in-app browser stalls APK downloads at 100%, so its Android buttons open this page: it hands
// the APK in its folder (?file=) to Chrome, which downloads it here if Chrome is missing.
const ANDROID_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Install on Android</title><style>body{font:17px system-ui;max-width:560px;margin:48px auto;padding:0 20px;color:#111}code{overflow-wrap:anywhere}.main{display:block;margin:24px 0 16px;padding:14px;border-radius:10px;background:#1765ce;color:#fff;text-align:center;text-decoration:none;font-weight:600}p{line-height:1.5}.note{color:#555;font-size:15px}</style><h1>Install on Android</h1><p id="status">Loading…</p><div id="install" hidden><a id="main" class="main"></a><p class="note" id="note">Slack's built-in browser stops APK downloads at 100%, so this opens the download in Chrome.</p></div><script>(()=>{const status=document.getElementById('status'),file=new URLSearchParams(location.search).get('file')||'';if(!/^[\\w.+-]+\\.apk$/.test(file)){status.textContent='This link does not name an Android app.';return}const apk=new URL(encodeURIComponent(file),location.href),main=document.getElementById('main');status.innerHTML='<code></code>';status.firstChild.textContent=file;if(/Android/i.test(navigator.userAgent)){main.textContent='Open in Chrome to download';main.href='intent://'+apk.host+apk.pathname+'#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url='+encodeURIComponent(apk.href)+';end'}else{main.textContent='Download';main.href=apk.href;document.getElementById('note').textContent='Open this page on the Android phone to install it there.'}document.getElementById('install').hidden=false})()</script></html>`

/** A Slack button's Android install: an APK on the artifact CDN opens its folder's install page; anything else is unchanged. */
export function androidInstallUrl(url) {
  const match = /^(https:\/\/artifactscdn\.mentraglass\.com\/[^/?#]+\/[^/?#]+\/releases\/[^/?#]+)\/([^/?#]+\.apk)$/.exec(url ?? "")
  if (!match) return url
  try {
    return `${match[1]}/${ANDROID_PAGE}?file=${encodeURIComponent(decodeURIComponent(match[2]))}`
  } catch {
    return url
  }
}

function writeDownloadPage(store, repository, tag) {
  const page = (name, body) => store.put(artifactPrefix(repository, tag) + name, body, {
    ContentType: "text/html; charset=utf-8",
    CacheControl: "no-cache",
  })
  return Promise.all([page("index.html", INDEX_HTML), page(ANDROID_PAGE, ANDROID_HTML)])
}

export async function publishR2Artifact({
  repository,
  release,
  name,
  file,
  store,
  replace = false,
  // With replace: the sha256 of the bytes the writer read and changed ("none": it read no file). Anything else
  // there is refused, and the upload's ETag condition makes that check atomic: a compare-and-swap.
  replaces,
  fingerprint,
  // {bucket, key}: where R2 already holds these bytes (copyWithinR2).
  copyFrom,
  verify = downloadAsset,
  log = console.log,
  phaseLog = console.error,
  updateRelease = true,
  wait = sleep,
}) {
  if (usesPrivateArtifactStorage(release))
    throw new Error("Refusing to publish private draft artifacts in the public R2 bucket")
  // A PR head's OTA index alone grows: each model's job adds its manifest when that model's firmware exists
  // (ota-index.mjs --extend, with `replaces`). The manifests and APKs it names never change.
  if (replace && release.tag_name === "pr-builds" && /^(?:asg-pr-|ota-pr-)/.test(name) &&
    !/^ota-pr-[1-9]\d*-[0-9a-f]{40}\.json$/.test(name))
    throw new Error("Exact PR ASG artifacts cannot be replaced; reuse the committed publication")
  if (replace && !["pr-builds", "oem-app-builds"].includes(release.tag_name))
    throw new Error("Replacement is only allowed for rolling PR/OEM builds")
  if (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid mobile build fingerprint")
  const key = artifactKey(repository, release.tag_name, name)
  const phase = (name, operation) => artifactPhase(`${key} publication ${name}`, operation, phaseLog)
  store ||= await phase("initialize storage", () => createR2Store())
  const digest = await phase("hash source", () => sha256File(file))
  const size = statSync(file).size
  const existing = await phase("inspect existing object", () => store.head(key))
  const matches = (head) => head && head.ContentLength === size && head.Metadata?.sha256 === digest
  if (existing && !matches(existing) && !replace)
    throw new Error(`Refusing to overwrite immutable R2 artifact ${name} with different bytes`)
  if (replaces !== undefined && (existing?.Metadata?.sha256 ?? "none") !== replaces && !matches(existing))
    throw new Error(`${name} changed since it was read: read it again`)
  const verifyPublic = async (asset) => {
    const verificationFile = `${file}.${randomUUID()}.verify`
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await phase(`verify public bytes attempt ${attempt + 1}`, () => verify(repository, asset, verificationFile))
          break
        } catch (error) {
          if (attempt === 2) throw error
          log(`Retrying public verification of ${name}: ${error.message}`)
          await wait(1000 * 2 ** attempt)
        }
      }
    } finally {
      await rm(verificationFile, {force: true})
    }
  }
  // Only a new PR artifact: its name is this run's or its digest's, so no other writer gives it other bytes.
  let verified = false
  if (!existing && !replace && release.tag_name === "pr-builds" && size >= COPY_MIN_BYTES && store.copy) {
    const source = await phase("copy object within R2", () =>
      copyWithinR2({store, key, file, digest, size, fingerprint, copyFrom, repository, tag: release.tag_name, name, log}),
    )
    if (source) {
      const copied = await phase("inspect copied object", () => store.head(key))
      try {
        if (!matches(copied)) throw new Error(`The copy of ${name} is not the bytes it names`)
        await verifyPublic(recordFromObject(repository, release.tag_name, name, copied))
        verified = true
        log(`Copied ${name} within R2 from ${source.bucket ? `${source.bucket}/` : ""}${source.key}`)
      } catch (error) {
        // Never leave other bytes under this name: remove the copy and upload the file.
        log(`Uploading ${name} instead of its copy: ${error.message}`)
        await phase("remove copied object", () => store.remove(key))
      }
    }
  }
  if (!verified && (!matches(existing) || replace)) {
    try {
      await phase("upload object", () => store.upload(key, file, digest, {replace, etag: existing?.ETag, fingerprint}))
    } catch (error) {
      // A lost completion response or a concurrent identical publisher is safe
      // to reconcile; an incomplete multipart upload never becomes an object.
      if (!matches(await phase("reconcile upload", () => store.head(key)))) throw error
    }
  }
  const committed = await phase("inspect committed object", () => store.head(key))
  if (!matches(committed)) throw new Error(`Committed R2 artifact ${name} changed during publication`)
  const asset = recordFromObject(repository, release.tag_name, name, committed)
  if (!verified) await verifyPublic(asset)
  await phase("commit index", () =>
    updateIndex(store, repository, release.tag_name, (assets) => [...assets.filter((a) => a.name !== name), asset]),
  )
  await phase("write download page", () => writeDownloadPage(store, repository, release.tag_name))
  if (updateRelease) {
    const current = await phase("read GitHub release", () => resolveRelease(repository, {releaseId: release.id}))
    const body = releaseDownloadBody(current.body, repository, release.tag_name)
    if (body !== current.body)
      await phase("update GitHub download link", () =>
        gh(["api", "--method", "PATCH", `repos/${repository}/releases/${release.id}`, "--input", "-"], {
          input: JSON.stringify(releaseBodyUpdate(current, release.tag_name, body)),
        }),
      )
  }
  log(`Published ${name} (${size} bytes, sha256:${digest}) at ${asset.url}`)
  return asset
}
