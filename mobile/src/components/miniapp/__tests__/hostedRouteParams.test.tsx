import {render} from "@testing-library/react-native"
import {View} from "react-native"

import {
  clearOfflineLaunchParams,
  HostedRouteParamsProvider,
  offlineLaunchParams,
  setOfflineLaunchParams,
  useRouteParams,
} from "@/components/miniapp/hostedRouteParams"

jest.mock("expo-router", () => ({useLocalSearchParams: () => ({triggerSource: "router"})}))

function Source() {
  return (
    <View testID="source" accessibilityLabel={useRouteParams<{triggerSource?: string}>().triggerSource ?? "none"} />
  )
}

describe("useRouteParams", () => {
  it("reads the router's params on a route of the app's", () => {
    expect(render(<Source />).getByTestId("source").props.accessibilityLabel).toBe("router")
  })

  it("reads the host's params, never the router's, on a hosted screen", () => {
    const hosted = render(
      <HostedRouteParamsProvider value={{triggerSource: "settings"}}>
        <Source />
      </HostedRouteParamsProvider>,
    )
    expect(hosted.getByTestId("source").props.accessibilityLabel).toBe("settings")
    const bare = render(
      <HostedRouteParamsProvider value={{}}>
        <Source />
      </HostedRouteParamsProvider>,
    )
    expect(bare.getByTestId("source").props.accessibilityLabel).toBe("none")
  })
})

describe("offline launch params", () => {
  it("are for the next opening of their package only", () => {
    const params = {triggerSource: "settings"}
    setOfflineLaunchParams("com.mentra.feedback", params)
    expect(offlineLaunchParams("com.mentra.settings")).toBeUndefined()
    expect(offlineLaunchParams("com.mentra.feedback")).toBe(params)
    clearOfflineLaunchParams("com.mentra.feedback", params)
    expect(offlineLaunchParams("com.mentra.feedback")).toBeUndefined()
  })

  it("stay when a host clears an older set", () => {
    const newer = {triggerSource: "screenshot_feedback_prompt"}
    setOfflineLaunchParams("com.mentra.feedback", newer)
    clearOfflineLaunchParams("com.mentra.feedback", {triggerSource: "settings"})
    expect(offlineLaunchParams("com.mentra.feedback")).toBe(newer)
    setOfflineLaunchParams("com.mentra.feedback", null)
    expect(offlineLaunchParams("com.mentra.feedback")).toBeUndefined()
  })
})
