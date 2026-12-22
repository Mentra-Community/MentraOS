---
name: configure-workflow-runners
description: Choose Mentra GitHub Actions runners when adding or editing workflows, reusable workflows, or runner matrices. Use the monorepo's own EC2 runners (GitHub-hosted `ubuntu-latest` in this public repository) for Linux, and the office Mac mini for macOS.
---

# Configure workflow runners

The monorepo's Linux jobs run on its own runners: spot EC2 instances in
Mentra's AWS account, reused from job to job, started by github-aws-runners
(the monorepo's `deploy/ci/runners/README.md`). This public repository's own workflows run on
GitHub-hosted runners, free for a public repository, and never on Mentra's
own, which would run fork code in Mentra's AWS account. macOS
jobs run on the office Mac mini and the lab MacBook. GitHub-hosted Linux jobs
in private repos consume the organization's shared Actions allowance. Neither
runner app redirects jobs: each job's `runs-on` must select one of its runners.

In the monorepo, `.github/AGENTS.md` gives the CI's intent and constraints
(parallel jobs per component, reuse by fingerprint); keep to them.

## Select the runner

- Linux in the monorepo: one of its runner labels, written so the repository
  variable `LINUX_RUNNERS=blacksmith` sends the job back to
  Blacksmith without a commit, and so code from outside the company (imported
  MentraOS PRs, forks) gets a one-job runner, `<label>-once`, never a reused
  one. Copy it whole, changing only the two labels:

  ```yaml
  runs-on: ${{ vars.LINUX_RUNNERS == 'blacksmith' && 'blacksmith-2vcpu-ubuntu-2404' || format('{0}{1}', 'linux-2', ((github.event.pull_request && github.event.pull_request.head.repo.full_name != github.repository) || startsWith(github.event.pull_request.head.ref || github.ref_name, 'mentraos-pr/')) && '-once' || '') }}
  ```

  In a reusable workflow given the PR's `head_ref` and `pr_is_fork` as
  inputs and called by a `workflow_run` event (pr-agent-cycle.yml), the
  condition checks those inputs too.

  `linux-2` (2 vCPU, 8 GB) for lightweight jobs, `linux-4` for heavier builds
  and tests, `linux-8` for the Android builds; the Blacksmith label of the same
  size goes on the left. A job that only waits (gh and bash, no build) takes
  `linux-arm-2`, Graviton, the cheapest. The runners are defined in
  `deploy/ci/runners/main.tf`; add one there rather than writing a new label
  in a workflow.
- A deploy or release job in the monorepo, or any job with a GitHub
  environment, an OIDC role, or keys in a scheduled or dispatched workflow,
  always asks for a one-job runner of its size, so nothing an earlier job left
  on the machine reaches its secrets, and nothing it leaves reaches the next
  job. The exception is `pr-builds`, every pull request's signed-build
  environment, whose secrets any company branch already reads in its own run:
  those jobs take the reused form.

  ```yaml
  runs-on: ${{ vars.LINUX_RUNNERS == 'blacksmith' && 'blacksmith-4vcpu-ubuntu-2404' || 'linux-4-once' }}
  ```

  Its secret-free `plan` job takes the reused form above.
- Linux in this public repository's own workflows: `ubuntu-latest`
  (GitHub-hosted, 4 vCPU and 16 GB for a public repository). Preserve an
  intentionally pinned Ubuntu version with its own label (`ubuntu-24.04`,
  `ubuntu-22.04`). Choose ARM (`ubuntu-24.04-arm`) only when the job supports
  it.
- macOS: use `runs-on: [self-hosted, macOS, ARM64, shared]`. A signed PR
  build asks for `[pr-signing]` instead, as in
  [the Mentra App iOS build](../../../.github/workflows/mentra-app-ios-build.yml):
  big-bob-2, big-bob-3, pro-1-build and pro-1-build-2, so either Mac can sign.
  The three Mac runners (big-bob, big-bob-2, big-bob-3) share one Mac mini;
  `shared` is on big-bob-2 and big-bob-3 only, so big-bob stays free for
  published staging releases, which get their labels from release.yml's
  `channel` job (`mac_runner`). Never leave `shared` off a PR or dev job.
  Preserve the iOS build's concurrency pattern so newer commits can cancel superseded builds
  without cancelling another branch's work. Check the runner's repository access
  and required Xcode/toolchain before relying on it in another repo.
- In the monorepo's pr.yml, pick by job size and signing:
  - a short Mac job (a few minutes: Swift tests, SwiftPM exports) asks for
    plan's `mac_light` (`runs-on: ${{ fromJSON(needs.plan.outputs.mac_light) }}`),
    or `[light, mac-mini]` when it needs a logged-in macOS user (a
    simulator) or secrets. The light runners (labels `light`, plus `mac-mini`
    on the Mac mini's big-bob-light) have no `self-hosted`, `macOS` or
    `shared` label, so no build lands on them; never put a build there.
  - an unsigned build asks for plan's `mac_build`: `unsigned` (big-bob-2,
    big-bob-3, and lab Mac CI runners without signing secrets) for
    same-repository code, the `shared` runners for imported MentraOS PRs and
    forks.
  - a signing job keeps `[self-hosted, macOS, ARM64, shared]`.
- In the monorepo's release.yml, Mac jobs take their labels from the
  `channel` job: `mac_runner` for signed builds (`release-mac-dev`: big-bob-2,
  big-bob-3 and the lab MacBook's pro-1-build and pro-1-build-2; `release-mac`
  adds big-bob for published staging and production), `mac_light` for short
  jobs (`release-light`: big-bob-light and pro-1-light). The MacBook's runners
  never carry `shared`, so imported MentraOS PRs and forks stay off it.

Hardware/device-test jobs must stay on the configured self-hosted runner that
owns their attached devices. In the monorepo that's `runs-on: [lab]`:
pro-1-lab, the lab's main machine as its own user, which runs suites across the
lab from its clone (`testing/agent`), one job at a time. Give it no secrets and
no checkout; it never builds. Use the Linux runners above for general CI compute.

Do not introduce `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-22.04`, or another
GitHub-hosted Linux label unless the user explicitly requests an exception.
Do not fall back to GitHub-hosted macOS when the office runner is unavailable;
report the missing runner access or toolchain and continue independent work.

## Select Xcode in every self-hosted Mac job that builds

In the monorepo, `.xcode-version` at the root names the Xcode CI builds with.
Every job on a self-hosted Mac that checks out code and builds or tests with
Xcode, CocoaPods or Swift (signed or unsigned builds, light jobs, release jobs)
runs `.github/ci/select-xcode.sh` right after its checkout, before anything
touches them. A Mac job with no checkout that never builds, such as
`promotion_lab`, doesn't:

```yaml
      - name: Select the Xcode .xcode-version names
        run: '"$GITHUB_WORKSPACE/.github/ci/select-xcode.sh"'
```

A sparse checkout must include `.github/ci` (root files such as
`.xcode-version` come with any cone-mode checkout). The script sets
`DEVELOPER_DIR` for the job and prints `xcodebuild -version`; don't hardcode
`DEVELOPER_DIR`, an Xcode path or version in a workflow, and never install
Xcode or run `xcode-select` from CI. GitHub-hosted macOS jobs in this public
repository's own workflows keep their image's `DEVELOPER_DIR`. In the
monorepo, the `maintain-mac-ci-runners` skill covers the Macs themselves:
installing or upgrading Xcode, its license, and failures of this step.

## Clear stale git locks before the checkout on self-hosted Macs

In the monorepo, every job on a self-hosted Mac that checks out the repo runs
`clear-stale-git-locks.sh` in a "Clear stale git locks" step just before its
`actions/checkout` (after the "Stop this runner's stale xcodebuild processes"
step where there is one). Copy the step from another Mac job.

A runner keeps its workspace between jobs, and a job cancelled mid-checkout
leaves git's lock in `.git`: every later job there failed at checkout. The
step runs before the checkout, so it fetches that one file from GitHub's API,
at a commit; use the commit the other jobs use, and move them all together.
Never use one of the monorepo's own actions by commit
(`uses: Mentra-Community/Mentra/...@<sha>`): the runner downloads the whole
repository for it, about 470 MB, and gives up after 100 seconds.
It never fails the job. The `maintain-mac-ci-runners` skill covers the failure.

## Install Bun with the setup-bun action on self-hosted Macs

A job that can land on a self-hosted Mac installs Bun with MentraOS's
`setup-bun` action, never `oven-sh/setup-bun` directly. In the monorepo:

```yaml
      - uses: ./public/mentraos/.github/actions/setup-bun
        with:
          bun-version: "1.3.11"
```

MentraOS's own workflows use `./.github/actions/setup-bun`.

`oven-sh/setup-bun` always installs into `$HOME/.bun/bin`, and several runners
share each Mac as one user, with jobs asking for different Bun versions: one
job's install rewrote the binary under another job's `bun`. The action gives
each self-hosted runner its own install and changes nothing elsewhere. It's a
local action, so it runs after the checkout, which must include
`public/mentraos/.github/actions/setup-bun`. Linux jobs keep
`oven-sh/setup-bun`: an EC2 machine runs one job at a time and is cleaned
between jobs (its `~/.bun/bin` included), imported MentraOS PRs and forks get
a one-job machine, and a GitHub-hosted runner is fresh for each job. In the monorepo, the
`maintain-mac-ci-runners` skill covers the failure it prevents.

## Check the complete workflow

Inspect every job, runner matrix, input/default that supplies `runs-on`, and
called reusable workflow. A caller's runner choice cannot override the jobs
inside a reusable workflow. Apply the policy to each relevant deployment branch;
changing `main` does not update `dev` or existing feature branches.

Keep triggers, permissions, secrets, deployment targets, and build commands
unchanged when only migrating runners. For Mentra's own runners, confirm the Mentra CI Runners
App and the runners' repository allow list include the target repository. Run `actionlint` when available
(the monorepo's `.github/actionlint.yaml` lists its self-hosted runner labels), inspect the
diff, and verify a resulting job's
runner labels/name after publication. Static validation is not a passing CI run.
