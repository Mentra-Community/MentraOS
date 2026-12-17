/**
 * The OTA index a CI build of QC is pinned to: CI packages it in app.config's `mentraBuild` after the compile
 * (.github/scripts/pr_mobile_config.py), as it does the Mentra App's. Undefined for a local build, which has no
 * `mentraBuild`: Engine then takes `EXPO_PUBLIC_ASG_OTA_VERSION_URL`. Null for a build packaged with none.
 */
export function packagedOtaPin(extra: Record<string, unknown> | undefined): string | null | undefined {
  const build = extra?.mentraBuild;
  if (build === undefined) return undefined;
  if (!build || typeof build !== 'object' || (build as {schemaVersion?: unknown}).schemaVersion !== 2) {
    throw new Error('Unsupported packaged build configuration');
  }
  const url = (build as {otaManifestUrl?: unknown}).otaManifestUrl;
  if (url === null || url === '' || url === undefined) return null;
  if (typeof url !== 'string' || !/^https?:\/\/[^\s#]+$/.test(url)) throw new Error('Invalid packaged OTA manifest URL');
  return url;
}
