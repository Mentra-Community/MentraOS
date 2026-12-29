import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { finishSiteBuild, missingReferences, sourceMaps } from "./site-assets";

let dist = "";

async function site(files: Record<string, string>): Promise<string> {
  dist = await mkdtemp(path.join(tmpdir(), "site-"));
  await mkdir(path.join(dist, "assets"));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dist, name), text);
  return dist;
}

afterEach(async () => {
  await rm(dist, { recursive: true, force: true });
});

describe("a site's build", () => {
  test("names only files it has", async () => {
    await site({
      "index.html": '<script type="module" src="/assets/index-a.js"></script><link rel="stylesheet" href="/assets/index-c.css">',
      "assets/index-a.js": 'import{x}from"/assets/index-b.js";import("/api/admin/fleet/ui/entry.js");',
      "assets/index-b.js": "export const x=1",
      "assets/index-c.css": "body{background:url(/assets/logo-d.svg)}",
      "assets/logo-d.svg": "<svg/>",
    });
    await finishSiteBuild(dist);
    expect(await readFile(path.join(dist, "assets", "404.html"), "utf8")).toBe("Not found\n");
  });

  test("fails on an import that lost its folder, as Bun 1.3.14 wrote with `naming` (#2142)", async () => {
    await site({
      "index.html": '<script type="module" src="/assets/index-a.js"></script>',
      "assets/index-a.js": 'import{x}from"/index-b.js";const f=()=>import("/entry-e.js");',
      "assets/index-b.js": "export const x=1",
    });
    expect(await missingReferences(dist)).toEqual([
      { from: "/assets/index-a.js", to: "/index-b.js" },
      { from: "/assets/index-a.js", to: "/entry-e.js" },
    ]);
    await expect(finishSiteBuild(dist)).rejects.toThrow("/index-b.js");
  });

  test("has no source maps", async () => {
    await site({
      "index.html": '<script type="module" src="/assets/index-a.js"></script>',
      "assets/index-a.js": "export const x=1\n//# sourceMappingURL=index-a.js.map\n",
      "assets/index-a.js.map": "{}",
      "assets/index-b.css": "body{color:red}\n/*# sourceMappingURL=data:application/json;base64,e30= */",
      "assets/index-c.js": 'export const text="//# sourceMappingURL=x.map";',
    });
    expect(await sourceMaps(dist)).toEqual(["/assets/index-a.js", "/assets/index-a.js.map", "/assets/index-b.css"]);
    await expect(finishSiteBuild(dist)).rejects.toThrow("without source maps");
  });
});
