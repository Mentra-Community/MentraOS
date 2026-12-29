import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import path from "node:path"
import {Readable} from "node:stream"
import test from "node:test"

import {
  artifactKey,
  artifactHeaders,
  artifactUrl,
  downloadAsset,
  mergeAssets,
  publishR2Artifact,
  readArtifactIndex,
  readPublicIndex,
  releaseBodyUpdate,
  releaseDownloadBody,
  resolveArtifactUrl,
  sha256File,
  updateIndex,
  usesPrivateArtifactStorage,
  validateIndex,
} from "./release-artifact-storage.mjs"
import {matchesPattern, parseArgs, removeAsset} from "./release-assets.mjs"
import {copySource} from "./publish-immutable-release-asset.mjs"

const repository = "Mentra-Community/MentraOS"
const release = {id: 123, tag_name: "mentra-builds-v3.2.0", draft: false}
const digest = "a".repeat(64)
function asset(name = "one.apk") {
  const url = artifactUrl(repository, release.tag_name, name)
  return {
    id: `r2:${artifactKey(repository, release.tag_name, name)}`,
    name,
    size: 10,
    digest: `sha256:${digest}`,
    state: "uploaded",
    url,
    browser_download_url: url,
  }
}

function memoryStore() {
  const values = new Map()
  let sequence = 0
  return {
    values,
    // Other buckets of the account: name -> Map(key -> {body, metadata}).
    buckets: {},
    uploads: 0,
    copies: 0,
    async list(prefix) {
      return [...values]
        .filter(([key]) => key.startsWith(prefix))
        .map(([Key, value]) => ({Key, ETag: value.etag, LastModified: value.modified}))
    },
    async head(key, bucket) {
      const value = (bucket ? this.buckets[bucket] : values)?.get(key)
      return value
        ? {ContentLength: value.body.length, Metadata: value.metadata, ETag: value.etag, LastModified: value.modified}
        : null
    },
    async read(key) {
      const value = values.get(key)
      return value ? {body: value.body.toString(), etag: value.etag} : null
    },
    async put(key, body, options = {}) {
      const old = values.get(key)
      if ((options.IfNoneMatch === "*" && old) || (options.IfMatch && old?.etag !== options.IfMatch)) {
        throw Object.assign(new Error("Precondition failed"), {$metadata: {httpStatusCode: 412}})
      }
      values.set(key, {
        body: Buffer.from(body),
        etag: `etag-${++sequence}`,
        metadata: options.Metadata,
        modified: new Date(),
        cacheControl: options.CacheControl,
      })
    },
    async upload(key, file, hash, options = {}) {
      this.uploads++
      await this.put(key, await readFile(file), {
        ...artifactHeaders(file, hash, options.fingerprint),
        ...(options.etag ? {IfMatch: options.etag} : {IfNoneMatch: "*"}),
      })
    },
    async copy(key, source, file, hash, options = {}) {
      this.copies++
      const from = (source.bucket ? this.buckets[source.bucket] : values).get(source.key)
      const {ContentLength, ...headers} = artifactHeaders(file, hash, options.fingerprint)
      values.set(key, {body: from.body, etag: `etag-${++sequence}`, metadata: headers.Metadata, modified: new Date(),
        cacheControl: headers.CacheControl})
    },
    async remove(key) {
      values.delete(key)
    },
  }
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "r2-artifact-test-"))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const file = path.join(directory, "file.apk")
  await writeFile(file, "signed APK bytes")
  const store = memoryStore()
  return {
    repository,
    release,
    name: "file.apk",
    file,
    store,
    updateRelease: false,
    log() {},
    phaseLog() {},
    verify: async () => {},
    wait: async () => {},
  }
}

test("serves iPhone installation pages and manifests with browser-compatible MIME types", async (t) => {
  const {file} = await fixture(t)
  for (const [ext, type] of [
    ["html", "text/html; charset=utf-8"],
    ["plist", "text/xml; charset=utf-8"],
    ["ipa", "application/octet-stream"],
    ["json", "application/json"],
  ]) {
    const candidate = `${file}.${ext}`
    await writeFile(candidate, "test bytes")
    const headers = artifactHeaders(candidate, digest)
    assert.equal(headers.ContentType, type)
    assert.equal(headers.CacheControl, "no-store")
  }
})

test("artifact keys preserve release identity and reject traversal/reserved index names", () => {
  assert.equal(
    artifactUrl(repository, "v1.2.3", "file name.apk"),
    "https://artifactscdn.mentraglass.com/Mentra-Community/MentraOS/releases/v1.2.3/file%20name.apk",
  )
  for (const name of ["../file", "a/b", "a\\b", "_assets.json", "index.html", "android.html", "..", ""]) {
    assert.throws(() => artifactKey(repository, "v1", name))
  }
  assert.throws(() => artifactKey(repository, "../v1", "a.apk"))
})

test("internal R2 recovery streams authoritative bytes when the public CDN is unavailable", async (t) => {
  const {file, store} = await fixture(t)
  const chunks = [Buffer.from('{"owner":"coordinated-run:38421666968",'), Buffer.from('"buildNumber":310000543}')]
  const bytes = Buffer.concat(chunks)
  const key = artifactKey(repository, release.tag_name, "mentra-build-number-310000543.json")
  const requests = []
  store.get = async (actual) => {
    requests.push(actual)
    return {
      Body: Readable.from(chunks),
      ContentLength: bytes.length,
      Metadata: {sha256: createHash("sha256").update(bytes).digest("hex")},
      LastModified: new Date(),
      ETag: "marker-etag",
    }
  }
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Public CDN is unavailable")
  })
  await downloadAsset(repository, {id: `r2:${key}`}, file, {store})
  assert.deepEqual(await readFile(file), bytes)
  assert.deepEqual(requests, [key])
  assert.equal(globalThis.fetch.mock.callCount(), 0)
})

test("internal R2 corruption or missing checksum cannot replace a previously verified file", async (t) => {
  const {file, store} = await fixture(t)
  const original = await readFile(file)
  const key = artifactKey(repository, release.tag_name, "mentra-build-number-310000543.json")
  const cases = [
    {ContentLength: 10, Metadata: {sha256: digest}, expected: /size mismatch/},
    {ContentLength: 3, Metadata: {sha256: digest}, expected: /SHA-256 mismatch/},
    {ContentLength: 3, Metadata: {}, expected: /invalid checksum/},
  ]
  for (const {expected, ...metadata} of cases) {
    let body
    store.get = async () => ({...metadata, LastModified: new Date(), Body: (body = Readable.from(["bad"]))})
    await assert.rejects(downloadAsset(repository, {id: `r2:${key}`}, file, {store}), expected)
    assert.ok(body.destroyed)
    assert.deepEqual(await readFile(file), original)
    assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)])
  }
})

test("internal R2 recovery keeps one deadline across the authenticated request and stream", async (t) => {
  const {file, store} = await fixture(t)
  const original = await readFile(file)
  const controller = new AbortController()
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds, 15 * 60_000)
    return controller.signal
  })
  let body
  store.get = async (_key, {signal}) => {
    assert.equal(signal, controller.signal)
    return {
      ContentLength: 100,
      Metadata: {sha256: digest},
      LastModified: new Date(),
      Body: (body = new Readable({
        read() {
          this.push("partial bytes")
          controller.abort()
        },
      })),
    }
  }
  await assert.rejects(downloadAsset(repository, {id: asset().id}, file, {store}), /aborted/)
  assert.ok(body.destroyed)
  assert.deepEqual(await readFile(file), original)
  assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)])
  assert.equal(AbortSignal.timeout.mock.callCount(), 1)
})

test("internal R2 recovery rejects foreign or malformed IDs before reading and never treats a missing object as success", async (t) => {
  const {file, store} = await fixture(t)
  const requests = []
  store.get = async (key) => {
    requests.push(key)
    return null
  }
  for (const id of [
    "r2:Other/Repo/releases/v1/marker.json",
    `r2:${repository}/releases/v1/../marker.json`,
    `r2:${repository}/releases/v1/nested/marker.json`,
    `r2:${repository}/releases/v1/_assets.json`,
  ]) {
    await assert.rejects(downloadAsset(repository, {id}, file, {store}), /different repository|Invalid/)
  }
  assert.deepEqual(requests, [])
  const key = artifactKey(repository, release.tag_name, "mentra-build-number-310000543.json")
  await assert.rejects(downloadAsset(repository, {id: `r2:${key}`}, file, {store}), /is missing/)
  assert.deepEqual(requests, [key])
})

test("public download verification still uses the CDN and verifies the recorded bytes", async (t) => {
  const {file} = await fixture(t)
  const bytes = Buffer.from("signed public APK")
  const record = {...asset(), size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`}
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, record.url)
    return new Response(bytes)
  })
  await downloadAsset(repository, record, file)
  assert.deepEqual(await readFile(file), bytes)
  assert.equal(globalThis.fetch.mock.callCount(), 1)
})

test("public index fails closed on wrong release, altered download URLs, and duplicate entries", () => {
  const index = {schemaVersion: 1, repository, tag: release.tag_name, assets: [asset()]}
  assert.equal(validateIndex(index, repository, release.tag_name), index)
  assert.throws(() => validateIndex({...index, tag: "other"}, repository, release.tag_name))
  assert.throws(() =>
    validateIndex(
      {...index, assets: [{...asset(), url: "https://untrusted.example/a.apk"}]},
      repository,
      release.tag_name,
    ),
  )
  assert.throws(() => validateIndex({...index, assets: [asset(), asset()]}, repository, release.tag_name))
})

test("missing public index permits legacy lookup; service failures never masquerade as absence", async () => {
  assert.deepEqual((await readPublicIndex(repository, release.tag_name, async () => ({status: 404}))).assets, [])
  await assert.rejects(
    readPublicIndex(repository, release.tag_name, async () => ({status: 503, ok: false})),
    /HTTP 503/,
  )
})

test("R2 entries supersede matching legacy names while keeping old-only assets readable", () => {
  assert.deepEqual(
    mergeAssets(
      [
        {id: 1, name: "one.apk"},
        {id: 2, name: "old.apk"},
      ],
      [asset()],
    ),
    [{id: 2, name: "old.apk"}, asset()],
  )
})

test("mobile URLs preserve private and historical storage while routing new public files to R2", () => {
  const privateRelease = {...release, draft: true, tag_name: "mentra-production-promotion-v3.2.0-attempt-1"}
  const legacy = {
    ...asset(),
    id: 123,
    browser_download_url: "https://github.com/Mentra-Community/MentraOS/releases/download/mentra-builds-v3.2.0/one.apk",
  }
  for (const name of ["new.apk", "new.aab", "new.ipa"]) {
    assert.equal(
      resolveArtifactUrl(repository, privateRelease, name, [], {allowMissing: true}),
      `https://github.com/${repository}/releases/download/${privateRelease.tag_name}/${name}`,
    )
    assert.equal(
      resolveArtifactUrl(repository, release, name, [], {allowMissing: true}),
      artifactUrl(repository, release.tag_name, name),
    )
  }
  assert.equal(resolveArtifactUrl(repository, release, legacy.name, [legacy]), legacy.browser_download_url)
  assert.equal(
    resolveArtifactUrl(repository, release, legacy.name, [asset()], {legacy: [legacy]}),
    legacy.browser_download_url,
  )
  assert.equal(resolveArtifactUrl(repository, release, "one.apk", [asset()]), asset().url)
  assert.throws(() => resolveArtifactUrl(repository, release, "missing.apk", []), /Expected an existing/)
})

test("private promotion drafts remain private; final production distribution uses the CDN", () => {
  assert.equal(
    usesPrivateArtifactStorage({draft: true, tag_name: "mentra-production-promotion-v3.2.0-attempt-1"}),
    true,
  )
  assert.equal(usesPrivateArtifactStorage({draft: true, tag_name: "unrelated-private-draft"}), true)
  assert.equal(usesPrivateArtifactStorage({draft: true, tag_name: "mentra-v3.2.0"}), false)
  assert.equal(usesPrivateArtifactStorage(release), false)
})

test("concurrent publishers preserve both artifact records through conditional index updates", async () => {
  const store = memoryStore()
  await Promise.all(
    ["one.apk", "two.apk"].map((name) =>
      updateIndex(
        store,
        repository,
        release.tag_name,
        (old) => [...old, asset(name)],
        async () => {},
      ),
    ),
  )
  const index = JSON.parse((await store.read(`${repository}/releases/${release.tag_name}/_assets.json`)).body)
  assert.deepEqual(
    index.assets.map((a) => a.name),
    ["one.apk", "two.apk"],
  )
})

test("exact PR ASG artifacts reject replacement before storage access", async (t) => {
  const options = await fixture(t)
  for (const name of ['asg-pr-12-source-digest.apk', 'ota-pr-12-source.json', `ota-pr-12-${'a'.repeat(40)}-mentra-live.json`]) {
    await assert.rejects(publishR2Artifact({...options, release: {...release, tag_name: 'pr-builds'}, name,
      replace: true}), /cannot be replaced/)
  }
  assert.equal(options.store.uploads, 0)
})

test("a PR head's OTA index may grow; its model manifests may not", async (t) => {
  const options = await fixture(t)
  const scope = {...options, release: {...release, tag_name: 'pr-builds'}, name: `ota-pr-12-${'a'.repeat(40)}.json`}
  await publishR2Artifact({...scope, replace: true, replaces: 'none'})
  const read = await sha256File(options.file)
  await writeFile(options.file, 'index with a second model')
  await assert.rejects(publishR2Artifact({...scope, replace: true, replaces: 'none'}), /changed since it was read/)
  await assert.rejects(publishR2Artifact({...scope, replace: true, replaces: 'f'.repeat(64)}), /changed since it was read/)
  await publishR2Artifact({...scope, replace: true, replaces: read})
  const committed = await options.store.head(artifactKey(repository, 'pr-builds', scope.name))
  assert.equal(committed.Metadata.sha256, await sha256File(options.file))
})

test("concurrent PR manifest publishers cannot replace the first committed different bytes", async (t) => {
  const options = await fixture(t)
  const second = path.join(path.dirname(options.file), 'other.json')
  await writeFile(second, 'different signed APK manifest')
  const scope = {...options, release: {...release, tag_name: 'pr-builds'}, name: 'ota-pr-12-source.json'}
  const results = await Promise.allSettled([publishR2Artifact(scope), publishR2Artifact({...scope, file: second})])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.filter(row => row.status === 'rejected').length, 1)
  const committed = await options.store.head(artifactKey(repository, 'pr-builds', scope.name))
  const winner = results.find(row => row.status === 'fulfilled').value
  assert.equal(`sha256:${committed.Metadata.sha256}`, winner.digest)
  const old = committed.Metadata.sha256
  await assert.rejects(publishR2Artifact({...scope, file: old === await sha256File(second) ? options.file : second}), /overwrite immutable/)
  assert.equal((await options.store.head(artifactKey(repository, 'pr-builds', scope.name))).Metadata.sha256, old)
})

test("an upload-completion response lost after commit reconciles and publishes verified bytes", async (t) => {
  const options = await fixture(t)
  const upload = options.store.upload.bind(options.store)
  options.store.upload = async (...args) => {
    await upload(...args)
    throw new Error("Lost completion response")
  }
  const result = await publishR2Artifact(options)
  assert.equal(options.store.uploads, 1)
  assert.match(result.digest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(
    JSON.parse((await options.store.read(`${repository}/releases/${release.tag_name}/_assets.json`)).body).assets
      .length,
    1,
  )
})

test("publication identifies pending verification before any index commit", async (t) => {
  const options = await fixture(t)
  const messages = []
  options.phaseLog = (message) => messages.push(message)
  let finishVerification
  let enteredVerification
  const entered = new Promise((resolve) => {
    enteredVerification = resolve
  })
  options.verify = () => {
    enteredVerification()
    return new Promise((resolve) => {
      finishVerification = resolve
    })
  }
  const publication = publishR2Artifact(options)
  await entered
  assert.match(messages.at(-1), /verify public bytes attempt 1: started$/)
  assert.equal(await options.store.read(`${repository}/releases/${release.tag_name}/_assets.json`), null)
  finishVerification()
  await publication
  assert.ok(messages.some((message) => /verify public bytes attempt 1: completed$/.test(message)))
  assert.ok(messages.some((message) => /commit index: completed$/.test(message)))
  assert.match(messages.at(-1), /write download page: completed$/)
})

test("publication logs the failing phase without logging or replacing its error", async (t) => {
  const options = await fixture(t)
  const messages = []
  options.phaseLog = (message) => messages.push(message)
  const error = new Error("private request credentials")
  options.store.read = async () => {
    throw error
  }
  await assert.rejects(publishR2Artifact(options), (actual) => actual === error)
  assert.match(messages.at(-1), /commit index: failed$/)
  assert.ok(!messages.some((message) => message.includes(error.message)))
  assert.ok(!messages.some((message) => /write download page/.test(message)))
})

test("recovery identifies public verification and reuses committed bytes without another upload", async (t) => {
  const options = await fixture(t)
  await publishR2Artifact(options)
  options.store.values.delete(`${repository}/releases/${release.tag_name}/_assets.json`)
  const messages = []
  options.phaseLog = (message) => messages.push(message)
  const recovered = await readArtifactIndex(repository, release.tag_name, options)
  assert.equal(options.store.uploads, 1)
  assert.equal(recovered.assets.length, 1)
  assert.ok(messages.some((message) => /recovery verify public bytes file.apk: started$/.test(message)))
  assert.ok(messages.some((message) => /recovery verify public bytes file.apk: completed$/.test(message)))
  assert.ok(messages.some((message) => /recovery commit recovered index: completed$/.test(message)))
})

test("recovery skips the Android install page another branch's publisher writes beside the artifacts", async (t) => {
  const options = await fixture(t)
  await publishR2Artifact(options)
  // As staging's publisher writes it: a page with no checksum metadata, newer than the index.
  await options.store.put(`${repository}/releases/${release.tag_name}/android.html`, "<!doctype html>", {
    ContentType: "text/html; charset=utf-8",
  })
  const index = await readArtifactIndex(repository, release.tag_name, options)
  assert.deepEqual(
    index.assets.map((entry) => entry.name),
    ["file.apk"],
  )
})

test("default recovery diagnostics use stderr and leave JSON stdout clean", async (t) => {
  const options = await fixture(t)
  await publishR2Artifact(options)
  options.store.values.delete(`${repository}/releases/${release.tag_name}/_assets.json`)
  delete options.phaseLog
  const stderr = []
  const stdout = []
  t.mock.method(console, "error", (message) => stderr.push(message))
  t.mock.method(console, "log", (message) => stdout.push(message))
  await readArtifactIndex(repository, release.tag_name, options)
  assert.ok(stderr.length > 0)
  assert.deepEqual(stdout, [])
})

test("a retry verifies and reuses the existing object without uploading it again", async (t) => {
  const options = await fixture(t)
  let verifications = 0
  options.verify = async () => {
    verifications++
  }
  await publishR2Artifact(options)
  await publishR2Artifact(options)
  assert.equal(options.store.uploads, 1)
  assert.equal(verifications, 2)
})

test("immutable artifacts refuse different bytes before any replacement upload", async (t) => {
  const options = await fixture(t)
  await publishR2Artifact(options)
  await writeFile(options.file, "different signed APK")
  await assert.rejects(publishR2Artifact(options), /Refusing to overwrite immutable/)
  assert.equal(options.store.uploads, 1)
})

test("publish-delete-rebuild does not serve stale cached bytes at the same URL", async (t) => {
  const options = await fixture(t)
  const cache = new Map()
  options.verify = async (_repository, record, file) => {
    const stored = options.store.values.get(record.id.slice(3))
    let response = cache.get(record.url)
    if (!response || ["no-cache", "no-store"].includes(response.cacheControl)) {
      response = {...stored}
      if (response.cacheControl !== "no-store") cache.set(record.url, response)
    }
    await writeFile(file, response.body)
    assert.equal(`sha256:${await sha256File(file)}`, record.digest)
  }
  const first = await publishR2Artifact(options)
  await removeAsset(repository, first.id, options.store)
  await writeFile(options.file, "rebuilt signed bytes after incomplete-pair cleanup")
  const rebuilt = await publishR2Artifact(options)
  assert.equal(rebuilt.url, first.url)
  assert.notEqual(rebuilt.digest, first.digest)
})

test("failed public verification cannot publish a download record", async (t) => {
  const options = await fixture(t)
  options.verify = async () => {
    throw new Error("Downloaded artifact SHA-256 mismatch")
  }
  await assert.rejects(publishR2Artifact(options), /SHA-256 mismatch/)
  assert.equal(await options.store.read(`${repository}/releases/${release.tag_name}/_assets.json`), null)
  await assert.rejects(readArtifactIndex(repository, release.tag_name, options), /SHA-256 mismatch/)
})

test("a restarted build discovers verified committed bytes after index publication failed", async (t) => {
  const options = await fixture(t)
  const indexKey = `${repository}/releases/${release.tag_name}/_assets.json`
  const put = options.store.put.bind(options.store)
  options.store.put = async (key, ...args) => {
    if (key === indexKey) throw new Error("Job stopped before indexing")
    return put(key, ...args)
  }
  await assert.rejects(publishR2Artifact(options), /Job stopped/)
  assert.equal(await options.store.read(indexKey), null)
  options.store.put = put
  let verifications = 0
  options.verify = async (_repo, record, file) => {
    verifications++
    await writeFile(file, options.store.values.get(record.id.slice(3)).body)
    assert.equal(record.digest, `sha256:${await sha256File(file)}`)
    assert.equal(record.size, (await readFile(file)).length)
  }
  const index = await readArtifactIndex(repository, release.tag_name, options)
  assert.deepEqual(
    index.assets.map((a) => a.name),
    [options.name],
  )
  assert.equal(JSON.parse((await options.store.read(indexKey)).body).assets[0].digest, index.assets[0].digest)
  assert.ok(await options.store.read(`${repository}/releases/${release.tag_name}/index.html`))
  assert.match((await options.store.read(`${repository}/releases/${release.tag_name}/android.html`)).body, /intent:\/\//)
  // The next lookup sees this as reusable, without downloading or rebuilding.
  assert.deepEqual(await readArtifactIndex(repository, release.tag_name, options), index)
  assert.equal(verifications, 1)
  await publishR2Artifact(options)
  assert.equal(options.store.uploads, 1)
})

test("recovery restores PR reuse fingerprints and repairs an interrupted rolling replacement", async (t) => {
  const options = {
    ...(await fixture(t)),
    release: {...release, tag_name: "pr-builds"},
    replace: true,
    fingerprint: digest,
  }
  const first = await publishR2Artifact(options)
  await writeFile(options.file, "next signed APK")
  await assert.rejects(
    publishR2Artifact({
      ...options,
      verify: async () => {
        throw new Error("Job stopped")
      },
    }),
    /Job stopped/,
  )
  const index = await readArtifactIndex(repository, "pr-builds", options)
  assert.equal(index.assets.length, 1)
  assert.notEqual(index.assets[0].digest, first.digest)
  assert.equal(index.assets[0].label, `mobile-v1:${digest}:${await sha256File(options.file)}`)
})

test("recovery cannot replace a newer concurrently published rolling record", async (t) => {
  const options = {...(await fixture(t)), release: {...release, tag_name: "pr-builds"}, replace: true}
  await assert.rejects(
    publishR2Artifact({
      ...options,
      verify: async () => {
        throw new Error("Job stopped")
      },
    }),
    /Job stopped/,
  )
  const index = await readArtifactIndex(repository, "pr-builds", {
    store: options.store,
    verify: async () => {
      await writeFile(options.file, "a newer successful publication")
      await publishR2Artifact(options)
    },
  })
  assert.equal(index.assets[0].digest, `sha256:${await sha256File(options.file)}`)
})

test("recovery never resurrects expired rolling objects awaiting lifecycle deletion", async (t) => {
  const options = {...(await fixture(t)), release: {...release, tag_name: "pr-builds"}, replace: true}
  await assert.rejects(
    publishR2Artifact({
      ...options,
      verify: async () => {
        throw new Error("Job stopped")
      },
    }),
    /Job stopped/,
  )
  options.store.values.get(artifactKey(repository, "pr-builds", options.name)).modified = new Date(
    Date.now() - 8 * 86400000,
  )
  assert.deepEqual((await readArtifactIndex(repository, "pr-builds", options)).assets, [])
})

test("upload failure without a committed matching object stays failed", async (t) => {
  const options = await fixture(t)
  options.store.upload = async () => {
    throw new Error("Storage unavailable")
  }
  await assert.rejects(publishR2Artifact(options), /Storage unavailable/)
  assert.equal(options.store.values.size, 0)
})

test("rolling PR artifacts can be replaced atomically and keep their mobile reuse fingerprint", async (t) => {
  const options = {
    ...(await fixture(t)),
    release: {...release, tag_name: "pr-builds"},
    replace: true,
    fingerprint: digest,
  }
  await publishR2Artifact(options)
  await writeFile(options.file, "rebuilt APK")
  const result = await publishR2Artifact(options)
  assert.equal(options.store.uploads, 2)
  assert.equal(result.label, `mobile-v1:${digest}:${result.digest.slice(7)}`)
  await assert.rejects(publishR2Artifact({...options, release}), /Replacement is only allowed/)
})

test("release body updates keep a draft's tag", () => {
  assert.deepEqual(releaseBodyUpdate({draft: true}, "mentra-v3.2.1", "notes"), {
    body: "notes",
    tag_name: "mentra-v3.2.1",
  })
  assert.deepEqual(releaseBodyUpdate({draft: false}, "mentra-v3.2.1", "notes"), {body: "notes"})
})

test("release notes retain existing text and add one CDN download index link", () => {
  const body = releaseDownloadBody("Existing release notes", repository, release.tag_name)
  assert.match(body, /^Existing release notes/)
  assert.match(body, /artifactscdn\.mentraglass\.com/)
  assert.equal(releaseDownloadBody(body, repository, release.tag_name), body)
})

test("download patterns support multiple exact/glob selections without interpreting regexp punctuation", () => {
  assert.deepEqual(parseArgs(["--tag", "v1", "--pattern", "a.json", "--pattern", "*.apk", "--clobber"]).patterns, [
    "a.json",
    "*.apk",
  ])
  assert.equal(matchesPattern("app-1.apk", "app-*.apk"), true)
  assert.equal(matchesPattern("app-1Xapk", "app-*.apk"), false)
})

// A PR build's file, big enough to copy within R2 rather than upload.
async function prBuild(t, bytes = Buffer.alloc(1536 * 1024, "a")) {
  const options = await fixture(t)
  await writeFile(options.file, bytes)
  // The public bytes are the store's: verification hashes what the name holds.
  options.verify = async (_repository, asset) => {
    const body = options.store.values.get(asset.id.slice(3)).body
    if (`sha256:${createHash("sha256").update(body).digest("hex")}` !== asset.digest)
      throw new Error("Downloaded artifact SHA-256 mismatch")
  }
  return {...options, release: {...release, tag_name: "pr-builds"}}
}

test("a PR file the folder already holds is copied within R2, not uploaded again", async (t) => {
  const options = await prBuild(t)
  await publishR2Artifact({...options, name: `asg-pr-1-${"a".repeat(40)}-x.apk`})
  const asset = await publishR2Artifact({...options, name: `asg-pr-2-${"b".repeat(40)}-x.apk`})
  assert.equal(options.store.uploads, 1)
  assert.equal(options.store.copies, 1)
  assert.equal(asset.digest, `sha256:${await sha256File(options.file)}`)
  const index = JSON.parse((await options.store.read(`${repository}/releases/pr-builds/_assets.json`)).body)
  assert.deepEqual(index.assets.map((a) => a.name), [`asg-pr-1-${"a".repeat(40)}-x.apk`, `asg-pr-2-${"b".repeat(40)}-x.apk`])
})

test("a PR file is copied from the bucket the build handed it off in", async (t) => {
  const options = await prBuild(t)
  options.store.buckets["mentra-ci-shadow"] = new Map([["pr-ios-handoff/9-1/app.ipa", {body: await readFile(options.file)}]])
  const asset = await publishR2Artifact({...options, name: "app.ipa", fingerprint: "f".repeat(64),
    copyFrom: {bucket: "mentra-ci-shadow", key: "pr-ios-handoff/9-1/app.ipa"}})
  assert.equal(options.store.uploads, 0)
  assert.equal(options.store.copies, 1)
  assert.equal(asset.label, `mobile-v1:${"f".repeat(64)}:${await sha256File(options.file)}`)
})

test("a copy of other bytes is removed and the file uploaded", async (t) => {
  const options = await prBuild(t)
  options.store.buckets.shadow = new Map([["handoff/app.ipa", {body: Buffer.alloc(1536 * 1024, "b")}]])
  const asset = await publishR2Artifact({...options, name: "app.ipa", copyFrom: {bucket: "shadow", key: "handoff/app.ipa"}})
  assert.equal(options.store.copies, 1)
  assert.equal(options.store.uploads, 1)
  assert.equal(asset.digest, `sha256:${await sha256File(options.file)}`)
  assert.deepEqual(options.store.values.get(asset.id.slice(3)).body, await readFile(options.file))
})

test("a missing source, a small file or a release's file is uploaded", async (t) => {
  const options = await prBuild(t)
  await publishR2Artifact({...options, name: "one.ipa", copyFrom: {bucket: "shadow", key: "gone.ipa"}})
  assert.deepEqual([options.store.uploads, options.store.copies], [1, 0])
  await publishR2Artifact({...options, release, name: "one.ipa"})
  await publishR2Artifact({...options, release, name: "two.ipa"})
  assert.deepEqual([options.store.uploads, options.store.copies], [3, 0])
  await writeFile(options.file, "a small record")
  await publishR2Artifact({...options, name: "record.json"})
  await publishR2Artifact({...options, name: "record-again.json"})
  assert.deepEqual([options.store.uploads, options.store.copies], [5, 0])
})

test("--copy-from names a bucket and a key", () => {
  assert.equal(copySource(undefined), undefined)
  assert.deepEqual(copySource("mentra-ci-shadow/pr-ios-handoff/9-1/app.ipa"),
    {bucket: "mentra-ci-shadow", key: "pr-ios-handoff/9-1/app.ipa"})
  for (const value of ["", "bucket", "bucket/", "Bucket/key", "bucket/../key", "bucket/a//b"])
    assert.throws(() => copySource(value), /--copy-from/)
})
