import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "mentra-cli-regression-"));
  dirs.push(cwd);
  mkdirSync(join(cwd, "dist"));
  writeFileSync(
    join(cwd, "miniapp.json"),
    JSON.stringify({
      packageName: "com.example.fixture",
      version: "1.0.0",
      name: "Fixture",
      permissions: [],
      hardwareRequirements: [],
      entry: { background: "background.js" },
    }),
  );
  writeFileSync(join(cwd, "dist/background.js"), "console.log('fixture')");
  const preload = join(cwd, "preload.ts");
  // No real network or keychain accesses are permitted in this child process.
  writeFileSync(
    preload,
    `
    import {appendFileSync, writeFileSync} from "node:fs";
    Object.defineProperty(Bun, "secrets", {value: {get: async ({service}) => { if (service === "mentra-miniapp-publisher-signing") { writeFileSync(${JSON.stringify(join(cwd, "publisher-key-access.txt"))}, "unexpected"); throw new Error("Publisher key must not be accessed"); } return null; },
    set: async () => { throw new Error("Unexpected credential write"); }}});
    globalThis.fetch = async (input) => {
      const url = String(input);
      appendFileSync(${JSON.stringify(join(cwd, "requests.txt"))}, url + "\\n");
      throw new Error("Unexpected network request: " + url);
    };
  `,
  );
  return { cwd, preload };
}

async function cli(f: ReturnType<typeof fixture>, args: string[], env: Record<string, string> = {}, { mayFail = false } = {}) {
  const child = spawnSync(process.execPath, ["--preload", f.preload, new URL("./index.ts", import.meta.url).pathname, ...args], {
    cwd: f.cwd,
    env: {
      ...process.env,
      MENTRA_CLI_HOME: join(f.cwd, "keys"),
      MENTRA_CLI_OIDC_ISSUER: "",
      MENTRA_CLI_CLIENT_ID: "",
      MENTRA_MINIAPP_SIGNING_KEY_FILE: "",
      MENTRA_MINIAPP_SIGNING_KEY_JSON: "",
      ...env,
    },
    encoding: "utf8",
  });
  const { status: code, stdout, stderr } = child;
  if (mayFail) return `${stdout}${stderr}`;
  if (code !== 0) throw new Error(`CLI exited ${code}: ${stdout} ${stderr}`);
  expect(code).toBe(0);
  return stdout;
}

const requests = (f: ReturnType<typeof fixture>) =>
  existsSync(join(f.cwd, "requests.txt")) ? readFileSync(join(f.cwd, "requests.txt"), "utf8") : "";

describe("CLI targets and packing", () => {
  test.each([
    ["prod", "https://core.mentraglass.com"],
    ["staging", "https://core.staging.us-west-2.mentraglass.com"],
    ["dev", "https://core.dev.us-west-2.mentraglass.com"],
  ])("login --env %s signs in at %s", async (env, core) => {
    const f = fixture();
    // The fixture refuses every request, so sign-in stops at its first one: asking that Core for its sign-in server.
    const output = await cli(f, ["login", "--env", env, "--no-browser"], {}, { mayFail: true });
    expect(output).toContain(`Could not reach ${core}`);
    expect(requests(f)).toBe(`${core}/api/cli/config\n`);
  });

  test("--core-url names any other Core, such as a local one", async () => {
    const f = fixture();
    const output = await cli(f, ["login", "--core-url", "http://localhost:3000/", "--no-browser"], {}, { mayFail: true });
    expect(output).toContain("Could not reach http://localhost:3000");
    expect(requests(f)).toBe("http://localhost:3000/api/cli/config\n");
  });

  test.each(["login", "whoami", "logout", "workspace show", "dev"])(
    "%s has no default environment: without --env it says how to choose, and asks nothing",
    async (command) => {
      const f = fixture();
      const output = await cli(f, command.split(" "), {}, { mayFail: true });
      expect(output).toContain("Choose the environment: --env prod (the Mentra App everyone uses), --env staging or --env dev.");
      expect(requests(f)).toBe("");
    },
  );

  test("--env and --core-url together, or an unknown --env, are refused", async () => {
    const f = fixture();
    const both = await cli(f, ["whoami", "--env", "prod", "--core-url", "https://core.example.test"], {}, { mayFail: true });
    expect(both).toContain("Give --env or --core-url, not both.");
    const unknown = await cli(f, ["whoami", "--env", "production"], {}, { mayFail: true });
    expect(unknown).toContain("Allowed choices are prod, staging, dev.");
    expect(requests(f)).toBe("");
  });

  test("dev signed out without a terminal says how to sign in to its environment, and serves nothing", async () => {
    const f = fixture();
    const output = await cli(f, ["dev", "--env", "staging"], {}, { mayFail: true });
    expect(output).toContain("Not signed in to staging: run `mentra login --env staging`");
    expect(output).not.toContain("Miniapp URL");
    expect(requests(f)).toBe("");
  });

  test("pack leaves the bundle unsigned and never reads the configured signing keys without --sign", async () => {
    const f = fixture();
    await cli(f, ["pack", "--no-build"], {
      MENTRA_MINIAPP_SIGNING_KEY_JSON: "must-not-be-read",
      MENTRA_MINIAPP_SIGNING_KEY_FILE: join(f.cwd, "must-not-be-read.json"),
    });
    // The ZIP's name carries its hash; the served miniapp.json names it.
    const served = JSON.parse(readFileSync(join(f.cwd, "build/miniapp.json"), "utf8")) as { bundle: { url: string } };
    expect(served.bundle.url).toMatch(/^com\.example\.fixture-1\.0\.0-[0-9a-f]{8}\.zip$/);
    const bundle = readFileSync(join(f.cwd, "build", served.bundle.url));
    expect((await JSZip.loadAsync(bundle)).file("META-INF/MENTRA.SIG")).toBeNull();
    expect(existsSync(join(f.cwd, "publisher-key-access.txt"))).toBe(false);
    expect(existsSync(join(f.cwd, "requests.txt"))).toBe(false);
  });
});
