import {GlassesWifiError} from "@mentra/bluetooth-sdk/glasses-wifi"

import {submitAutomaticReport} from "../../../modules/engine/src/facades/reports"
import {HotspotOtaTransportError} from "../../../modules/engine/src/services/HotspotOtaTransport"
import {
  isReportedWifiDirectJoinFailure,
  reportWifiDirectJoinFailure,
} from "../../../modules/engine/src/services/WifiDirectJoinReportService"

jest.mock("../../../modules/engine/src/facades/reports", () => ({submitAutomaticReport: jest.fn()}))
const submit = submitAutomaticReport as jest.Mock

it("files one report per failed join, and the OTA failure wrapping it is known as reported", async () => {
  submit.mockResolvedValue({status: "submitted", reportId: "rep_test", reportStatus: "ready"})
  const cause = Object.assign(new Error("Scoped network request failed: wifi_direct_join_timeout"), {
    code: "REQUEST_FAILED",
  })
  const error = new GlassesWifiError("join", cause)
  const ota = new HotspotOtaTransportError("hotspot_join_failed", error.message, undefined, error)
  expect(isReportedWifiDirectJoinFailure(ota)).toBe(false)

  await reportWifiDirectJoinFailure({error, consumers: ["hotspot-ota"]})

  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit.mock.calls[0][0]).toMatchObject({
    trigger: {type: "automatic", source: "glasses_wifi_direct", reason: "wifi_direct_join_timeout"},
    context: {wifiDirectJoin: {code: "REQUEST_FAILED", consumers: ["hotspot-ota"]}},
  })
  expect(isReportedWifiDirectJoinFailure(ota)).toBe(true)
  expect(isReportedWifiDirectJoinFailure(new HotspotOtaTransportError("hotspot_join_failed", "other"))).toBe(false)
})
