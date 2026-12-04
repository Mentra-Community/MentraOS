import {type ConfigPlugin, withGradleProperties} from "expo/config-plugins"

// avif-coder 3.0.0 contains Kotlin 2.3 metadata; React Native 0.88 defaults to
// Kotlin 2.2.0. Match the standalone SDK compiler and @mentra/crust. Expo SDK 58
// pins the Kotlin plugin and its version catalog to android.kotlinVersion.
const MIN_KOTLIN_VERSION = "2.3.0"

function isOlderVersion(version: string) {
  const actual = version.split(".").map(Number)
  const minimum = MIN_KOTLIN_VERSION.split(".").map(Number)
  for (let index = 0; index < minimum.length; index++) {
    const have = actual[index] ?? 0
    const need = minimum[index] ?? 0
    if (have !== need) return have < need
  }
  return false
}

export const withKotlinVersion: ConfigPlugin = (config) =>
  withGradleProperties(config, (cfg) => {
    const property = cfg.modResults.find((item) => item.type === "property" && item.key === "android.kotlinVersion")
    if (property?.type !== "property") {
      cfg.modResults.push({type: "property", key: "android.kotlinVersion", value: MIN_KOTLIN_VERSION})
    } else if (isOlderVersion(property.value)) {
      property.value = MIN_KOTLIN_VERSION
    }
    return cfg
  })
