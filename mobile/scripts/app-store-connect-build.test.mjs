import assert from "node:assert/strict"
import {generateKeyPairSync} from "node:crypto"
import test from "node:test"

import {
  assignBuildToGroup,
  appStoreInventory,
  canonicalMarketingVersion,
  collectPaginatedData,
  createAppStoreConnectClient,
  ensurePublicBetaGroup,
  findApp,
  findProcessedBuild,
  prepareTestflightDistribution,
  promoteApprovedBuildToPublicGroup,
  productionSubmissionStatus,
  setBetaBuildWhatsNew,
  submitBuildForBetaReview,
  updateBetaAppReviewNotes,
  uploadExactBuild,
  waitForProductionSubmission,
  waitForProcessedBuild,
} from "./app-store-connect-build.mjs"

const TEST_PRIVATE_KEY = generateKeyPairSync("ec", {namedCurve: "P-256"}).privateKey.export({
  format: "pem",
  type: "pkcs8",
})

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body === undefined ? "" : JSON.stringify(body)
    },
  }
}

function client(responses) {
  const calls = []
  return {
    calls,
    async request(resource, options = {}) {
      calls.push({resource, options})
      const next = responses.shift()
      if (next instanceof Error) throw next
      return next
    },
  }
}

test("retries transient failures for App Store Connect read requests", async () => {
  const timeout = new TypeError("fetch failed")
  timeout.cause = {code: "UND_ERR_CONNECT_TIMEOUT"}
  const responses = [timeout, response(200, {data: {id: "app-1", attributes: {bundleId: "com.mentra.example"}}})]
  const delays = []
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    delay: 25,
    sleep: async (duration) => delays.push(duration),
    fetchImpl: async () => {
      const next = responses.shift()
      if (next instanceof Error) throw next
      return next
    },
  })

  const app = await findApp(api, "com.mentra.example", "app-1")
  assert.equal(app.id, "app-1")
  assert.deepEqual(delays, [25])
})

test("retries App Store Connect reads terminated while consuming the response body", async () => {
  const terminated = new TypeError("terminated")
  terminated.cause = {code: "UND_ERR_SOCKET"}
  const responses = [
    {
      ok: true,
      status: 200,
      async text() {
        throw terminated
      },
    },
    response(200, {data: {id: "app-1", attributes: {bundleId: "com.mentra.example"}}}),
  ]
  let requests = 0
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    delay: 0,
    sleep: async () => {},
    fetchImpl: async () => responses[requests++],
  })

  const app = await findApp(api, "com.mentra.example", "app-1")
  assert.equal(app.id, "app-1")
  assert.equal(requests, 2)
})

test("retries a spurious App Store Connect 401 on reads with a freshly signed token", async () => {
  const unauthorized = response(401, {errors: [{title: "Authentication credentials are missing or invalid."}]})
  const responses = [unauthorized, response(200, {data: {id: "app-1", attributes: {bundleId: "com.mentra.example"}}})]
  const tokens = []
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    delay: 0,
    sleep: async () => {},
    fetchImpl: async (_url, options) => {
      tokens.push(options.headers.Authorization)
      return responses.shift()
    },
  })

  const app = await findApp(api, "com.mentra.example", "app-1")
  assert.equal(app.id, "app-1")
  assert.equal(tokens.length, 2)
  assert.notEqual(tokens[0], tokens[1])
})

test("a persistent App Store Connect 401 still fails after the retry budget", async () => {
  let requests = 0
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    attempts: 3,
    delay: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      requests += 1
      return response(401, {errors: [{title: "Authentication credentials are missing or invalid."}]})
    },
  })

  await assert.rejects(() => findApp(api, "com.mentra.example", "app-1"), /failed with HTTP 401/)
  assert.equal(requests, 3)
})

test("does not retry permanent App Store Connect request failures", async () => {
  let requests = 0
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    delay: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      requests += 1
      return response(400, {errors: [{detail: "bad request"}]})
    },
  })

  await assert.rejects(() => findApp(api, "com.mentra.example", "app-1"), /failed with HTTP 400/)
  assert.equal(requests, 1)
})

test("does not replay a mutating request after a transient failure", async () => {
  let requests = 0
  const api = createAppStoreConnectClient({
    issuerId: "issuer",
    keyId: "key",
    privateKey: TEST_PRIVATE_KEY,
    delay: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      requests += 1
      throw new TypeError("fetch failed")
    },
  })

  await assert.rejects(() => api.request("/v1/betaGroups", {method: "POST"}), /fetch failed/)
  assert.equal(requests, 1)
})

test("resolves an App Store app by its authoritative numeric ID", async () => {
  const api = client([{data: {id: "6792839366", attributes: {bundleId: "com.mentra.example"}}}])
  const app = await findApp(api, "com.mentra.example", "6792839366")
  assert.equal(app.id, "6792839366")
  assert.equal(api.calls[0].resource, "/v1/apps/6792839366")
})

test("rejects an App Store app whose numeric ID belongs to another bundle", async () => {
  const api = client([{data: {id: "6792839366", attributes: {bundleId: "com.mentra.other"}}}])
  await assert.rejects(
    () => findApp(api, "com.mentra.example", "6792839366"),
    /has bundle ID com\.mentra\.other, expected com\.mentra\.example/,
  )
})

test("waits for an uploaded build to finish processing", async () => {
  const api = client([
    {data: []},
    {data: [{id: "upload-1", attributes: {state: {state: "PROCESSING"}}}]},
    {data: [{id: "build-1", attributes: {processingState: "PROCESSING"}}]},
    {data: [{id: "upload-1", attributes: {state: {state: "COMPLETE"}}}]},
    {data: [{id: "build-1", attributes: {processingState: "PROCESSING"}}]},
    {data: [{id: "upload-1", attributes: {state: {state: "COMPLETE"}}}]},
    {data: [{id: "build-1", attributes: {processingState: "VALID"}}]},
  ])
  const build = await waitForProcessedBuild(api, {appId: "app-1", buildNumber: 310000057, attempts: 4, delay: 0})
  assert.equal(build.id, "build-1")
  assert.match(api.calls[0].resource, /filter%5Bversion%5D=310000057/)
})

test("inventories the current public App Store build and maximum allocated build", async () => {
  const api = client([
    {
      data: [
        {id: "build-20", attributes: {version: "20"}, relationships: {preReleaseVersion: {data: {id: "pre-31"}}}},
        {id: "build-19", attributes: {version: "19"}, relationships: {preReleaseVersion: {data: {id: "pre-30"}}}},
      ],
      included: [
        {type: "preReleaseVersions", id: "pre-30", attributes: {version: "3.0.0"}},
        {type: "preReleaseVersions", id: "pre-31", attributes: {version: "3.1.0"}},
      ],
      links: {next: null},
    },
    {
      data: [
        {id: "version-30", attributes: {versionString: "3.0.0", appStoreState: "READY_FOR_SALE"}},
        {id: "version-29", attributes: {versionString: "2.9.0", appStoreState: "READY_FOR_DISTRIBUTION"}},
        {id: "version-31", attributes: {versionString: "3.1.0", appStoreState: "PREPARE_FOR_SUBMISSION"}},
      ],
      links: {next: null},
    },
    {data: {id: "build-19", attributes: {version: "19"}}},
  ])
  const inventory = await appStoreInventory(api, {
    app: {id: "app-1", attributes: {bundleId: "com.mentra.mentra"}},
  })
  assert.equal(inventory.maxBuildNumber, 20)
  assert.deepEqual(inventory.builds, [
    {buildNumber: 19, marketingVersion: "3.0.0"},
    {buildNumber: 20, marketingVersion: "3.1.0"},
  ])
  assert.match(api.calls[0].resource, /include=preReleaseVersion/)
  assert.deepEqual(inventory.current, {
    versionId: "version-30",
    buildId: "build-19",
    marketingVersion: "3.0.0",
    buildNumber: 19,
    state: "READY_FOR_SALE",
  })
  assert.match(api.calls[0].resource, /filter%5Bapp%5D=app-1/)
})

test("reports a public App Store version named without its trailing zero in three parts", async () => {
  const api = client([
    {data: [], links: {next: null}},
    {
      data: [
        {id: "version-321", attributes: {versionString: "3.2.1", appStoreState: "READY_FOR_SALE"}},
        {id: "version-33", attributes: {versionString: "3.3", appStoreState: "READY_FOR_SALE"}},
      ],
      links: {next: null},
    },
    {data: {id: "build-33", attributes: {version: "303000428"}}},
  ])
  const inventory = await appStoreInventory(api, {
    app: {id: "app-1", attributes: {bundleId: "com.mentra.mentra"}},
  })
  assert.equal(inventory.current.versionId, "version-33")
  assert.equal(inventory.current.marketingVersion, "3.3.0")
  assert.equal(inventory.current.buildNumber, 303000428)
})

test("allows a new App Store app with no public version", async () => {
  const api = client([
    {data: [], links: {next: null}},
    {data: [], links: {next: null}},
  ])
  const inventory = await appStoreInventory(api, {
    app: {id: "app-new", attributes: {bundleId: "com.mentra.bluetoothsdkexample"}},
  })
  assert.equal(inventory.current, null)
  assert.equal(inventory.maxBuildNumber, 0)
  assert.deepEqual(inventory.builds, [])
})

test("can scope an exact build number to its marketing version", async () => {
  const api = client([{data: [{id: "build-1", attributes: {processingState: "VALID"}}]}])
  await waitForProcessedBuild(api, {
    appId: "app-1",
    buildNumber: 310000057,
    marketingVersion: "3.1.0",
    attempts: 1,
  })
  assert.match(api.calls[0].resource, /filter%5BpreReleaseVersion.version%5D=3.1.0/)
})

test("fails when App Store Connect marks a build invalid", async () => {
  const api = client([{data: [{id: "build-1", attributes: {processingState: "FAILED"}}]}])
  await assert.rejects(() => findProcessedBuild(api, {appId: "app-1", buildNumber: 12}), /is FAILED/)
})

test("reconciles an upload accepted before a transient transport failure", async () => {
  const api = client([
    {data: []},
    {data: []},
    {data: []},
    {data: [{id: "upload-1", attributes: {state: {state: "PROCESSING"}}}]},
  ])
  let uploads = 0
  const result = await uploadExactBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    marketingVersion: "3.1.0",
    attempts: 2,
    delay: 0,
    sleep: async () => {},
    upload: async () => {
      uploads += 1
      throw new Error("HTTP 504")
    },
  })
  assert.equal(result.reused, true)
  assert.equal(result.upload.id, "upload-1")
  assert.equal(uploads, 1)
})

test("retries a failed upload only while the exact build remains absent", async () => {
  const api = client([{data: []}, {data: []}, {data: []}, {data: []}])
  let uploads = 0
  const result = await uploadExactBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    attempts: 2,
    delay: 0,
    sleep: async () => {},
    upload: async () => {
      uploads += 1
      if (uploads === 1) throw new Error("HTTP 504")
    },
  })
  assert.equal(result.reused, false)
  assert.equal(uploads, 2)
})

test("does not upload over an exact build upload that is still processing", async () => {
  const api = client([{data: []}, {data: [{id: "upload-1", attributes: {state: {state: "PROCESSING"}}}]}])
  let uploads = 0
  const result = await uploadExactBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    marketingVersion: "3.1.0",
    upload: async () => {
      uploads += 1
    },
  })
  assert.equal(result.reused, true)
  assert.equal(result.upload.id, "upload-1")
  assert.equal(uploads, 0)
  assert.match(api.calls[1].resource, /filter%5BcfBundleShortVersionString%5D=3.1.0/)
  assert.match(api.calls[1].resource, /sort=-uploadedDate/)
})

test("does not treat an awaiting upload placeholder as a delivered build", async () => {
  const api = client([
    {data: []},
    {data: [{id: "upload-1", attributes: {state: {state: "AWAITING_UPLOAD"}}}]},
    {data: []},
    {data: [{id: "upload-1", attributes: {state: {state: "AWAITING_UPLOAD"}}}]},
  ])
  let uploads = 0
  await assert.rejects(
    () =>
      uploadExactBuild(api, {
        appId: "app-1",
        buildNumber: 310000047,
        attempts: 1,
        upload: async () => {
          uploads += 1
          throw new Error("Upload limit reached (90382)")
        },
      }),
    /Upload limit reached \(90382\)/,
  )
  assert.equal(uploads, 1)
})

test("uploads when Apple has only created an awaiting placeholder", async () => {
  const api = client([{data: []}, {data: [{id: "upload-1", attributes: {state: {state: "AWAITING_UPLOAD"}}}]}])
  let uploads = 0
  const result = await uploadExactBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    upload: async () => {
      uploads += 1
    },
  })
  assert.equal(result.reused, false)
  assert.equal(uploads, 1)
})

test("retries transient App Store Connect failures while polling", async () => {
  const transient = new Error("App Store Connect returned HTTP 500")
  transient.status = 500
  const api = client([{data: []}, transient, {data: [{id: "build-1", attributes: {processingState: "VALID"}}]}])
  const build = await waitForProcessedBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    attempts: 2,
    delay: 0,
  })
  assert.equal(build.id, "build-1")
})

test("retries transient fetch timeouts while polling", async () => {
  const transient = new TypeError("fetch failed")
  transient.cause = {code: "UND_ERR_HEADERS_TIMEOUT"}
  const api = client([{data: []}, transient, {data: [{id: "build-1", attributes: {processingState: "VALID"}}]}])
  const build = await waitForProcessedBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    attempts: 2,
    delay: 0,
  })
  assert.equal(build.id, "build-1")
})

test("uses the newest upload when Apple retains an older failed attempt", async () => {
  const api = client([
    {data: []},
    {
      data: [
        {id: "upload-new", attributes: {state: {state: "PROCESSING"}}},
        {id: "upload-old", attributes: {state: {state: "FAILED"}}},
      ],
    },
  ])
  const result = await uploadExactBuild(api, {
    appId: "app-1",
    buildNumber: 310000047,
    upload: async () => {},
  })
  assert.equal(result.upload.id, "upload-new")
})

test("surfaces exact build upload validation failures", async () => {
  const api = client([
    {data: []},
    {
      data: [
        {
          id: "upload-1",
          attributes: {
            state: {state: "FAILED", errors: [{code: "STATE_ERROR", description: "Invalid entitlement"}]},
          },
        },
      ],
    },
  ])
  await assert.rejects(
    () =>
      uploadExactBuild(api, {
        appId: "app-1",
        buildNumber: 310000047,
        upload: async () => {},
      }),
    /STATE_ERROR: Invalid entitlement/,
  )
})

test("idempotently adds a build to exactly one TestFlight group", async () => {
  const api = client([
    {data: [{id: "group-1", attributes: {name: "Mentra Staging Public", isInternalGroup: false}}]},
    {data: []},
    null,
    {data: [{type: "builds", id: "build-1"}]},
  ])
  const result = await assignBuildToGroup(api, {
    appId: "app-1",
    buildId: "build-1",
    groupName: "Mentra Staging Public",
    expectedInternal: false,
  })
  assert.equal(result.reused, false)
  assert.equal(api.calls[2].options.method, "POST")
  assert.equal(api.calls[2].resource, "/v1/builds/build-1/relationships/betaGroups")
  assert.deepEqual(JSON.parse(api.calls[2].options.body), {data: [{type: "betaGroups", id: "group-1"}]})
})

test("does not post when the group already contains the build", async () => {
  const api = client([
    {data: [{id: "group-1", attributes: {name: "Mentra Dev", isInternalGroup: true}}]},
    {data: [{type: "builds", id: "build-1"}]},
  ])
  const result = await assignBuildToGroup(api, {
    appId: "app-1",
    buildId: "build-1",
    groupName: "Mentra Dev",
    expectedInternal: true,
  })
  assert.equal(result.reused, true)
  assert.equal(api.calls.length, 2)
})

test("does not post to a group that receives every build automatically", async () => {
  const api = client([
    {data: [{id: "group-1", attributes: {name: "Mentra Dev", isInternalGroup: true, hasAccessToAllBuilds: true}}]},
    {data: []},
  ])
  const result = await assignBuildToGroup(api, {
    appId: "app-1",
    buildId: "build-1",
    groupName: "Mentra Dev",
    expectedInternal: true,
  })
  assert.equal(result.reused, true)
  assert.equal(api.calls.length, 2)
})

test("creates an external TestFlight group with a public invitation link", async () => {
  const api = client([
    {data: []},
    {
      data: {
        id: "group-public",
        attributes: {
          name: "Mentra Staging Public",
          isInternalGroup: false,
          publicLinkEnabled: true,
          publicLink: "https://testflight.apple.com/join/public123",
        },
      },
    },
  ])
  const group = await ensurePublicBetaGroup(api, {appId: "app-1", groupName: "Mentra Staging Public"})
  assert.equal(group.id, "group-public")
  assert.equal(api.calls[1].options.method, "POST")
  assert.equal(JSON.parse(api.calls[1].options.body).data.relationships.app.data.id, "app-1")
})

test("refreshes a public group after enabling its invitation link", async () => {
  const api = client([
    {
      data: [
        {
          id: "group-public",
          attributes: {name: "Mentra Staging Public", isInternalGroup: false, publicLinkEnabled: false},
        },
      ],
    },
    {data: {id: "group-public", attributes: {publicLinkEnabled: true}}},
    {
      data: {
        id: "group-public",
        attributes: {
          name: "Mentra Staging Public",
          isInternalGroup: false,
          publicLinkEnabled: true,
          publicLink: "https://testflight.apple.com/join/public123",
        },
      },
    },
  ])
  const group = await ensurePublicBetaGroup(api, {appId: "app-1", groupName: "Mentra Staging Public"})
  assert.equal(group.attributes.publicLink, "https://testflight.apple.com/join/public123")
  assert.equal(api.calls[1].options.method, "PATCH")
  assert.equal(api.calls[2].resource, "/v1/betaGroups/group-public")
})

test("skips a following external build while beta review is pending", async () => {
  const api = client([
    {
      data: [
        {
          id: "group-public",
          attributes: {
            name: "Mentra Staging Public",
            isInternalGroup: false,
            publicLinkEnabled: true,
            publicLink: "https://testflight.apple.com/join/public123",
          },
        },
      ],
    },
    {
      data: {
        id: "review-detail",
        attributes: {
          contactFirstName: "Test",
          contactLastName: "Owner",
          contactPhone: "5555555555",
          contactEmail: "test@example.com",
          demoAccountRequired: false,
        },
      },
    },
    {
      data: [
        {id: "localization", attributes: {locale: "en-US", description: "Example", feedbackEmail: "test@example.com"}},
      ],
    },
    {
      data: [
        {
          type: "builds",
          id: "build-pending",
          relationships: {betaAppReviewSubmission: {data: {type: "betaAppReviewSubmissions", id: "review-pending"}}},
        },
      ],
      included: [
        {
          type: "betaAppReviewSubmissions",
          id: "review-pending",
          attributes: {betaReviewState: "WAITING_FOR_REVIEW"},
        },
      ],
    },
  ])
  const result = await prepareTestflightDistribution(api, {
    appId: "app-1",
    groupName: "Mentra Staging Public",
    audience: "external",
  })
  assert.equal(result.skip, true)
  assert.equal(result.skipReason, "external_review_waiting_for_review")
  assert.equal(result.reviewBuildId, "build-pending")
})

test("uses the resolved internal group ID in the App Store Connect install URL", async () => {
  const api = client([{data: [{id: "group-dev", attributes: {name: "Mentra Dev", isInternalGroup: true}}]}])
  const result = await prepareTestflightDistribution(api, {
    appId: "app-1",
    groupName: "Mentra Dev",
    audience: "internal",
    internalInstallUrl: "https://appstoreconnect.apple.com/apps/app-1/testflight/groups/{groupId}",
  })
  assert.equal(result.installUrl, "https://appstoreconnect.apple.com/apps/app-1/testflight/groups/group-dev")
})

test("manual review override replaces a rejected external build", async () => {
  const api = client([
    {
      data: [
        {
          id: "group-public",
          attributes: {
            name: "Mentra Staging Public",
            isInternalGroup: false,
            publicLinkEnabled: true,
            publicLink: "https://testflight.apple.com/join/public123",
          },
        },
      ],
    },
    {
      data: {
        id: "review-detail",
        attributes: {
          contactFirstName: "Test",
          contactLastName: "Owner",
          contactPhone: "5555555555",
          contactEmail: "test@example.com",
          demoAccountRequired: false,
        },
      },
    },
    {
      data: [
        {id: "localization", attributes: {locale: "en-US", description: "Example", feedbackEmail: "test@example.com"}},
      ],
    },
    {
      data: [
        {
          type: "builds",
          id: "build-rejected",
          relationships: {betaAppReviewSubmission: {data: {type: "betaAppReviewSubmissions", id: "review-rejected"}}},
        },
      ],
      included: [
        {
          type: "betaAppReviewSubmissions",
          id: "review-rejected",
          attributes: {betaReviewState: "REJECTED"},
        },
      ],
    },
  ])
  const result = await prepareTestflightDistribution(api, {
    appId: "app-1",
    groupName: "Mentra Staging Public",
    audience: "external",
    allowRejectedOverride: true,
  })
  assert.equal(result.skip, false)
  assert.equal(result.overriddenReviewState, "REJECTED")
  assert.equal(result.reviewState, "REJECTED")
  assert.equal(result.reviewBuildId, "build-rejected")
})

test("submits one exact build for beta app review", async () => {
  const api = client([
    {data: []},
    {data: {type: "betaAppReviewSubmissions", id: "review-1", attributes: {betaReviewState: "WAITING_FOR_REVIEW"}}},
  ])
  const result = await submitBuildForBetaReview(api, {buildId: "build-1"})
  assert.equal(result.reused, false)
  assert.equal(result.submission.id, "review-1")
  assert.equal(JSON.parse(api.calls[1].options.body).data.relationships.build.data.id, "build-1")
})

test("refuses to resubmit an existing rejected beta build", async () => {
  const api = client([
    {
      data: [
        {
          type: "betaAppReviewSubmissions",
          id: "review-rejected",
          attributes: {betaReviewState: "REJECTED"},
        },
      ],
    },
  ])
  await assert.rejects(
    submitBuildForBetaReview(api, {buildId: "build-rejected"}),
    /build build-rejected was rejected; submit a later replacement build/,
  )
})

test("clears stale beta review notes when given an empty value", async () => {
  const api = client([
    {data: {type: "betaAppReviewDetails", id: "detail-1", attributes: {notes: "Previous fix details"}}},
    {data: {type: "betaAppReviewDetails", id: "detail-1", attributes: {notes: ""}}},
  ])
  const result = await updateBetaAppReviewNotes(api, {appId: "app-1", notes: ""})
  assert.equal(result.reused, false)
  assert.equal(api.calls[1].options.method, "PATCH")
  assert.equal(JSON.parse(api.calls[1].options.body).data.attributes.notes, "")
})

test("promotes only an approved build to a public production group", async () => {
  const api = client([
    {data: [{id: "review-1", attributes: {betaReviewState: "APPROVED"}}]},
    {
      data: [
        {
          id: "group-production",
          attributes: {
            name: "Mentra Production Public",
            isInternalGroup: false,
            publicLinkEnabled: true,
            publicLink: "https://testflight.apple.com/join/production123",
          },
        },
      ],
    },
    {
      data: [
        {
          id: "group-production",
          attributes: {name: "Mentra Production Public", isInternalGroup: false},
        },
      ],
    },
    {data: []},
    null,
    {data: [{type: "builds", id: "build-1"}]},
  ])
  const result = await promoteApprovedBuildToPublicGroup(api, {
    appId: "app-1",
    buildId: "build-1",
    groupName: "Mentra Production Public",
  })
  assert.equal(result.submission.attributes.betaReviewState, "APPROVED")
  assert.equal(result.group.attributes.publicLink, "https://testflight.apple.com/join/production123")
})

test("refuses to promote an unapproved build to a public production group", async () => {
  const api = client([{data: [{id: "review-1", attributes: {betaReviewState: "IN_REVIEW"}}]}])
  await assert.rejects(
    () =>
      promoteApprovedBuildToPublicGroup(api, {
        appId: "app-1",
        buildId: "build-1",
        groupName: "Mentra Production Public",
      }),
    /not approved for external testing \(IN_REVIEW\)/,
  )
  assert.equal(api.calls.length, 1)
})

test("creates TestFlight release notes for the exact processed build", async () => {
  const api = client([
    {data: []},
    {data: {id: "localization-1", attributes: {locale: "en-US", whatsNew: "Release 3.1.0-dev.45"}}},
  ])
  const result = await setBetaBuildWhatsNew(api, {
    buildId: "build-1",
    whatsNew: "Release 3.1.0-dev.45",
  })
  assert.equal(result.localization.id, "localization-1")
  assert.equal(api.calls[1].options.method, "POST")
  assert.equal(JSON.parse(api.calls[1].options.body).data.relationships.build.data.id, "build-1")
})

test("follows every TestFlight relationship page before posting", async () => {
  const api = client([
    {data: [], links: {next: "/v1/betaGroups/group-1/relationships/builds?cursor=next"}},
    {data: [{type: "builds", id: "build-1"}], links: {next: null}},
  ])
  const data = await collectPaginatedData(api, "/v1/betaGroups/group-1/relationships/builds?limit=200")
  assert.deepEqual(data, [{type: "builds", id: "build-1"}])
  assert.equal(api.calls.length, 2)
})

test("names App Store versions in the three-part form the bundle uses", () => {
  assert.equal(canonicalMarketingVersion("3.3"), "3.3.0")
  assert.equal(canonicalMarketingVersion("3"), "3.0.0")
  assert.equal(canonicalMarketingVersion("3.3.0"), "3.3.0")
  assert.equal(canonicalMarketingVersion("3.2.1"), "3.2.1")
  assert.equal(canonicalMarketingVersion("3.3.0.1"), "3.3.0.1")
  assert.equal(canonicalMarketingVersion("3.3-beta"), "3.3-beta")
  assert.equal(canonicalMarketingVersion("03.3"), "03.3")
})

test("recognizes the exact build after App Store submission", async () => {
  const api = client([
    {
      data: [
        {id: "version-0", attributes: {versionString: "3.0.0", appStoreState: "READY_FOR_SALE"}},
        {id: "version-1", attributes: {versionString: "3.1.0", appStoreState: "WAITING_FOR_REVIEW"}},
      ],
    },
    {data: {type: "builds", id: "build-1"}},
  ])
  const status = await productionSubmissionStatus(api, {
    appId: "app-1",
    versionString: "3.1.0",
    buildId: "build-1",
  })
  assert.equal(status.promoted, true)
  assert.equal(status.state, "WAITING_FOR_REVIEW")
  assert.equal(status.version.id, "version-1")
  // Versions are listed through the app; the top-level collection answers 403.
  assert.match(api.calls[0].resource, /^\/v1\/apps\/app-1\/appStoreVersions\?/)
  assert.match(api.calls[0].resource, /filter%5Bplatform%5D=IOS/)
  assert.doesNotMatch(api.calls[0].resource, /filter%5BversionString%5D/)
  assert.doesNotMatch(api.calls[0].resource, /filter%5Bapp%5D/)
  assert.equal(api.calls[1].resource, "/v1/appStoreVersions/version-1/relationships/build")
})

test("matches an App Store version named without its trailing zero", async () => {
  const api = client([
    {
      data: [
        {id: "version-321", attributes: {versionString: "3.2.1", appStoreState: "READY_FOR_SALE"}},
        {id: "version-33", attributes: {versionString: "3.3", appStoreState: "PENDING_DEVELOPER_RELEASE"}},
        {id: "version-331", attributes: {versionString: "3.3.1", appStoreState: "PREPARE_FOR_SUBMISSION"}},
      ],
    },
    {data: {type: "builds", id: "build-1"}},
  ])
  const status = await productionSubmissionStatus(api, {appId: "app-1", versionString: "3.3.0", buildId: "build-1"})
  assert.equal(status.version.id, "version-33")
  assert.equal(status.state, "PENDING_DEVELOPER_RELEASE")
  assert.equal(status.promoted, true)
  assert.equal(api.calls[1].resource, "/v1/appStoreVersions/version-33/relationships/build")
})

test("refuses an App Store version whose name matches two versions", async () => {
  const api = client([
    {
      data: [
        {id: "version-33", attributes: {versionString: "3.3", appStoreState: "PENDING_DEVELOPER_RELEASE"}},
        {id: "version-330", attributes: {versionString: "3.3.0", appStoreState: "PREPARE_FOR_SUBMISSION"}},
      ],
    },
  ])
  await assert.rejects(
    productionSubmissionStatus(api, {appId: "app-1", versionString: "3.3.0", buildId: "build-1"}),
    /Expected exactly one iOS App Store version 3\.3\.0, found 2/,
  )
})

test("reports an absent App Store version when no name matches", async () => {
  const api = client([
    {data: [{id: "version-321", attributes: {versionString: "3.2.1", appStoreState: "READY_FOR_SALE"}}]},
  ])
  const status = await productionSubmissionStatus(api, {appId: "app-1", versionString: "3.3.0", buildId: "build-1"})
  assert.deepEqual(status, {version: null, state: "ABSENT", attachedBuildId: null, promoted: false})
})

test("reports an editable version attached to an earlier build as not yet promoted", async () => {
  const api = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: "REJECTED"}}]},
    {data: {type: "builds", id: "build-old"}},
  ])
  const status = await productionSubmissionStatus(api, {appId: "app-1", versionString: "3.1.1", buildId: "build-new"})
  assert.equal(status.promoted, false)
  assert.equal(status.state, "REJECTED")
  assert.equal(status.attachedBuildId, "build-old")
})

test("replaces an earlier build still waiting for or in review", async () => {
  for (const state of ["WAITING_FOR_REVIEW", "IN_REVIEW"]) {
    const api = client([
      {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: state}}]},
      {data: {type: "builds", id: "build-old"}},
    ])
    const status = await productionSubmissionStatus(api, {appId: "app-1", versionString: "3.1.1", buildId: "build-new"})
    assert.equal(status.promoted, false)
    assert.equal(status.replacing, true)
    assert.equal(status.attachedBuildId, "build-old")
  }
})

test("keeps waiting while a replaced build's review is cancelled", async () => {
  const api = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: "WAITING_FOR_REVIEW"}}]},
    {data: {type: "builds", id: "build-old"}},
    {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: "WAITING_FOR_REVIEW"}}]},
    {data: {type: "builds", id: "build-new"}},
  ])
  const status = await waitForProductionSubmission(api, {
    appId: "app-1",
    versionString: "3.1.1",
    buildId: "build-new",
    attempts: 2,
    delay: 0,
  })
  assert.equal(status.promoted, true)
})

test("refuses to replace an approved or released build", async () => {
  const approved = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: "PENDING_DEVELOPER_RELEASE"}}]},
    {data: {type: "builds", id: "build-old"}},
  ])
  await assert.rejects(
    productionSubmissionStatus(approved, {appId: "app-1", versionString: "3.1.1", buildId: "build-new"}),
    /PENDING_DEVELOPER_RELEASE with build build-old, not build-new\. .*Developer Reject/,
  )
  const released = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.1", appStoreState: "READY_FOR_SALE"}}]},
    {data: {type: "builds", id: "build-old"}},
  ])
  await assert.rejects(
    productionSubmissionStatus(released, {appId: "app-1", versionString: "3.1.1", buildId: "build-new"}),
    /READY_FOR_SALE with build build-old, not build-new\. A new build needs a new version/,
  )
})

test("recognizes a build that App Store Connect is processing for distribution", async () => {
  const api = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.0", appStoreState: "PROCESSING_FOR_DISTRIBUTION"}}]},
    {data: {type: "builds", id: "build-1"}},
  ])
  const status = await productionSubmissionStatus(api, {
    appId: "app-1",
    versionString: "3.1.0",
    buildId: "build-1",
  })
  assert.equal(status.promoted, true)
  assert.equal(status.state, "PROCESSING_FOR_DISTRIBUTION")
})

test("waits for the App Store version to leave preparation", async () => {
  const api = client([
    {data: [{id: "version-1", attributes: {versionString: "3.1.0", appStoreState: "PREPARE_FOR_SUBMISSION"}}]},
    {data: {type: "builds", id: "build-1"}},
    {data: [{id: "version-1", attributes: {versionString: "3.1.0", appStoreState: "IN_REVIEW"}}]},
    {data: {type: "builds", id: "build-1"}},
  ])
  const status = await waitForProductionSubmission(api, {
    appId: "app-1",
    versionString: "3.1.0",
    buildId: "build-1",
    attempts: 2,
    delay: 0,
  })
  assert.equal(status.state, "IN_REVIEW")
})

test("finds the app whose bundle ID matches exactly when the filter also returns longer ones", async () => {
  const api = client([
    {
      data: [
        {id: "app-2", attributes: {bundleId: "com.mentra.example.widget"}},
        {id: "app-1", attributes: {bundleId: "com.mentra.example"}},
      ],
    },
  ])
  const app = await findApp(api, "com.mentra.example")
  assert.equal(app.id, "app-1")
  assert.match(api.calls[0].resource, /filter%5BbundleId%5D=com.mentra.example/)
})
