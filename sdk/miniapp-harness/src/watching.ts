/**
 * Whether a person is at this process's output on this Mac: their terminal, or a Claude Code session on it. Not CI, not
 * over SSH (as the nightly and anyone on a lab machine are), and not a lab run started detached (`AGENT_DETACHED`), which
 * whoever follows it watches. What a person watching gets shown by default: a scenario run's screens, a lab run's page.
 * `--headless` turns that off in both.
 */
export function personWatching(
  env: Record<string, string | undefined> = process.env,
  tty = !!process.stdout.isTTY,
  platform = process.platform,
): boolean {
  return platform === "darwin" && (tty || env.CLAUDECODE === "1") && !env.AGENT_DETACHED && !env.SSH_CONNECTION && !env.CI
}
