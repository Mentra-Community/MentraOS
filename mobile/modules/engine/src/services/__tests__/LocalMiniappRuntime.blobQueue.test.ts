import {afterEach, beforeEach, expect, mock, test} from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import {MiniappErrorCode, MiniappRequestType} from "@mentra/miniapp"

// The real blob dispatch, queue and store: a file picker the person leaves open must not hold up the miniapp's
// other blobs, whose requests the SDK gives 60 seconds.
const pathname = (parts: Array<string | {path: string}>) =>
  path.join(...parts.map((p) => (typeof p === "string" ? p.replace(/^file:\/\//, "") : p.path)))
class Entry {
  path: string
  constructor(...parts: Array<string | {path: string}>) {
    this.path = pathname(parts)
  }
  get uri() {
    return `file://${this.path}`
  }
  get exists() {
    return fs.existsSync(this.path)
  }
}
class Directory extends Entry {
  create() {
    fs.mkdirSync(this.path, {recursive: true})
  }
}
class File extends Entry {
  get size() {
    return fs.statSync(this.path).size
  }
  get md5() {
    return "md5"
  }
  create() {
    fs.mkdirSync(path.dirname(this.path), {recursive: true})
    fs.writeFileSync(this.path, "")
  }
  delete() {
    fs.unlinkSync(this.path)
  }
  moveSync(target: File) {
    fs.renameSync(this.path, target.path)
    this.path = target.path
  }
  rename(name: string) {
    this.moveSync(new File(path.dirname(this.path), name))
  }
  open() {
    return {offset: 0, writeBytesSync: (bytes: Uint8Array) => fs.appendFileSync(this.path, bytes), close: () => {}}
  }
}
const Paths = {cache: "", document: "", availableDiskSpace: 1024 ** 3}
mock.module("expo-file-system", () => ({Directory, File, Paths}))
mock.module("expo-file-system/legacy", () => ({FileSystemUploadType: {}, uploadAsync: async () => ({status: 200})}))
let choose!: (result: unknown) => void
mock.module("expo-document-picker", () => ({
  getDocumentAsync: () => new Promise((resolve) => (choose = resolve)),
}))
mock.module("react-native-share", () => ({default: {open: async () => {}}}))
mock.module("@mentra/crust", () => ({default: {canonicalFilePath: () => null}}))
const values = new Map<string, unknown>()
const missing = {is_ok: () => false, is_error: () => true}
const found = (value?: unknown) => ({is_ok: () => true, is_error: () => false, value})
mock.module("../../utils/storage/storage", () => ({
  storage: {
    load: (key: string) => (values.has(key) ? found(values.get(key)) : missing),
    save: (key: string, value: unknown) => (values.set(key, value), found()),
    remove: (key: string) => (values.delete(key), found()),
    getAllKeys: () => [...values.keys()],
  },
}))
mock.module("../../utils/timers", () => ({BgTimer: {setTimeout: () => 0, clearTimeout: () => {}}}))
const {BlobStore} = await import("../BlobStore")
const {MiniappRequests} = await import("../MiniappRequests")

const source = fs.readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const method = (name: string) => {
  const start = source.search(new RegExp(`^  private ${name}\\(`, "m"))
  if (start < 0) throw new Error(`Missing method ${name}`)
  const rest = source.slice(start)
  return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
}
const cases = [...source.matchAll(/^ {6}case MiniappRequestType\.BLOB_\w+:\n[\s\S]*?^ {8}break$/gm)].map(
  ([text]) => text,
)
const code = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host {
  dispatch(packageName, payload, requestId) { switch (payload.type) { ${cases.join("\n")} } }
  ${method("enqueueBlobRequest")} ${method("handleBlobRequestError")}
}`)
const Host = new Function(
  "MiniappRequestType",
  "MiniappErrorCode",
  "cloudClientService",
  "LOG_TAG",
  `${code}; return Host`,
)(MiniappRequestType, MiniappErrorCode, {resolveMentraUserId: async () => "mu_1"}, "TEST")

const app = "com.acme.camera"
let root: string
let answers: Array<{id: string; ok: boolean; data?: any}>
let host: {dispatch(app: string, payload: object, id: string): void}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blob-queue-test-"))
  Paths.cache = path.join(root, "cache")
  Paths.document = path.join(root, "documents")
  fs.mkdirSync(Paths.cache)
  fs.mkdirSync(Paths.document)
  values.clear()
  answers = []
  const sendResult = (_app: string, id: string | undefined, ok: boolean, data?: unknown) =>
    void answers.push({id: id!, ok, data})
  const requests = new MiniappRequests(() => {})
  host = Object.assign(new Host(), {
    connectedApps: new Map([[app, {}]]),
    blobRequestQueues: new Map(),
    requests,
    sendResult,
    blobStore: new BlobStore({
      sendResult,
      waitForPerson: requests.waitForPerson,
      getPartition: () => ({id: "core.mu_1.p", dataName: app, personalUserId: null}) as never,
    }),
  })
})
afterEach(() => fs.rmSync(root, {recursive: true}))

test("an open file picker holds up none of the miniapp's other blob requests", async () => {
  host.dispatch(app, {type: MiniappRequestType.BLOB_IMPORT, key: "picked"}, "import")
  // What blob.set sends, then blob.get.
  host.dispatch(app, {type: MiniappRequestType.BLOB_CREATE, key: "note", mimeType: "text/plain"}, "create")
  host.dispatch(app, {type: MiniappRequestType.BLOB_WRITE, key: "note", base64: btoa("hello")}, "write")
  host.dispatch(app, {type: MiniappRequestType.BLOB_COMMIT, key: "note"}, "commit")
  host.dispatch(app, {type: MiniappRequestType.BLOB_GET, key: "note"}, "get")
  await settle()
  expect(answers.map(({id, ok}) => [id, ok])).toEqual([
    ["create", true],
    ["write", true],
    ["commit", true],
    ["get", true],
  ])
  expect(answers[3]!.data).toMatchObject({key: "note", bytes: 5})

  const copy = path.join(Paths.cache, "form.txt")
  fs.writeFileSync(copy, "picked")
  choose({canceled: false, assets: [{uri: `file://${copy}`, name: "form.txt", mimeType: "text/plain", size: 6}]})
  await settle()
  expect(answers[4]).toMatchObject({id: "import", ok: true, data: {key: "picked", name: "form.txt", bytes: 6}})
})
