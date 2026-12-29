/**
 * The app ships two players built on Android's media3: react-native-video (the Gallery viewer, the splash, onboarding,
 * pairing and update videos) and expo-video. Gradle resolves one media3 for both, the newer one: expo-video's. Expo
 * SDK 58's expo-video brought media3 1.9, which dropped the DefaultLoadControl constructor react-native-video 6.19
 * called, so playing any video with it crashed the app on Android (NoSuchMethodError in
 * ReactExoplayerView$RNVLoadControl). react-native-video 6.20 builds its load control with DefaultLoadControl.Builder.
 * This keeps a react-native-video that relies on that constructor from coming back, and flags an expo-video upgrade
 * that moves media3 past what has been checked.
 */
import fs from "fs"
import path from "path"

const modules = path.join(__dirname, "../node_modules")
const read = (file: string) => fs.readFileSync(path.join(modules, file), "utf8")

test("react-native-video does not call a DefaultLoadControl constructor that media3 1.9 removed", () => {
  const player = read("react-native-video/android/src/main/java/com/brentvatne/exoplayer/ReactExoplayerView.java")
  expect(player).not.toMatch(/extends\s+DefaultLoadControl\b/)
  expect(player).toContain("new DefaultLoadControl.Builder()")
})

test("expo-video's media3 is one react-native-video has been checked against", () => {
  const media3 = read("expo-video/android/build.gradle").match(/androidxMedia3Version\s*=\s*"([^"]+)"/)?.[1]
  // Checked: 1.9.x with react-native-video 6.20. Before allowing a newer one, play a video in the Gallery on Android.
  expect(media3).toMatch(/^1\.9\./)
})
