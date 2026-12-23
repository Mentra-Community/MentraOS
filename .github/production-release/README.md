# Production release runbook

Production is the third channel of the monorepo's release
(`.github/workflows/release.yml` in Mentra-Community/Mentra), after dev and
staging. It promotes a beta that staging already released and that people
already tested: it never ships a source staging didn't release. A change to
Cloud V2 alone ships without a release (see "Deploy Cloud V2 alone").

## Promote a beta

1. **Pick the beta.** Any of staging's last 10 completed releases
   (`mentra-v<X.Y.Z>-beta.<N>` on MentraOS). Its Slack message and release
   page list what it holds.
2. **Fill in App Store Connect.** Create the App Store version `X.Y.Z` if it
   doesn't exist, and write its What's New and review notes. App Review refuses
   a submission without them, and the release submits on its own.
3. **Open a pull request from that beta's commit to `main`** in the monorepo
   and merge it. Usually that's `staging` itself; if staging has moved on,
   branch from the beta's commit. The merged `main` must have exactly the
   beta's release inputs (`.github/ci/release-inputs.mjs`): anything else fails
   the release, and nothing is published. The PR's "Verify and deploy" checks
   this before the merge (its `promotion` job), and names the beta. Its
   `promotion_lab` job then checks that beta on the lab, about an hour: the
   current production app, and the beta's app updating the glasses from
   production's software (see "What the lab checks first").
4. **The merge is the approval to submit.** The push to `main` starts
   `release.yml`, whose gate names the beta it promotes in the run summary,
   and the submission runs without waiting for anyone. Review the PR as the
   release decision.
5. **The submission runs** (about the time of a beta):
   - Cloud V2 prod is deployed from the same source, after its environment
     group is checked against `cloud-config-contract.json`.
   - The Mentra App is built with the production backend. Android goes to
     Google Play's production track as a draft. iOS is uploaded, attached to
     the App Store version `X.Y.Z` and submitted for App Review, with manual
     release and phased release.
   - The OTA manifest and bundle are byte-identical copies of the beta's, so
     production glasses get exactly the software the beta tested.
   - The run then stops. It saves what publishing needs, and #prod-builds
     gets a post with a **Publish** button. Nothing below happens until step 7.
6. **Go live in the stores.** In Play Console, send the production draft for
   review and roll it out. In App Store Connect, release the approved version.
7. **Publish.** Anyone who can merge to `main` presses **Publish** in the
   Slack post (or opens **Publish production release** in the Actions tab),
   chooses **Run workflow** on branch `main` with version `X.Y.Z`. It
   publishes the version's latest submission, within 90 days. Then:
   - npm publishes `X.Y.Z` under `latest`, Maven Central publishes `X.Y.Z`,
     and the Swift package gets the tag `X.Y.Z`.
   - `finalize` writes `mentra-release-<X.Y.Z>.json` and tags `mentra-v<X.Y.Z>`
     on MentraOS `main`. The GitHub release `mentra-v<X.Y.Z>` is published as
     MentraOS's latest release, and Slack gets the result.
   - The production docs go live last: MentraOS `production-docs` moves to
     the released commit, and Mintlify deploys it to `docs.mentraglass.com`.
     The merge alone changes nothing there.

A failed job is rerun in place: every upload is immutable and a rerun reuses
what it published. A published `X.Y.Z` is never replaced.

## Deploy Cloud V2 alone

A push to `main` that changes nothing that ships but Cloud V2 since main's last
run that counts deploys Cloud V2 prod from that commit, then the websites
and the miniapps that changed, and releases nothing: no version, build number,
app, OTA set, package or store submission.

1. Merge the change to staging, which deploys it to Cloud V2 staging, and
   check it there.
2. Cherry-pick it onto a branch from `main` and open a pull request. Its
   `promotion` job runs the gate and says what the merge will do.
3. Merge. `release.yml` deploys Cloud V2 prod with a release's own checks: the
   environment group against `cloud-config-contract.json`, the rendered policy,
   public health and the settled deployment.

No beta vouches for the change, so the gate requires each Cloud V2 file it
changes to be, byte for byte, a version `staging` has had, except the scripts
that check it (`.github/scripts`), which aren't deployed. It refuses anything
else, a cherry-pick whose conflicts were resolved differently included. The
files may come from different times on staging: the pull request's Cloud V2
checks and your review cover the combination. The pull request gets no lab
check.

A change that also touches what the app, the glasses, the SDKs or the public
miniapps are built from, such as Cloud V2's protocol packages, still needs a
beta. The gate can't see a dependency on newer app behavior that shares no
code: production's Cloud must work with the app people have.

To roll back, revert the change on `main`: that deploys the earlier code the
same way. A failed deploy doesn't count, so the next push deploys again.

## Submit the same version again

Until step 7, `X.Y.Z` can be submitted again with new builds, for example
after App Review rejects it or a bug turns up in review:

1. Don't publish it.
2. Fix it on staging, which releases a new beta of `X.Y.Z`, and promote that
   beta to `main` as above.
3. The new run takes over the draft `mentra-v<X.Y.Z>`, clearing the earlier
   submission's files, and builds with new build numbers. iOS cancels the
   review of the earlier build if it is still waiting for or in review, and
   submits the new one. An approved build that wasn't released must be
   rejected first in App Store Connect (Developer Reject); the run stops and
   says so. Play's production draft is replaced by the new one.

Once publishing starts, the version is final: a fix ships as the
next version (`bun run release:prepare-next-family`).

## What runs on staging instead

Production used to repeat checks before each promotion. They run on the beta
now, so a beta that passed them is ready:

- The beta's own release builds and verifies the same source, the npm
  packages, the SDK and the Engine consumer.
- The lab's nightly routines test the beta's app and glasses software on
  hardware.

## What the lab checks first

People keep the production app for days after the merge, iOS users through App
Review, while Cloud V2, the miniapps and the glasses' OTA manifest go live at
the merge. So `promotion_lab` runs on `pro-1-lab`, the self-hosted runner of
the lab's main machine, and runs `testing/agent/promotion.ts` from its clone:
two suites across the lab on the PR's branch, one after the other. Its summary
lists each routine's verdict and links its run. On the current production app,
as the stores deliver it, signed in to the lane's test account:

- `account-email-android`: sign-out and sign-in.
- `open-close-miniapps-android`: Home with the glasses, and a miniapp.
- `mentra-ai-android`: a Cloud miniapp, asked by voice through the glasses.
- `glasses-version-android`: the glasses connected, with their version.
- `first-pair-newer-glasses-android`: a fresh install pairing glasses already on
  the beta's software, as new glasses arrive after the release, and taking the
  version change it requires back to production's software, through to Home.

And on the beta's own app, `ota-promotion-android`: glasses on production's
software, updated by it through its normal offer and hotspot. That's how
people get the new glasses software: a production app only offers its own
release's.

The production app talks to production's Cloud as it is before the merge, so
this doesn't cover the Cloud the merge deploys against old apps. A failed check
is retried by rerunning `promotion_lab`. To run it yourself, from `testing/`:
`bun agent/promotion.ts --beta <X.Y.Z-beta.N>`.

## Rehearse

Run `release.yml` by hand with `channel: production` from a commit staging
released: it rehearses that beta's promotion as a dry run, reading the store
and package state and building, without reserving, tagging or publishing. From
staging, the Mentra App builds with staging's configuration, since the
production one is only readable on `main`: the rehearsal tests the run, not
production's values.

## Setup it relies on

- Environment `prod` (branch `main`): `DOPPLER_TOKEN_CI_PRD` and
  `DOPPLER_TOKEN_MOBILE_PRD`, and access to the Copybara App's key. Its
  miniapp, Call, Store and website deploys use the same environment.
- `SLACK_WEBHOOK_PROD_BUILDS` in Doppler `mentra-monorepo-ci/prd`: the
  #prod-builds webhook. Until it exists, production posts to the betas'
  channel.
- To rehearse publishing: run the Release workflow by hand with channel
  `production`, then **Publish production release** with its version and that
  run's ID. Nothing is published.
- Mintlify's production deployment (`docs.mentraglass.com`) follows MentraOS
  `production-docs`, not `main`.
- npm trusts `coordinated-release.yml` on MentraOS for every package, and the
  Bluetooth Starter Kit export (`bluetooth-starter-kit-export.yml`) moves the
  kit's `main` once npm `latest` and the production record are served.
