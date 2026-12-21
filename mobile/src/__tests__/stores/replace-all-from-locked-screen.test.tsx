import {Stack} from "expo-router"
// Plain screens for the router, not app UI: the Ignite Text needs the theme and i18n providers.
// eslint-disable-next-line no-restricted-imports
import {Pressable, Text} from "react-native"
import {act, fireEvent, renderRouter, screen, testRouter} from "expo-router/testing-library"

import {focusEffectLockScreen} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"

// A locked one-way screen (the company session-ended screen) leaves through its own button with replaceAll().
function Locked() {
  focusEffectLockScreen()
  return (
    <Pressable testID="leave" onPress={() => useNavigationStore.getState().replaceAll("/auth/start")}>
      <Text>locked</Text>
    </Pressable>
  )
}

const routes = {
  "_layout": () => <Stack screenOptions={{headerShown: false}} />,
  "index": () => <Text>index</Text>,
  "home": () => <Text>home</Text>,
  "auth/start": () => <Text>sign in</Text>,
  "auth/locked": Locked,
}

describe("replaceAll from a locked screen", () => {
  it("opens the destination when the locked screen is the whole stack", async () => {
    const router = await renderRouter(routes, {initialUrl: "/home"})
    // Signed in on Home, the session ends: replaceAll takes the app to the locked screen alone.
    act(() => useNavigationStore.getState().replaceAll("/auth/locked"))
    expect(router.getPathname()).toBe("/auth/locked")

    await act(async () => {
      fireEvent.press(screen.getByTestId("leave"))
    })
    expect(router.getPathname()).toBe("/auth/start")
    expect(screen.queryByText("sign in")).toBeTruthy()
  })
  it("leaves only the destination behind from an ordinary stack", async () => {
    const router = await renderRouter({...routes, settings: () => <Text>settings</Text>}, {initialUrl: "/home"})
    act(() => useNavigationStore.getState().push("/settings"))
    act(() => useNavigationStore.getState().replaceAll("/auth/start"))
    expect(router.getPathname()).toBe("/auth/start")
    expect(testRouter.canGoBack()).toBe(false)
  })
})
