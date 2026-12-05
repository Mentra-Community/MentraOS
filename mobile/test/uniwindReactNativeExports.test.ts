/**
 * Uniwind's Metro resolver sends the app's and its libraries' imports of "react-native" to
 * Uniwind's own list of React Native's exports. An export missing from that list is undefined
 * to them: React Native 0.88's new AssetRegistry was, so expo-asset crashed the app loading its
 * first image ("Cannot read property 'getAssetByID' of undefined"). patches/uniwind@1.9.0.patch
 * passes every export the list doesn't wrap through from React Native; this keeps it that way
 * across React Native and Uniwind upgrades.
 */
import path from "path"

// The module Metro gives "react-native" imports: Uniwind's "react-native" export condition.
const UNIWIND_COMPONENTS = path.join(__dirname, "../node_modules/uniwind/src/components/index.ts")

const reactNative = require("react-native")
const uniwind = require(UNIWIND_COMPONENTS)

test("every React Native export reaches the app through Uniwind", () => {
  const missing = Object.keys(reactNative).filter((name) => !(name in uniwind))
  expect(missing).toEqual([])
})

test("AssetRegistry, which expo-asset reads, is React Native's", () => {
  expect(uniwind.AssetRegistry).toBe(reactNative.AssetRegistry)
  expect(typeof uniwind.AssetRegistry.getAssetByID).toBe("function")
})
