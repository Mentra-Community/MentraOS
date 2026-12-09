/**
 * @mentra/miniapp-harness — a miniapp's screen and background on a fake phone in headless Chrome: scenarios as data,
 * screenshots in light and dark on a small and a large phone, and checks of what the screen shows. No Mentra App, no
 * glasses, no lab. See README.md.
 */
export {openScreen, PHONES, ScreenHost, ScreenServer} from "./host"
export type {ColorScheme, OpenScreenOptions, Phone, Screen, SocketConnection} from "./host"
export {launchChrome, runScenarios, summary, VARIANTS, variantName} from "./scenario"
export {personWatching} from "./watching"
export type {Check, Miniapp, RouteAnswer, RunOptions, Scenario, ScenarioResult, Step, Text, Variant} from "./scenario"
export {main} from "./cli"
export {compare} from "./compare"
export type {Compared} from "./compare"
