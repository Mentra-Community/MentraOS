import os from 'os';
import { readFileSync, existsSync, statSync, unlinkSync } from 'fs';
import { join, resolve } from 'path';
import { printQR, writeQRPng } from './qr.js';
import { warnIfPlaceholderIcon } from './icon.js';
import { backendUrlVariable, validateManifest } from './manifest.js';
import {
  buildProjectSnapshot,
  startDevSidecar,
  type ClientWsData,
  type DevSidecar,
  type ProjectSnapshot,
} from './dev-server.js';
import { getLanIp, getMdnsHostname } from './lan.js';
import { adbReverse, closeUsbTunnel, missingReversePorts, openUsbTunnel } from './adb.js';
import { buildProduction } from './build.js';
import { buildBundle, iconFromArchive, packedZipName, type PackedBundle } from './pack.js';
import { missingSigningKeyError, resolvePackageSigningKey } from './package-signing-key.js';
import { miniappOpenLink, openRelayTunnel, type RelayOptions, type RelayTunnel } from './relay.js';
import { DEFAULT_DEVTOOLS_PORT, startDevtoolsHub, type DevtoolsHub } from './devtools.js';

const DEFAULT_DEV_PORT = 3000;
const DEV_PORT_SCAN_LIMIT = 50;
/** How often to re-check Wi-Fi / LAN IP while `mentra-miniapp dev` is running. */
const LAN_IP_POLL_MS = 2_000;
/**
 * How often to confirm the `adb reverse` mappings are still live. Slower than
 * the LAN poll because each check spawns an adb subprocess, and a dropped
 * tunnel only matters on the phone's next fetch.
 */
const USB_TUNNEL_POLL_MS = 5_000;
/** Where `adb reverse` publishes the laptop from the phone's point of view. */
const USB_LOOPBACK_HOST = '127.0.0.1';

export interface DevOptions {
  cwd?: string;
  qrOutput?: string;
  /**
   * Reach the phone over USB via `adb reverse` instead of the LAN. The QR
   * advertises loopback, so the phone does not need to share this computer's
   * Wi-Fi. Android only.
   */
  usb?: boolean;
  /** Target a specific `adb` device serial. Only meaningful with `usb`. */
  device?: string;
  /**
   * Watch source files and remount the phone WebView / respawn the
   * background JSContext on save. Default true. `--no-hot-reload` sets
   * this to false; the sidecar still forwards console logs.
   */
  hotReload?: boolean;
  /**
   * Serve the production bundle, the one `pack` builds, in place of the
   * working copy: what users will get, before it is uploaded. It is built
   * once; nothing is watched and nothing reloads.
   */
  production?: boolean;
  /** With `production`: sign the bundle, as `pack` does. Off by default; see pack()'s `sign` for why. */
  sign?: boolean;
  /** With `production`: sign with this key file. Implies `sign`. */
  signingKeyPath?: string;
  /**
   * Also reach the developer's own phone, or with `share` anyone's, through
   * Mentra's dev relay, from any network: `mentra dev` passes this when signed
   * in (`mentra login`).
   */
  relay?: RelayOptions;
}

/**
 * Where the dev server also serves its latest ZIP, whatever its name: the path
 * released Mentra Apps ask for. The served miniapp.json names the ZIP by a name
 * that carries its hash ({@link servedZipName}).
 */
export const DEV_BUNDLE_PATH = 'bundle.zip';

/**
 * The miniapp URL the QR encodes and `dev` prints: the dev server's root,
 * which serves miniapp.json like any miniapp URL. A LAN address, or loopback
 * over USB, so the Mentra App installs it as a local-network miniapp.
 */
export function buildDevUrl(host: string, port: number): string {
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${urlHost}:${port}/`;
}

/**
 * The live-reload socket to name to the phone that sent `req`. Through Mentra's
 * dev relay (`X-Forwarded-Proto: https`, with the tunnel's host and path in
 * `X-Forwarded-Host` and `X-Forwarded-Prefix`), which carries only this
 * server's port: this server's own `/__mentra_dev` at the tunnel's address,
 * over WSS, which the static server hands to the sidecar. Otherwise the
 * sidecar, at the host the phone reached this server by: the LAN address,
 * loopback over USB, or the mDNS name.
 */
export function developmentReload(req: Request, sidecarPort: number): string {
  const url = new URL(req.url);
  if (req.headers.get('x-forwarded-proto') === 'https') {
    const host = req.headers.get('x-forwarded-host') ?? url.host;
    const prefix = (req.headers.get('x-forwarded-prefix') ?? '/').replace(/\/?$/, '/');
    return `wss://${host}${prefix}__mentra_dev`;
  }
  return `ws://${url.hostname}:${sidecarPort}/__mentra_dev`;
}

/** What the served miniapp.json's `development` field tells the phone about the dev server. */
export interface DevelopmentInfo {
  /** The sidecar's live-reload socket. Absent while the sidecar isn't running. */
  reload?: string;
  /** This computer's mDNS name, to reach it by when its LAN address changes. */
  mdns?: string;
}

/**
 * The name the dev server serves a build's ZIP under, relative to the miniapp
 * URL: the one `pack` gives it, `<packageName>-<version>-<first 8 hex of its
 * SHA-256>.zip`. Every build has its own name, so a phone or a proxy never
 * takes an earlier build's download for this one.
 */
export function servedZipName(manifest: Record<string, unknown>, sha256: string): string {
  const { packageName, version } = manifest;
  const name =
    typeof packageName === 'string' && typeof version === 'string' ? packedZipName(packageName, version, sha256) : '';
  // Without a package name and version that can be in a URL, the hash alone.
  return /^[A-Za-z0-9._+-]+$/.test(name) ? name : `bundle-${sha256.slice(0, 8)}.zip`;
}

/**
 * The miniapp.json the dev server serves: the ZIP's own, plus `bundle` naming
 * the ZIP and its SHA-256, as any miniapp URL serves, and `development`, which
 * the Mentra App reads from a development build's URL. It has no `versions`:
 * only `pack` writes that list.
 */
export function servedDevManifest(
  manifest: Record<string, unknown>,
  sha256: string,
  development: DevelopmentInfo,
): Record<string, unknown> {
  return { ...manifest, bundle: { url: servedZipName(manifest, sha256), sha256 }, development };
}

export interface DevRequestHandlerOptions {
  /** The project root the server serves. */
  cwd: string;
  /** The sidecar's port, read on each request: null while it isn't running. */
  sidecarPort: () => number | null;
  /** This computer's mDNS name, if it has one. */
  mdnsHost: string | null;
  /**
   * Settles once no build is writing dist/, so a request never reads half a
   * build, and miniapp.json and the ZIP it names come from the same one.
   */
  idle?: () => Promise<void>;
  /**
   * `dev --production`: the bundle to serve in place of the working copy, and
   * the icon `pack` would write beside it. The server then serves what a host
   * holding `pack`'s folder serves, and no project file.
   */
  production?: { bundle: PackedBundle; icon: { path: string; bytes: Uint8Array } | null };
}

const NO_STORE = 'no-store';

/** How many builds' ZIPs the server keeps, so that a miniapp.json fetched just before a save still finds its ZIP. */
const RECENT_BUILDS = 4;

/**
 * Runs builds one at a time, in the order they were asked for, so two
 * triggers (a save and a LAN address change) never write dist/ at once.
 * `idle` settles once every build asked for so far has finished, failed ones
 * included.
 */
export function createBuildQueue(run: () => Promise<void>): { build: () => Promise<void>; idle: () => Promise<void> } {
  let tail: Promise<void> = Promise.resolve();
  return {
    build() {
      const next = tail.then(run);
      tail = next.catch(() => {});
      return next;
    },
    async idle() {
      let current: Promise<void>;
      do {
        current = tail;
        await current;
      } while (current !== tail);
    },
  };
}

/** The ZIP's own miniapp.json as an object, or null when it isn't one. */
function manifestOf(snapshot: ProjectSnapshot): Record<string, unknown> | null {
  if (snapshot.manifest === null) return null;
  try {
    const manifest: unknown = JSON.parse(snapshot.manifest);
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function zipResponse(zip: Uint8Array): Response {
  const body = zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer;
  return new Response(body, {
    headers: {
      'content-type': 'application/zip',
      'content-length': String(zip.byteLength),
      'cache-control': NO_STORE,
    },
  });
}

/**
 * The static server's requests. `/miniapp.json` (and `/`) is the served
 * manifest. The ZIP it names is served under that name, which carries its
 * hash, and the latest build's also at `/bundle.zip`, where released Mentra
 * Apps ask for it. Any other path is a project file; with `production`, only
 * the bundle's icon.
 */
export function createDevRequestHandler(options: DevRequestHandlerOptions): (req: Request) => Promise<Response> {
  const { production } = options;
  const current = async (): Promise<ProjectSnapshot> =>
    production
      ? {
          zip: production.bundle.archive,
          sha256: production.bundle.sha256,
          manifest: JSON.stringify(production.bundle.manifest),
        }
      : buildProjectSnapshot(options.cwd);
  // The builds a served miniapp.json named, newest last, by their ZIP's name.
  const recent = new Map<string, Uint8Array>();
  const remember = (name: string, zip: Uint8Array): void => {
    recent.delete(name);
    recent.set(name, zip);
    for (const oldest of recent.keys()) {
      if (recent.size <= RECENT_BUILDS) break;
      recent.delete(oldest);
    }
  };

  return async (req) => {
    await options.idle?.();
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/miniapp.json') {
      const snapshot = await current();
      if (snapshot.manifest === null) return new Response('not found', { status: 404 });
      const manifest = manifestOf(snapshot);
      if (!manifest) return new Response('miniapp.json is not a JSON object', { status: 500 });
      const development: DevelopmentInfo = {};
      const sidecarPort = options.sidecarPort();
      if (sidecarPort) development.reload = developmentReload(req, sidecarPort);
      // Lets the phone retry via ComputerName.local when the raw IP goes stale
      // after a Wi-Fi/DHCP change.
      if (options.mdnsHost) development.mdns = options.mdnsHost;
      const served = servedDevManifest(manifest, snapshot.sha256, development);
      remember((served.bundle as { url: string }).url, snapshot.zip);
      return new Response(`${JSON.stringify(served, null, 2)}\n`, {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': NO_STORE },
      });
    }
    if (url.pathname === `/${DEV_BUNDLE_PATH}` || url.pathname === '/__mentra_dev/bundle.zip') {
      return zipResponse((await current()).zip);
    }
    // Strip leading slash and prevent ../ traversal. Path joining
    // against cwd already canonicalises, but we double-check by
    // refusing absolute paths and any segment starting with `..`.
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if (rel.split('/').some((seg) => seg === '..')) {
      return new Response('forbidden', { status: 403 });
    }
    if (rel.endsWith('.zip') && !rel.includes('/')) {
      // A build a served miniapp.json named. After a restart nothing is
      // remembered yet, and unchanged files still make the ZIP of that name.
      let zip = recent.get(rel);
      if (!zip) {
        const snapshot = await current();
        const manifest = manifestOf(snapshot);
        if (manifest && servedZipName(manifest, snapshot.sha256) === rel) zip = snapshot.zip;
      }
      if (zip) return zipResponse(zip);
    }
    if (production) {
      const { icon } = production;
      if (!icon || rel !== icon.path.replace(/^(\.\/)+/, '')) return new Response('not found', { status: 404 });
      return new Response(icon.bytes.slice().buffer, {
        headers: { 'content-type': contentTypeFor(icon.path), 'cache-control': NO_STORE },
      });
    }
    const abs = join(options.cwd, rel);
    try {
      const stat = statSync(abs);
      if (stat.isDirectory()) {
        // Index of a directory isn't useful for the phone — refuse.
        return new Response('not found', { status: 404 });
      }
      const buf = readFileSync(abs);
      return new Response(buf, {
        headers: {
          'content-type': contentTypeFor(abs),
          'cache-control': NO_STORE,
        },
      });
    } catch {
      return new Response('not found', { status: 404 });
    }
  };
}

function contentTypeFor(path: string): string {
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.map')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function canListenOnPort(port: number): boolean {
  try {
    const server = Bun.serve({
      hostname: '0.0.0.0',
      port,
      fetch: () => new Response(),
    });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

function pickDevPort(start: number): number {
  for (let i = 0; i < DEV_PORT_SCAN_LIMIT; i++) {
    const port = start + i;
    if (canListenOnPort(port) && canListenOnPort(port + 1)) {
      return port;
    }
  }

  const end = start + DEV_PORT_SCAN_LIMIT - 1;
  console.error(
    `Error: no free adjacent dev port pair found between base ports ${start} and ${end}. ` +
      '`mentra-miniapp dev` needs one port for static files and the next port for live reload.',
  );
  process.exit(1);
}

/**
 * Run the project's build script. Two-layer projects ship a `build.ts` at
 * the project root that emits `dist/background/index.js` + `dist/ui/*`.
 * The sidecar's `bundle.zip` endpoint reads from disk, so the build must
 * finish before the phone fetches.
 */
export async function runBuild(cwd: string): Promise<void> {
  const buildScript = resolve(cwd, 'build.ts');
  if (!existsSync(buildScript)) {
    throw new Error(
      'build.ts not found at project root. Two-layer miniapps emit ' +
        '`dist/background/index.js` + `dist/ui/index.html` via a build.ts ' +
        'script — see examples/miniapp/build.ts for the canonical shape.',
    );
  }
  const proc = Bun.spawn(['bun', 'run', 'build.ts'], {
    cwd,
    // As it is now: `dev` may have set the backend's relay address (Bun.spawn's default is the environment at start).
    env: process.env,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`build.ts exited with code ${code}`);
  }
}

export async function dev(options: DevOptions = {}): Promise<void> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const production = options.production === true;
  const manifestPath = resolve(cwd, 'miniapp.json');
  if (!existsSync(manifestPath)) {
    console.error('Error: miniapp.json not found in current directory');
    process.exit(1);
  }

  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch {
    console.error('Error: miniapp.json is not valid JSON');
    process.exit(1);
  }

  // Validate the manifest before launching. Dev miniapps are served
  // directly (not packed), so without this check a typo in permissions or
  // hardwareRequirements wouldn't surface until the miniapp tried to
  // subscribe on the phone — and the developer would have no idea why.
  const { valid, errors } = validateManifest(manifest);
  if (!valid) {
    console.error('miniapp.json validation failed:');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  // The production bundle is checked as `pack` checks it, when it is built.
  const entry = manifest.entry as { background?: string; ui?: string } | undefined;
  if (!production && (!entry || typeof entry.background !== 'string')) {
    console.error(
      'Error: miniapp.json is missing `entry.background`. Two-layer miniapps ' +
        'must declare `entry.background` (and optionally `entry.ui`) — see ' +
        'sdk/docs/two-layer.md.',
    );
    process.exit(1);
  }

  warnIfPlaceholderIcon(cwd);

  const name: string = (manifest.name as string) ?? 'unnamed';
  const packageName: string = (manifest.packageName as string) ?? 'unknown';
  const wantsSignature = options.sign === true || Boolean(options.signingKeyPath);
  if (wantsSignature && !production) {
    console.warn('Warning: --sign and --signing-key apply only with --production. The development build is unsigned.');
  }
  // Only look for a key when signing was asked for, and before anything is
  // built or served: a key sitting in the store is not consent to pin this
  // package's publisher.
  const signingKey =
    production && wantsSignature
      ? await resolvePackageSigningKey(packageName, { inputPath: options.signingKeyPath })
      : null;
  if (production && wantsSignature && !signingKey) throw missingSigningKeyError(packageName);

  // MENTRA_MINIAPP_DEV_PORT: the port a runner serving several miniapps assigned
  // (the Mentra App's scripts/dev-miniapps.mjs).
  const requestedPort: number =
    Number(process.env.MENTRA_MINIAPP_DEV_PORT) || ((manifest.port as number) ?? DEFAULT_DEV_PORT);
  const port = pickDevPort(requestedPort);

  console.log(
    `Starting ${production ? 'the production build server' : 'dev server'} for ${name} (${packageName}) on port ${port}...`,
  );
  if (port !== requestedPort) {
    console.log(`Port ${requestedPort} was unavailable; using ${port} instead.`);
  }

  // Signed in: the developer's own phone, or shared anyone's, also reaches it
  // through the relay, from any network.
  let relayAddress: string | null = null;
  let relayShared = false;
  let relayOpened: (address: string) => void = () => {};
  const relayReady = new Promise<string>((resolve) => (relayOpened = resolve));
  const relayTunnel: RelayTunnel | null = options.relay
    ? openRelayTunnel({
        relay: options.relay,
        packageName,
        devPort: port,
        onReady: (address, shared) => {
          relayOpened(address);
          if (address === relayAddress && shared === relayShared) return;
          relayAddress = address;
          relayShared = shared;
          if (shared) {
            console.log(`Anywhere, shared: ${address}`);
            console.log(
              'Anyone with this link and a Mentra App, signed in to any account, reaches this dev server' +
                (options.relay?.backendPort ? ' and your backend' : '') + '.',
            );
            console.log(`Open it on any phone, from any network: ${miniappOpenLink(address)}`);
          } else {
            if (options.relay?.share) console.warn('Relay: this relay does not share tunnels; only your account gets through');
            console.log(`Anywhere (your Mentra account only): ${address}`);
            console.log(`Open it on your phone, from any network: ${miniappOpenLink(address)}`);
          }
          if (options.relay?.backendPort) {
            console.log(`Backend: ${address}__backend/ → http://localhost:${options.relay.backendPort}/`);
          }
          console.log('');
        },
        onError: (message) => console.warn(message),
      })
    : null;
  // With the backend on this computer, the build talks to it through the relay: the manifest's
  // `backendUrl` default names the variable the build reads, and the relay gives its value.
  const backendVariable = options.relay?.backendPort ? backendUrlVariable(manifest) : null;
  if (backendVariable) {
    console.log('Waiting for the relay, which gives the build its backend address...');
    process.env[backendVariable] = `${await relayReady}__backend`;
    console.log(`${backendVariable}=${process.env[backendVariable]}\n`);
  }

  // Every build goes through one queue, so the server can hold requests until
  // no build is writing dist/.
  const { build, idle } = createBuildQueue(() => runBuild(cwd));

  let served: DevRequestHandlerOptions['production'];
  if (production) {
    // Built once, as `pack` builds it. Nothing rebuilds it while this runs.
    await buildProduction(cwd);
    const bundle = await buildBundle({ cwd, silent: true, signingKey: signingKey ?? undefined });
    served = { bundle, icon: await iconFromArchive(bundle.archive, bundle.manifest.icon, false) };
    console.log(
      `✓ Production build of ${packageName}@${bundle.version} (${Math.round(bundle.archive.byteLength / 1024)} KB)`,
    );
    console.log(bundle.publisherFingerprint ? `Publisher key: ${bundle.publisherFingerprint}` : 'Publisher key: unsigned');
    console.log(`SHA-256: ${bundle.sha256}`);
  } else {
    // Initial build before serving — a fresh `bun run dev` should always
    // start from a clean, current `dist/`.
    try {
      await build();
    } catch (err) {
      console.error('Initial build failed:', (err as Error).message);
      process.exit(1);
    }
  }

  const mdnsHost = getMdnsHostname();
  let sidecarPort: number | null = null;

  // Static HTTP server on `port`: the miniapp URL. The phone fetches
  // `miniapp.json`, then the ZIP it names. Range requests aren't supported —
  // files are small and short-lived.
  let sidecar: DevSidecar | null = null;
  const handleRequest = createDevRequestHandler({
    cwd,
    sidecarPort: () => sidecarPort,
    mdnsHost,
    idle: production ? undefined : idle,
    production: served,
  });
  const userServer = Bun.serve<ClientWsData>({
    hostname: '0.0.0.0',
    port,
    // The live-reload socket reached through the relay, which carries only
    // this port (see `developmentReload`), joins the sidecar's.
    fetch(req, server) {
      if (new URL(req.url).pathname !== '/__mentra_dev') return handleRequest(req);
      return sidecar ? sidecar.upgrade(req, server) : new Response('Live reload is off', { status: 503 });
    },
    websocket: {
      open: (ws) => sidecar?.websocket.open?.(ws),
      message: (ws, message) => sidecar?.websocket.message?.(ws, message),
      close: (ws, code, reason) => sidecar?.websocket.close?.(ws, code, reason),
    },
  });

  // In USB mode the QR advertises loopback, so a missing LAN IP is the expected
  // case (laptop off Wi-Fi entirely) rather than a fatal one. It's still kept
  // when present, as the fallback if the ADB tunnel can't be established.
  let lanIp = getLanIp();
  if (!lanIp && !options.usb) {
    console.error('Warning: Could not detect LAN IP address');
    userServer.stop(true);
    process.exit(1);
  }

  // Sidecar on userPort + 1 — hosts the `__mentra_dev` WebSocket the
  // phone uses for live reload + console-log forwarding. The
  // `onBeforeBroadcast` hook rebuilds `dist/` before the phone is
  // notified, so the next ZIP fetch ships current code. A production build
  // is never watched: its sidecar only forwards the console.
  // Failure here is non-fatal; the miniapp still runs without live reload.
  const hotReload = !production && options.hotReload !== false;
  // The development build's page, inspected from this computer (devtools.ts). A production build has no agent.
  let devtools: DevtoolsHub | null = null;
  if (!production) {
    try {
      devtools = startDevtoolsHub({ port: DEFAULT_DEVTOOLS_PORT, title: packageName, log: (line) => console.log(line) });
    } catch (err) {
      console.warn(`Warning: DevTools could not listen (${(err as Error).message}); the page can't be inspected.`);
    }
  }
  try {
    sidecar = startDevSidecar({
      devtools: devtools ?? undefined,
      port: port + 1,
      watchDir: cwd,
      hotReload,
      bundleZip: served ? async () => served.bundle.archive : undefined,
      onBeforeBroadcast: async () => {
        try {
          await build();
        } catch (err) {
          console.error('Rebuild failed:', (err as Error).message);
        }
      },
    });
    sidecarPort = sidecar.port;
    if (!production && options.hotReload === false) {
      console.log('Hot reload off. Restart without --no-hot-reload to remount the miniapp on save.');
    }
  } catch (err) {
    console.warn(
      `Warning: dev sidecar failed to start on port ${port + 1} (${(err as Error).message}). ` +
        `Live reload + console bridge will be disabled.`,
    );
  }

  // USB mode: publish this machine's ports on the phone's loopback so the QR
  // can point at 127.0.0.1. Done after the sidecar starts so we only tunnel a
  // port that something is actually listening on.
  const usbPorts: number[] = options.usb ? (sidecarPort ? [port, sidecarPort] : [port]) : [];
  let usbSerial: string | undefined;
  let usbActive = false;
  if (options.device && !options.usb) {
    console.warn('Warning: --device applies only with --usb. Ignoring it; the QR will use the LAN address.');
  }
  if (options.usb) {
    const tunnel = openUsbTunnel(usbPorts, { device: options.device });
    if (tunnel.ok) {
      usbActive = true;
      usbSerial = tunnel.serial;
      const portList = usbPorts.map((p) => `tcp:${p}`).join(', ');
      console.log(`USB: adb reverse active on ${portList}${usbSerial ? ` (${usbSerial})` : ''}`);
      if (!sidecarPort) {
        console.warn('Warning: dev sidecar is down, so live reload is unavailable over USB too.');
      }
    } else {
      console.error(`Error: --usb could not establish an ADB tunnel.\n  ${tunnel.reason}`);
      if (!lanIp) {
        sidecar?.stop();
        userServer.stop(true);
        process.exit(1);
      }
      console.warn(`Falling back to the LAN address ${lanIp} — the phone must share this computer's Wi-Fi.`);
    }
  }

  const printBanner = (): void => {
    console.log('\n╔══════════════════════════════════════════════════════════════╗');
    if (production) {
      console.log('║  To try your production build on glasses:                    ║');
    } else {
      console.log('║  To test your miniapp on glasses:                            ║');
    }
    console.log('║                                                              ║');
    console.log('║    1. Open the Mentra App on your phone                      ║');
    console.log('║    2. Settings → Miniapp Developer Settings                  ║');
    console.log('║    3. Tap "Scan Miniapp QR Code" and scan the QR below       ║');
    console.log('║                                                              ║');
    if (usbActive) {
      console.log('║  Your phone is reached over USB (adb reverse), not Wi-Fi.    ║');
      console.log('║  Keep the cable plugged in.                                  ║');
    } else {
      console.log('║  Your phone must be on the same Wi-Fi as this computer.      ║');
    }
    console.log('║                                                              ║');
    if (production) {
      console.log('║  This is the build `pack` writes: what users will get.       ║');
      console.log('║  Nothing is watched. After a change, stop this and run it    ║');
      console.log('║  again; scan again only if the address changed.              ║');
      console.log('║                                                              ║');
      console.log('║  While developing, leave out --production:                   ║');
      console.log('║    mentra-miniapp dev                                        ║');
      console.log('║  reloads every saved change on the phone.                    ║');
    } else {
      console.log('║  Scan once. Every saved change rebuilds and reloads on the   ║');
      console.log('║  phone, with no rescan. Keep this process running.           ║');
      console.log('║                                                              ║');
      console.log('║  Each package gets its own dev entry, so several dev         ║');
      console.log('║  miniapps can run side by side. The home screen caches the   ║');
      console.log('║  name and icon; rescan to update them.                       ║');
      console.log('║                                                              ║');
      console.log('║  To try the production build, what users will get:           ║');
      console.log('║    mentra-miniapp dev --production                           ║');
    }
    console.log('╚══════════════════════════════════════════════════════════════╝\n');
  };

  const defaultQrPath = join(os.tmpdir(), `mentra-dev-qr-${packageName}-${port}.png`);
  const qrOutputPath = resolve(options.qrOutput ?? defaultQrPath);
  const cleanupQrOnExit = !options.qrOutput;

  const emitQR = async (url: string): Promise<void> => {
    await printQR(url);
    const wrote = await writeQRPng(url, qrOutputPath);
    console.log(`\nMiniapp URL: ${url}`);
    if (wrote) {
      console.log(`PNG QR: ${qrOutputPath}\n`);
    } else {
      console.log(`PNG QR: (not written — see warning above)\n`);
    }
  };

  printBanner();
  if (mdnsHost) {
    console.log(`mDNS: ${mdnsHost} (phone can keep using this name across Wi-Fi IP changes)\n`);
  }
  // Loopback when the USB tunnel is up, otherwise the LAN IP. `lanIp` is
  // non-null here: the only path that leaves it null exits above unless the
  // tunnel came up. The QR is the plain miniapp URL and carries no credential.
  const devHost = usbActive ? USB_LOOPBACK_HOST : lanIp!;
  await emitQR(buildDevUrl(devHost, port));
  if (devtools) {
    console.log(
      `DevTools: http://127.0.0.1:${devtools.port}/json lists the page once the build is open on the phone.\n`,
    );
  }

  // Confirm the reverse mappings survive. They are dropped on unplug, on
  // `adb kill-server`, and on device reboot, and nothing notifies us — the
  // phone just silently stops reaching the laptop. Log the transitions only,
  // so a long unplug doesn't spam a line every tick.
  let usbTunnelHealthy = true;
  const usbTunnelInterval = usbActive
    ? setInterval(() => {
        const missing = missingReversePorts(usbPorts, { device: usbSerial });
        if (missing.length === 0) {
          if (!usbTunnelHealthy) {
            usbTunnelHealthy = true;
            console.log('USB: tunnel restored.');
          }
          return;
        }
        if (usbTunnelHealthy) {
          usbTunnelHealthy = false;
          const portList = missing.map((p) => `tcp:${p}`).join(', ');
          console.warn(`USB: tunnel lost (${portList}) — device unplugged or adb restarted. Retrying…`);
        }
        for (const p of missing) adbReverse(p, { device: usbSerial });
      }, USB_TUNNEL_POLL_MS)
    : null;

  // Monitor for LAN IP changes (e.g., Wi-Fi switch / DHCP renew).
  // Re-score interfaces — a VPN coming up must not steal the QR off Wi-Fi,
  // and a Wi-Fi roam must mint a new QR within a couple seconds.
  let ipCheckInFlight = false;
  const checkLanIpChange = (): void => {
    if (ipCheckInFlight) return;
    const newIp = getLanIp();
    if (!newIp || newIp === lanIp) return;
    ipCheckInFlight = true;
    void (async () => {
      try {
        console.log(`\n📶 LAN IP changed: ${lanIp} → ${newIp}`);
        // A production build is served as it was built: run the command again
        // for one that carries the new address.
        if (!production) {
          console.log('Rebuilding so baked-in LAN URLs (e.g. signing endpoints) stay current…');
          try {
            await build();
          } catch (err) {
            // Leave lanIp on the previous value so the next poll retries this IP.
            // Committing early would leave dist/ stale while skipping further rebuilds.
            console.error('Rebuild after LAN IP change failed:', (err as Error).message);
            return;
          }
        }
        const previous = lanIp;
        lanIp = newIp;
        console.log(`LAN IP committed: ${previous} → ${newIp}`);
        console.log('New QR (re-scan if the Mentra App still has the old IP):');
        printBanner();
        if (mdnsHost) {
          console.log(`mDNS: ${mdnsHost}\n`);
        }
        await emitQR(buildDevUrl(newIp, port));
      } finally {
        ipCheckInFlight = false;
      }
    })();
  };
  // Skipped under USB: the QR host is a fixed loopback address, and there are
  // no baked-in LAN URLs to keep current.
  const ipCheckInterval = usbActive ? null : setInterval(checkLanIpChange, LAN_IP_POLL_MS);

  const shutdown = () => {
    relayTunnel?.stop();
    if (ipCheckInterval) clearInterval(ipCheckInterval);
    if (usbTunnelInterval) clearInterval(usbTunnelInterval);
    if (usbActive) closeUsbTunnel(usbPorts, { device: usbSerial });
    // Only remove the auto temp path — keep an explicit --qr-output artifact.
    if (cleanupQrOnExit) {
      try {
        unlinkSync(qrOutputPath);
      } catch {
        // best-effort cleanup of temp PNG
      }
    }
    sidecar?.stop();
    devtools?.stop();
    userServer.stop(true);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Keep the process alive — the static server + sidecar hold the loop.
  // Block on a never-resolving promise so the foreground stays on the
  // dev process until SIGINT/SIGTERM fires.
  await new Promise<void>(() => {});
}
