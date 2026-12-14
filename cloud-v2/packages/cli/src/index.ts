#!/usr/bin/env bun

import {
  buildProduction as buildMiniappProduction,
  createAndSavePackageSigningKey,
  dev as devMiniapp,
  exportPackageSigningKey,
  importPackageSigningKey,
  loadPackageSigningKey,
  pack as packMiniapp,
  publisherKeyFingerprint,
} from "@mentra/miniapp-cli";
import { Command, Option } from "commander";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createWorkspace,
  ensureOidcClient,
  listWorkspaces,
  SessionExpiredError,
  type CoreCredentials,
} from "./api";
import { ENV_NAMES, getConfig, type CliConfig, type CoreChoice } from "./config";
import { cliHome, type CliCredentials } from "./credentials";
import { loopbackLogin } from "./loopback-login";
import { openBrowser } from "./open-browser";
import { loadFreshCredentials, renewRefusedLogin, signOut, storeLogin } from "./session";

const program = new Command();
const CLI_VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

program
  .name("mentra")
  .description("Mentra developer CLI")
  .version(CLI_VERSION)
  .addHelpText(
    "after",
    "\nlogin, whoami, workspace, logout and dev name the environment: --env prod (the Mentra App everyone uses),\n" +
      "--env staging or --env dev; or --core-url <url> for a Mentra Private Cloud or a local Core. There is no default.",
  );

/** The Core a command talks to, named on every run: `--env` or `--core-url`. */
function withCore(command: Command): Command {
  return command
    .addOption(
      new Option("--env <env>", "Mentra environment: prod (the Mentra App everyone uses), staging or dev").choices(ENV_NAMES),
    )
    .option("--core-url <url>", "a Mentra Private Cloud's or a local Core, instead of --env");
}

/** The config of the command running now, so a failure can say how to sign in to its Core. */
let current: CliConfig | undefined;

function configOf(choice: CoreChoice): CliConfig {
  current = getConfig(choice);
  return current;
}

/** `mentra login` with this command's Core. */
const loginCommand = (config: CliConfig) => `mentra login ${config.coreArgs}`;

/** Sign in to `config`'s Core in the browser and store the login. */
async function signIn(config: CliConfig, options: { browser: boolean; anotherAccount: boolean }): Promise<void> {
  const oidc = await ensureOidcClient(config);
  const result = await loopbackLogin(oidc, {
    openBrowser: options.browser ? openBrowser : async () => false,
    print: (line) => console.log(line),
    anotherAccount: options.anotherAccount,
  });
  const credentials: CliCredentials = {
    token: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: new Date(result.expiresAt).toISOString(),
    mentraUserId: result.subject,
    email: result.email,
    issuer: oidc.serverMetadata().issuer,
    clientId: oidc.clientMetadata().client_id,
    coreUrl: config.coreUrl,
    storedAt: new Date().toISOString(),
  };
  const storage = await storeLogin(credentials);
  console.log(`Signed in as ${result.email ?? result.subject}`);
  console.log(`Core: ${config.coreUrl}`);
  console.log(`Credentials stored in ${storage === "keychain" ? "the OS keychain" : cliHome()}`);
}

withCore(program.command("login"))
  .description("Sign in to Mentra in your browser (`mentra dev` also signs in when it needs to)")
  .option("--no-browser", "print the sign-in URL instead of opening a browser (for SSH, forward the port it names)")
  .addOption(new Option("--no-open", "same as --no-browser").hideHelp())
  .option("--another-account", "sign in as someone else than the account your browser is signed in with")
  .action(async (options: CoreChoice & { browser: boolean; open: boolean; anotherAccount?: boolean }) => {
    try {
      await signIn(configOf(options), {
        browser: options.browser && options.open,
        anotherAccount: options.anotherAccount === true,
      });
    } catch (error) {
      fail(error);
    }
  });

withCore(program.command("whoami"))
  .description("Show the current sign-in")
  .action(async (options: CoreChoice) => {
    try {
      const config = configOf(options);
      const creds = await loadSession(config);
      if (!creds) return;
      console.log(`Email: ${creds.email ?? "unknown"}`);
      console.log(`Core user: ${creds.mentraUserId}`);
      console.log(`Issuer: ${creds.issuer}`);
      console.log(`Core: ${config.coreUrl}`);
      console.log(`Expires: ${new Date(creds.expiresAt).toLocaleString()}`);
    } catch (error) {
      fail(error);
    }
  });

const workspace = program.command("workspace").description("Show or create your workspaces (an account may belong to several)");

withCore(workspace.command("show"))
  .description("Show your workspaces and your role in each")
  .action(async (options: CoreChoice) => {
    const creds = await requireCoreCredentials(options);
    if (!creds) return;

    try {
      const workspaces = await listWorkspaces(creds);
      if (workspaces.length === 0) {
        console.log("This account has no workspace. Create one with `mentra workspace create <name>`.");
        return;
      }
      if (workspaces.length === 1) {
        const [only] = workspaces;
        console.log(`Workspace: ${only!.name} (${only!.workspaceId})`);
        console.log(`Role: ${only!.membership.role}`);
        return;
      }
      console.log("Workspaces:");
      for (const each of workspaces) console.log(`  ${each.workspaceId}\t${each.name}\t${each.membership.role}`);
    } catch (error) {
      fail(error);
    }
  });

withCore(workspace.command("create"))
  .argument("<name>", "workspace name")
  .description("Create a workspace, with you as its Owner")
  .action(async (name: string, options: CoreChoice) => {
    const creds = await requireCoreCredentials(options);
    if (!creds) return;

    try {
      const created = await createWorkspace(creds, name);
      console.log(`Workspace created: ${created.name} (${created.workspaceId})`);
    } catch (error) {
      fail(error);
    }
  });

const miniapps = program.command("miniapps").description("Miniapp tools");

const miniappKeys = miniapps.command("keys").description("Manage durable publisher signing keys (for `mentra pack --sign`)");

miniappKeys
  .command("create")
  .requiredOption("--package <packageName>", "package name")
  .description("Create a package-scoped publisher signing key")
  .action(async (options: { package: string }) => {
    try {
      const { key, storage } = await createAndSavePackageSigningKey(options.package);
      console.log(`Publisher key: ${publisherKeyFingerprint(key.publicKeyJwk)}`);
      console.log(`Stored in: ${storage === "keychain" ? "OS keychain" : "~/.mentra/cli-v2"}`);
      console.log("Back this key up before publishing. Losing it prevents future updates.");
    } catch (error) {
      fail(error);
    }
  });

miniappKeys
  .command("show")
  .requiredOption("--package <packageName>", "package name")
  .description("Show the package publisher key fingerprint")
  .action(async (options: { package: string }) => {
    try {
      const key = await loadPackageSigningKey(options.package);
      if (!key) throw new Error(`No publisher signing key exists for ${options.package}`);
      console.log(publisherKeyFingerprint(key.publicKeyJwk));
    } catch (error) {
      fail(error);
    }
  });

miniappKeys
  .command("import")
  .argument("<path>", "publisher key backup")
  .requiredOption("--package <packageName>", "package name")
  .option("--replace", "replace a different locally stored key")
  .description("Import a package publisher signing key")
  .action(async (path: string, options: { package: string; replace?: boolean }) => {
    try {
      const { key, storage } = await importPackageSigningKey(options.package, path, { overwrite: options.replace });
      console.log(`Imported ${publisherKeyFingerprint(key.publicKeyJwk)} into ${storage}`);
    } catch (error) {
      fail(error);
    }
  });

miniappKeys
  .command("export")
  .argument("<path>", "new backup file path")
  .requiredOption("--package <packageName>", "package name")
  .description("Export a package publisher signing key backup")
  .action(async (path: string, options: { package: string }) => {
    try {
      console.log(`Exported private publisher key to ${await exportPackageSigningKey(options.package, path)}`);
      console.log("Keep this file secret and store it in your organization's secure backup system.");
    } catch (error) {
      fail(error);
    }
  });

withCore(program.command("dev"))
  .description(
    "Start the local miniapp dev server, signing in first when needed; the phone runs it under the manifest package name",
  )
  .option("--cwd <path>", "miniapp project directory", process.cwd())
  .option("--usb", "reach the phone over USB via adb reverse instead of the LAN (Android only)")
  .option("--device <serial>", "target a specific adb device serial (use with --usb)")
  .option("--production", "serve the production build, the one `mentra pack` builds; nothing is watched")
  .option("--sign", "with --production: sign with the stored publisher key (unsigned by default)")
  .option("--signing-key <path>", "with --production: publisher signing key file")
  .option("--backend-port <port>", "your miniapp's backend on this computer, reached through the relay at <address>__backend/")
  .option("--share", "let anyone with the relay link and a Mentra App, signed in to any account, open this dev build and reach its backend")
  .action(
    async (options: CoreChoice & {
      cwd: string;
      usb?: boolean;
      device?: string;
      production?: boolean;
      sign?: boolean;
      signingKey?: string;
      backendPort?: string;
      share?: boolean;
    }) => {
      try {
        const backendPort = options.backendPort === undefined ? undefined : Number(options.backendPort);
        if (backendPort !== undefined && !(Number.isInteger(backendPort) && backendPort > 0 && backendPort < 65536)) {
          throw new Error("--backend-port must be a port number");
        }
        // The phone treats the build as its package, refuses it over an install signed by a publisher, and requests
        // miniapp tokens itself. Signed in, the developer's own phone, or with --share anyone's, also reaches it
        // through Mentra's dev relay.
        const relay = await devRelay(configOf(options), backendPort, options.share === true);
        await devMiniapp({
          cwd: resolve(options.cwd),
          usb: options.usb,
          device: options.device,
          production: options.production,
          sign: options.sign,
          signingKeyPath: options.signingKey,
          ...(relay ? { relay } : {}),
        });
      } catch (error) {
        fail(error);
      }
    },
  );

/**
 * The dev relay `mentra dev` opens for a Core that has one (Mentra's own), signed in to it: with no login, it signs in
 * first in a terminal and fails elsewhere (agents, CI), saying how. Null for a Core without a relay.
 */
async function devRelay(config: CliConfig, backendPort: number | undefined, share: boolean) {
  const url = config.devRelay;
  if (!url) {
    if (share) throw new Error(`--share needs Mentra's dev relay, and ${config.coreUrl} has none`);
    return null;
  }
  if (!(await signedIn(config))) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      throw new Error(`Not signed in to ${config.name}: run \`${loginCommand(config)}\``);
    }
    console.log(`Not signed in to ${config.name}: signing in first.\n`);
    await signIn(config, { browser: true, anotherAccount: false });
    console.log("");
  }
  return {
    url,
    backendPort,
    share,
    // Each connection asks again, so a long session keeps a fresh token.
    token: async () => {
      const credentials = await loadFreshCredentials(config.coreUrl);
      if (!credentials) throw new Error(`Signed out: run \`${loginCommand(config)}\` again`);
      return credentials.token;
    },
  };
}

/** Whether a login to `config`'s Core is stored and still accepted; one the sign-in server refused is gone. */
async function signedIn(config: CliConfig): Promise<boolean> {
  try {
    return (await loadFreshCredentials(config.coreUrl)) !== null;
  } catch (error) {
    if (error instanceof SessionExpiredError) return false;
    throw error;
  }
}

program
  .command("build")
  .description("Build the current miniapp")
  .option("--cwd <path>", "miniapp project directory", process.cwd())
  .action(async (options: { cwd: string }) => {
    try {
      await buildMiniappProduction(resolve(options.cwd));
    } catch (error) {
      fail(error);
    }
  });

program
  .command("pack")
  .description("Pack the current miniapp into build/, ready to upload to its URL")
  .option("--cwd <path>", "miniapp project directory", process.cwd())
  .option("--no-build", "skip production build before packing")
  .option("--sign", "sign with the stored publisher key (unsigned by default)")
  .option("--signing-key <path>", "publisher signing key file (CI/non-persistent use)")
  .option("--url <miniapp URL>", "the miniapp's URL: keep the versions published there (CI and clean checkouts)")
  .action(async (options: { cwd: string; build: boolean; sign?: boolean; signingKey?: string; url?: string }) => {
    try {
      await packMiniapp({
        cwd: resolve(options.cwd),
        build: options.build,
        sign: options.sign,
        signingKeyPath: options.signingKey,
        url: options.url,
      });
    } catch (error) {
      fail(error);
    }
  });

withCore(program.command("logout"))
  .description("Sign out: revoke this login at the sign-in server and delete it from this computer")
  .action(async (options: CoreChoice) => {
    try {
      // After any refresh another command is running; deleted even when the sign-in server cannot be reached.
      const { signedIn, confirmed } = await signOut(configOf(options).coreUrl);
      if (!signedIn) console.log("Not signed in");
      else console.log(confirmed ? "Signed out" : "Signed out locally; server sign-out not confirmed");
    } catch (error) {
      fail(error);
    }
  });

await program.parseAsync();

/**
 * The login for `config`'s Core, refreshed when needed. Prints why and sets a
 * failing exit code when there is none.
 */
async function loadSession(config: CliConfig): Promise<CliCredentials | null> {
  try {
    const creds = await loadFreshCredentials(config.coreUrl);
    if (creds) return creds;
    console.error(`Not signed in to ${config.name}. Run \`${loginCommand(config)}\`.`);
  } catch (error) {
    console.error(message(error));
  }
  process.exitCode = 1;
  return null;
}

/** Credentials for a command that asks Core, renewed once when Core refuses the access token. */
async function requireCoreCredentials(choice: CoreChoice): Promise<CoreCredentials | null> {
  let config: CliConfig;
  try {
    config = configOf(choice);
  } catch (error) {
    fail(error);
    return null;
  }
  const creds = await loadSession(config);
  if (!creds) return null;
  return {
    token: creds.token,
    coreUrl: config.coreUrl,
    renewToken: async (refused) => (await renewRefusedLogin(config.coreUrl, creds.mentraUserId, refused))?.token ?? null,
  };
}

function message(error: unknown): string {
  // A refused login says how to sign in again to the Core this command named.
  if (error instanceof SessionExpiredError && current) return `Session expired. Run \`${loginCommand(current)}\`.`;
  return error instanceof Error ? error.message : String(error);
}

function fail(error: unknown): void {
  console.error(message(error));
  process.exitCode = 1;
}
