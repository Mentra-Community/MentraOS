/**
 * How a Bun-built single-page site lays out its build for Cloudflare Pages: the account and admin sites here, and
 * Mentra Portal and the Developer Console, which import this file.
 *
 * Bun builds into `<dist>/assets` with `publicPath: ASSETS_PUBLIC_PATH`, so every script, stylesheet and picture, and
 * every import between them, is under `/assets/`. `placeSitePage` then moves the page up to `<dist>/index.html`, and
 * `finishSiteBuild` writes `assets/404.html`, checks every reference and that the build has no source maps.
 *
 * Pages answers an unknown address with `index.html` (the app routes in the browser), except under a folder with its
 * own `404.html`. So a script from an earlier or later deploy is a 404, never the app's page as a 200, which a browser
 * keeps (Cloudflare gives a `.js` four hours) and runs as the script, leaving the app blank until it expires.
 */
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const ASSETS_DIR = "assets";
export const ASSETS_PUBLIC_PATH = `/${ASSETS_DIR}/`;

/** Moves the page Bun wrote under `<dist>/assets` to `<dist>/index.html`. */
export async function placeSitePage(dist: string): Promise<void> {
  await rename(path.join(dist, ASSETS_DIR, "index.html"), path.join(dist, "index.html"));
}

/**
 * Writes `assets/404.html`, then throws when the page, a script or a stylesheet names a file the build doesn't have, or
 * when the build has a source map.
 */
export async function finishSiteBuild(dist: string): Promise<void> {
  await writeFile(path.join(dist, ASSETS_DIR, "404.html"), "Not found\n");
  const missing = await missingReferences(dist);
  if (missing.length > 0) {
    throw new Error(`The build names files it doesn't have:\n${missing.map(m => `  ${m.from}: ${m.to}`).join("\n")}`);
  }
  const maps = await sourceMaps(dist);
  if (maps.length > 0) throw new Error(`A site is published without source maps, but the build has:\n  ${maps.join("\n  ")}`);
}

// The comment a bundler ends a script or a stylesheet with to name its map, or to carry it as a data: URL.
const SOURCE_MAP_COMMENT = /(?:\/\/|\/\*)[#@]\s*sourceMappingURL=[^\s*"'`]+\s*(?:\*\/)?\s*$/;

/** The build's source maps, and its scripts and stylesheets that name or carry one. */
export async function sourceMaps(dist: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await readdir(dist, { recursive: true })) {
    const file = `/${name.split(path.sep).join("/")}`;
    if (file.endsWith(".map")) found.push(file);
    else if (/\.(?:js|mjs|css)$/.test(file) && SOURCE_MAP_COMMENT.test(await readFile(path.join(dist, name), "utf8"))) found.push(file);
  }
  return found.sort();
}

// The page's own scripts, stylesheets, preloads and icon.
const PAGE_REFERENCE = /<(?:script|link)\b[^>]*?\b(?:src|href)="(\/[^"?#]*)"/g;
// Static and dynamic imports between scripts: `from"/assets/x.js"`, `import"/assets/x.js"`, `import("/assets/x.js")`.
const SCRIPT_REFERENCE = /\b(?:from|import)\s*\(?\s*["'`](\/[^"'`?#]+)["'`]/g;
const STYLE_REFERENCE = /url\(\s*["']?(\/[^)"'?#]+)/g;

/** Every absolute same-site reference in the build's page, scripts and stylesheets that isn't a file of the build. */
export async function missingReferences(dist: string): Promise<Array<{ from: string; to: string }>> {
  const files = new Set((await readdir(dist, { recursive: true })).map(file => `/${file.split(path.sep).join("/")}`));
  const missing: Array<{ from: string; to: string }> = [];
  for (const file of files) {
    const pattern = file.endsWith(".html")
      ? PAGE_REFERENCE
      : file.endsWith(".js")
        ? SCRIPT_REFERENCE
        : file.endsWith(".css")
          ? STYLE_REFERENCE
          : null;
    if (!pattern) continue;
    const text = await readFile(path.join(dist, file), "utf8");
    for (const [, to] of text.matchAll(pattern)) {
      // `//host/…` is another site; `/api/*` is the backend's, reached at run time.
      if (to!.startsWith("//") || to!.startsWith("/api/")) continue;
      if (!files.has(to!)) missing.push({ from: file, to: to! });
    }
  }
  return missing;
}
