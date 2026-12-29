import {installPartsPercent, parallelInstallParts} from "../../modules/engine/src/services/otaInstallParts"

const legs = {asg: null, asgType: "mtk" as const, bes: null, besDone: false, hasBes: true, failedLeg: null}
const download = (kind: "mtk" | "bes", bytesWritten: number, contentLength: number) => ({
  kind,
  index: 0,
  totalCount: 1,
  artifactPercent: Math.round((bytesWritten / contentLength) * 100),
  bytesWritten,
  contentLength,
})

test("the system row shows the phone's download of the system package", () => {
  const [system] = parallelInstallParts(legs, true, download("mtk", 163_400_000, 408_500_000))
  expect(system).toEqual({
    kind: "mtk",
    state: "active",
    phase: "prepare",
    percent: 40,
    phoneDownload: {bytesWritten: 163_400_000, contentLength: 408_500_000},
  })
})

test("the system row shows no download while the phone gets another package or reads no size", () => {
  for (const other of [download("bes", 1, 2), download("mtk", 0, 0), null]) {
    expect(parallelInstallParts(legs, true, other)[0]).toEqual({
      kind: "mtk",
      state: "active",
      phase: "prepare",
      percent: null,
    })
  }
})

test("the phone's download counts as none of the update's percent", () => {
  expect(installPartsPercent(parallelInstallParts(legs, true, download("mtk", 9, 10)))).toBe(0)
})
