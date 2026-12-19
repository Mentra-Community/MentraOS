import semver from "semver"
import {z} from "zod"

const nullableUrl = z.string().url().nullable()
const packageName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/)
const semanticVersion = z.string().refine((value) => semver.valid(value) === value)
const sha256 = z.string().regex(/^[0-9a-f]{64}$/i)
const miniappConfigurationKey = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/)
// Any JSON value but null: a string of at most 2 KiB, or a value of any other type, which the engine checks against
// the miniapp's declaration (managed settings) and leaves out when it doesn't match. A later value type is kept, not
// a reason to refuse the whole manifest.
const miniappConfigurationValue = z.union([
  z.string().refine((value) => new TextEncoder().encode(value).byteLength <= 2_048),
  z.number(),
  z.boolean(),
  z.array(z.unknown()),
  z.record(z.string(), z.unknown()),
])
const miniappConfiguration = z
  .record(miniappConfigurationKey, miniappConfigurationValue)
  .refine((value) => Object.keys(value).length <= 32, "Miniapp configuration may contain at most 32 entries")
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 16 * 1_024,
    "Miniapp configuration may contain at most 16 KiB",
  )

const authSourceSchema = z.discriminatedUnion("mode", [
  z.object({mode: z.literal("mentra-account")}).strict(),
  z
    .object({
      mode: z.literal("microsoft-entra"),
      authorityUrl: z.string().url(),
      clientId: z.string().uuid(),
      sessionScopes: z.array(z.string().min(1)).min(1),
      teamsScopes: z.array(z.string().min(1)),
      directoryScopes: z.array(z.string().min(1)).optional(),
    })
    .strict(),
])

// A list of sign-in sources. Schema v1 manifests give one source as an object, which reads as a list of one, so
// every Private Cloud manifest keeps working unchanged.
const authSchema = z.union([
  authSourceSchema.transform((source) => [source]),
  z
    .array(authSourceSchema)
    .min(1)
    .max(8)
    .refine((sources) => new Set(sources.map((source) => source.mode)).size === sources.length, {
      message: "A deployment lists each sign-in source once",
    }),
])

export const deploymentManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    deploymentId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    displayName: z.string().min(1).max(120),
    branding: z
      .object({logoUrls: z.object({light: z.string().url(), dark: z.string().url()}).strict()})
      .strict()
      .optional(),
    services: z
      .object({
        coreUrl: nullableUrl,
        runtimeUrl: nullableUrl,
      })
      .strict(),
    auth: authSchema,
    artifacts: z
      .object({
        mentraLiveOtaManifestUrl: nullableUrl,
        sttModelBaseUrl: nullableUrl,
        ttsModelBaseUrl: nullableUrl,
        firstPartyMiniappsUrl: nullableUrl.optional(),
        directoryUrl: nullableUrl.optional(),
      })
      .strict(),
    appUpdates: z
      .object({
        mode: z.enum(["store", "managed"]),
        storeUrls: z.object({android: nullableUrl, ios: nullableUrl}).strict(),
        reviewUrls: z.object({android: nullableUrl, ios: nullableUrl}).strict(),
      })
      .strict(),
    content: z.object({wallpaperUrls: z.array(z.string().url()).max(100)}).strict(),
    links: z
      .object({
        privacyPolicyUrl: z.string().url(),
        termsOfServiceUrl: z.string().url(),
        documentationUrl: nullableUrl,
        supportUrl: nullableUrl,
      })
      .strict(),
    systemMiniapps: z.object({approvedPackageNamesOverride: z.array(packageName).max(100).nullable()}).strict(),
    miniapps: z
      .object({
        managed: z
          .array(
            z
              .object({
                packageName,
                version: semanticVersion,
                bundleUrl: z.string().url(),
                sha256,
              })
              .strict(),
          )
          .max(100),
        // Installed from the deployment's miniapp host when missing, then kept up to date from there.
        defaults: z.array(packageName).max(100).default([]),
        configuration: z
          .record(packageName, miniappConfiguration)
          .refine((value) => Object.keys(value).length <= 100)
          .default({}),
      })
      .strict()
      .default({managed: [], defaults: [], configuration: {}}),
    glasses: z.object({allowedModelsOverride: z.array(z.string().min(1).max(120)).max(100).nullable()}).strict(),
    features: z
      .object({
        runtimeRealtimeSession: z.boolean(),
        managedStreams: z.boolean(),
        nativeMeetings: z.boolean(),
        cloudSpeech: z.boolean(),
        onDeviceSpeech: z.boolean(),
        navigation: z.boolean(),
      })
      .strict(),
    telemetry: z.boolean(),
  })
  .strict()

/** `GET <coreUrl>/api/client/deployment`: what Mentra's Core tells its phones about their deployment. */
export const defaultMiniappsResponseSchema = z.object({
  miniapps: z.object({defaults: z.array(packageName).max(100)}),
})
