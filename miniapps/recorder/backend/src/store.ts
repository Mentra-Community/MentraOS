/**
 * Where the backend keeps recordings: one R2 bucket (S3 API, Bun's own client),
 * or memory in tests. Nothing else holds a recording.
 */

import {S3Client} from "bun"

export interface StoredObject {
  key: string
  etag: string
  size: number
}

export interface ObjectStore {
  /** Every object under `prefix`, every page. */
  list(prefix: string): Promise<StoredObject[]>
  /** The object parsed as JSON, or null when there is none. */
  readJson(key: string): Promise<unknown | null>
  writeJson(key: string, value: unknown): Promise<void>
  /** The object's size, or null when there is none. */
  size(key: string): Promise<number | null>
  /** Deleting an object that isn't there succeeds. */
  delete(key: string): Promise<void>
  /** A URL that uploads the object with one `PUT` of `contentType`, until it expires. */
  presignPut(key: string, contentType: string, expiresInSeconds: number): string
  /** A URL that downloads the object, until it expires. */
  presignGet(key: string, expiresInSeconds: number): string
}

export interface R2Settings {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

/** The deployment's bucket settings, or the names of the settings it lacks. */
export function r2Settings(env: Record<string, string | undefined> = process.env): R2Settings | {missing: string[]} {
  const names = {
    endpoint: "CLOUDFLARE_R2_ENDPOINT",
    bucket: "CLOUDFLARE_R2_BUCKET_NAME",
    accessKeyId: "CLOUDFLARE_R2_ACCESS_KEY_ID",
    secretAccessKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  } as const
  const values = Object.fromEntries(Object.entries(names).map(([field, name]) => [field, env[name]?.trim() ?? ""]))
  const missing = Object.entries(names)
    .filter(([field]) => !values[field])
    .map(([, name]) => name)
  return missing.length ? {missing} : (values as unknown as R2Settings)
}

function isNotFound(error: unknown): boolean {
  const e = error as {code?: string; name?: string; message?: string} | null
  return e?.code === "NoSuchKey" || e?.name === "NoSuchKey" || e?.code === "ERR_S3_FILE_NOT_FOUND" || /not ?found|NoSuchKey/i.test(e?.message ?? "")
}

export function r2Store(settings: R2Settings): ObjectStore {
  const client = new S3Client({
    endpoint: settings.endpoint,
    bucket: settings.bucket,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    region: "auto",
  })
  return {
    async list(prefix) {
      const objects: StoredObject[] = []
      let continuationToken: string | undefined
      do {
        const page = await client.list({prefix, maxKeys: 1000, ...(continuationToken ? {continuationToken} : {})})
        for (const item of page.contents ?? []) objects.push({key: item.key, etag: item.eTag ?? "", size: item.size ?? 0})
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined
      } while (continuationToken)
      return objects
    },
    async readJson(key) {
      try {
        return await client.file(key).json()
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
    },
    async writeJson(key, value) {
      await client.write(key, JSON.stringify(value), {type: "application/json"})
    },
    async size(key) {
      try {
        return (await client.file(key).stat()).size
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
    },
    async delete(key) {
      try {
        await client.delete(key)
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    },
    presignPut(key, contentType, expiresIn) {
      return client.presign(key, {method: "PUT", expiresIn, type: contentType})
    },
    presignGet(key, expiresIn) {
      return client.presign(key, {method: "GET", expiresIn})
    },
  }
}

/** A store in memory, for tests: presigned URLs are `memory://<method>/<key>`, and `put` stands in for the upload. */
export function memoryStore(): ObjectStore & {put(key: string, bytes: number): void; keys(): string[]} {
  const objects = new Map<string, {body: string | null; size: number; etag: string}>()
  let version = 0
  return {
    async list(prefix) {
      return [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, o]) => ({key, etag: o.etag, size: o.size}))
    },
    async readJson(key) {
      const o = objects.get(key)
      return o?.body == null ? null : JSON.parse(o.body)
    },
    async writeJson(key, value) {
      const body = JSON.stringify(value)
      objects.set(key, {body, size: body.length, etag: `e${++version}`})
    },
    async size(key) {
      return objects.get(key)?.size ?? null
    },
    async delete(key) {
      objects.delete(key)
    },
    presignPut(key) {
      return `memory://PUT/${key}`
    },
    presignGet(key) {
      return `memory://GET/${key}`
    },
    put(key, bytes) {
      objects.set(key, {body: null, size: bytes, etag: `e${++version}`})
    },
    keys() {
      return [...objects.keys()].sort()
    },
  }
}
