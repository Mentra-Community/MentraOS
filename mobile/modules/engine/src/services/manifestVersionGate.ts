import semver from "semver"

/**
 * The oldest Mentra App release whose miniapps this app still runs (sdk/README.md, "Compatibility"). Raise it only in
 * a release that removes or renames a request miniapps built for an older release call: a miniapp whose
 * `minHostVersion` is below it needs rebuilding. No release has removed one yet.
 */
export const OLDEST_MINIAPP_RELEASE = "0.0.0"

/**
 * Pure helper extracted from `AppRegistry.checkManifestVersions` so it
 * can be unit-tested without dragging in the `expo-file-system`
 * transitively-React-Native dependency tree.
 *
 * Returns `{ok: true}` when the manifest is compatible with the host, or
 * `{ok: false, blocker, reason}` with a log string.
 *
 * `minHostVersion` is the Mentra App release the miniapp was built for: `pack` writes the release line of its
 * `@mentra/miniapp` (3.5.0 for SDK 3.5.x). A host older than that release needs updating (blocker `host`); a release
 * below {@link OLDEST_MINIAPP_RELEASE} needs the miniapp rebuilt (blocker `sdk`). Within a release line, the SDK
 * checks each request against the ones the host lists. A constraint that does not parse is refused: Store metadata
 * is untrusted, and the extracted ZIP manifest is checked again before activation.
 */
export function checkManifestVersions(
  manifest: {minHostVersion?: string} | null,
  options: {hostVersion?: string; oldestRelease?: string},
): {ok: true} | {ok: false; blocker: "host" | "sdk"; reason: string} {
  if (!manifest?.minHostVersion) return {ok: true}
  const cleanMin = semver.valid(semver.coerce(manifest.minHostVersion) ?? manifest.minHostVersion)
  if (!cleanMin) {
    return {ok: false, blocker: "host", reason: `Invalid minimum Mentra App version: ${manifest.minHostVersion}.`}
  }
  const cleanHost = options.hostVersion ? semver.valid(semver.coerce(options.hostVersion) ?? options.hostVersion) : null
  if (cleanHost && semver.lt(cleanHost, cleanMin)) {
    return {
      ok: false,
      blocker: "host",
      reason: `Requires Mentra App ${manifest.minHostVersion}+; this host is ${options.hostVersion}.`,
    }
  }
  const oldest = options.oldestRelease ?? OLDEST_MINIAPP_RELEASE
  if (semver.lt(cleanMin, oldest)) {
    return {
      ok: false,
      blocker: "sdk",
      reason: `Built for Mentra App ${manifest.minHostVersion}; this host runs miniapps built for ${oldest} and later.`,
    }
  }
  return {ok: true}
}
