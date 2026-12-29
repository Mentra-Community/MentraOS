const {withKotlinVersion} = require("../withKotlinVersion")

interface GradleProperty {
  type: "property"
  key: string
  value: string
}

async function applyKotlinConfig(properties: GradleProperty[] = []) {
  const config = withKotlinVersion({name: "test", slug: "test"})
  const gradleProperties = await config.mods.android.gradleProperties({
    ...config,
    modRequest: {},
    modResults: properties,
  })
  return {properties: gradleProperties.modResults, mods: Object.keys(config.mods.android)}
}

describe("Bluetooth SDK Android source compiler", () => {
  it("selects a compiler that can read AVIF metadata in an Expo host without Crust", async () => {
    const result = await applyKotlinConfig()
    expect(result.properties).toContainEqual({type: "property", key: "android.kotlinVersion", value: "2.3.0"})
  })

  it("leaves the project build.gradle to Expo, which follows android.kotlinVersion", async () => {
    const result = await applyKotlinConfig()
    expect(result.mods).toEqual(["gradleProperties"])
  })

  it.each(["2.1.20", "2.2.21"])("upgrades the host's %s compiler", async (value) => {
    const result = await applyKotlinConfig([{type: "property", key: "android.kotlinVersion", value}])
    expect(result.properties).toEqual([{type: "property", key: "android.kotlinVersion", value: "2.3.0"}])
  })

  it.each(["2.3.0", "2.3.20", "2.4.0"])("preserves a compatible %s compiler", async (value) => {
    const result = await applyKotlinConfig([{type: "property", key: "android.kotlinVersion", value}])
    expect(result.properties).toEqual([{type: "property", key: "android.kotlinVersion", value}])
  })

  it("does not duplicate configuration when prebuild runs again", async () => {
    const first = await applyKotlinConfig()
    const second = await applyKotlinConfig(first.properties)
    expect(second).toEqual(first)
  })
})
