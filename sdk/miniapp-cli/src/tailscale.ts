/**
 * The HTTPS address `tailscale serve` gives the dev server, if it serves it: a phone on the same tailnet opens the dev
 * build there from any network, as the Mentra App installs `mentra dev` behind an HTTPS address as the package's dev
 * app. Set it up once with `tailscale serve --bg --https=8443 http://localhost:<port>`.
 */
import { spawnSync } from 'child_process';

/** Where `tailscale` is: on the PATH, or inside the Mac app. */
const TAILSCALE_COMMANDS = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/**
 * From `tailscale serve status --json`: the HTTPS URL whose root proxies to this computer's `port`, or null.
 * `Web` maps `<name>:<port>` to its handlers; the root handler's `Proxy` names where it forwards.
 */
export function tailscaleServeUrl(status: unknown, port: number): string | null {
  const web = (status as { Web?: unknown } | null)?.Web;
  if (!web || typeof web !== 'object') return null;
  const target = new RegExp(`^(https?://)?(localhost|127\\.0\\.0\\.1):${port}/?$`);
  for (const [hostPort, config] of Object.entries(web as Record<string, unknown>)) {
    const proxy = (config as { Handlers?: Record<string, { Proxy?: unknown }> } | null)?.Handlers?.['/']?.Proxy;
    if (typeof proxy !== 'string' || !target.test(proxy)) continue;
    return `https://${hostPort.replace(/:443$/, '')}/`;
  }
  return null;
}

/** The tailnet URL serving `port` now, or null when Tailscale isn't installed, running, or serving it. */
export function readTailscaleServeUrl(port: number): string | null {
  for (const command of TAILSCALE_COMMANDS) {
    const result = spawnSync(command, ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 3_000 });
    if (result.error || result.status !== 0) continue;
    try {
      return tailscaleServeUrl(JSON.parse(result.stdout), port);
    } catch {
      return null;
    }
  }
  return null;
}

/** The link that opens a miniapp URL in the Mentra App, from any phone that can reach it. */
export function miniappOpenLink(url: string): string {
  return `https://apps.mentraglass.com/open?url=${encodeURIComponent(url)}`;
}
