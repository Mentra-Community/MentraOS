import {createElement} from "react"
import {Platform} from "react-native"

import {HardwareRequirementLevel, HardwareType, SETTINGS, engine, type ClientApp} from "@mentra/engine"
import {appRegistry, installAppStoreHooks} from "@mentra/engine-host-internal"

import {DevIcon} from "@/components/miniapps/DevIcons"
import {isOfflineHosted} from "@/components/miniapp/offlineHostedPackages"
import {showAlert} from "@/contexts/ModalContext"
import {translate} from "@/i18n"
import {showMiniappAccessRevokedAlert} from "@/utils/miniappAccessRevokedAlert"
import {showMiniappUpdatingAlert} from "@/utils/miniappUpdatingAlert"
import {useNavigationStore} from "@/stores/navigation"
import {useSettingsPageRequest} from "@/stores/settingsPageRequest"
import {getDefaultMenuApps, type GlassesMenuItem} from "@/utils/glassesMenu"
import {canSetGlassesWifiNetwork} from "@/utils/wifi/glassesWifiNetwork"

import {
  cameraPackageName,
  feedbackPackageName,
  miniappDeveloperPackageName,
  mirrorPackageName,
  notifyPackageName,
  settingsPackageName,
} from "@/constants/miniapps"

import {shouldHideMiniapp} from "./miniappVisibility"

/**
 * Registers the Mentra app's built-in/offline miniapps.
 *
 * The cloud-v1 app catalog has been removed from the runtime app list. This
 * service intentionally does not fetch cloud applets or send v1 start/stop
 * requests; it only installs local built-ins and keeps the glasses menu setting
 * projected from the island app store.
 */
class BuiltInMiniappCatalog {
  private static instance: BuiltInMiniappCatalog | null = null
  private initialized = false
  private notifyInstalled = false
  private syncInFlight = false
  private syncPending = false

  static getInstance(): BuiltInMiniappCatalog {
    if (!BuiltInMiniappCatalog.instance) {
      BuiltInMiniappCatalog.instance = new BuiltInMiniappCatalog()
    }
    return BuiltInMiniappCatalog.instance
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true

    for (const app of this.buildOfflineApps()) {
      appRegistry.installOfflineApp(app)
      if (app.packageName === notifyPackageName) this.notifyInstalled = true
    }

    installAppStoreHooks({
      onUpdateBlocked: showMiniappUpdatingAlert,
      onIncompatibleBlocked: (app) => this.showIncompatibleAlert(app),
      onAccessRevoked: showMiniappAccessRevokedAlert,
      onOpenRequested: (app, opts) => {
        const nav = useNavigationStore.getState()
        if (!opts?.skipNavigation && nav.getCurrentRoute() === "/home") {
          this.navigateForApp(app)
        }
      },
      // A system miniapp (the voice assistant) asked for one of these screens: shown as a tap on Home shows it, from
      // wherever the phone is.
      showBuiltInScreen: (app) => this.navigateForApp(app),
      // A system miniapp asked for one page of Settings by route.
      openSettingsPage: (route) => this.openSettingsPage(route),
      showHome: () => {
        engine.miniapps.clearForeground()
        const nav = useNavigationStore.getState()
        if (nav.getCurrentRoute() !== "/home") nav.replaceAll("/home")
      },
    })

    engine.miniapps.onChanged(() => {
      void this.syncGlassesMenuApps()
    })

    const syncMiniappDeveloperVisibility = (showOnHomeScreen: boolean | undefined) => {
      const visible = Boolean(showOnHomeScreen)
      appRegistry.setOfflineAppHidden(miniappDeveloperPackageName, !visible)
      engine.miniapps.setHiddenStatus(miniappDeveloperPackageName, !visible)
    }
    syncMiniappDeveloperVisibility(Boolean(engine.settings.get(SETTINGS.miniapp_dev_mode.key)))
    engine.settings.onChanged<boolean>(SETTINGS.miniapp_dev_mode.key, syncMiniappDeveloperVisibility)
    for (const key of [SETTINGS.show_notify_ios.key]) {
      engine.settings.onChanged(key, () => {
        void this.syncGlassesMenuApps()
      })
    }

    void this.syncGlassesMenuApps()
  }

  /** Register Notify after a debug opt-in, once per process, without starting it. */
  installNotify(): void {
    if (this.notifyInstalled) return
    const app = this.buildOfflineApps().find((candidate) => candidate.packageName === notifyPackageName)
    if (!app) return
    appRegistry.installOfflineApp(app)
    this.notifyInstalled = true
  }

  /** Branded incompatible-launch alert (island already blocked the start). */
  private showIncompatibleAlert(app: ClientApp): void {
    const missingTypes = app.compatibility?.missingRequired?.map((req) => req.type) || []
    if (missingTypes.includes(HardwareType.EXIST)) {
      void showAlert({
        title: translate("home:glassesRequired"),
        buttons: [{text: translate("common:ok")}],
        message: translate("home:glassesRequiredMessage", {app: app.name}),
      })
      return
    }

    const missingHardware =
      missingTypes
        .filter((type) => type !== HardwareType.EXIST)
        .map((type) => type.toLowerCase())
        .join(", ") || "required features"
    void showAlert({
      title: translate("home:hardwareIncompatible"),
      // A notice with nothing to decide: marked cancel, so back, a swipe or a tap outside closes it too.
      buttons: [{text: translate("common:ok"), style: "cancel"}],
      message: translate("home:hardwareIncompatibleMessage", {app: app.name, missing: missingHardware}),
    })
  }

  /**
   * One page of a Mentra App screen, by route (`miniapp_settings_page_open`): a page of any hosted built-in screen
   * (Settings, Gallery, ...) is queued for <OfflineAppHost /> ({hosted: its package}; the engine then brings that
   * screen to the front), a miniapp's own settings page or the glasses' Wi-Fi is pushed on the app's own stack, over
   * Home ("shown"). Anything else is no such page (false).
   */
  private async openSettingsPage(route: string): Promise<{hosted: string} | "shown" | false> {
    const [path, query = ""] = route.split("?")
    // Loaded here, not at the top: the registry imports every hosted screen (see offlineHostedPackages).
    const {offlineAppRegistry} = await import("@/components/miniapp/offlineAppRegistry")
    // Settings first (its routes are also the ones other screens link to), then every other hosted screen alike.
    const hosts = [settingsPackageName, ...Object.keys(offlineAppRegistry).filter((pkg) => pkg !== settingsPackageName)]
    const host = hosts.find((pkg) => offlineAppRegistry[pkg]?.routes[path])
    if (host) {
      useSettingsPageRequest.getState().ask(host, path)
      return {hosted: host}
    }
    const nav = useNavigationStore.getState()
    if (path === "/applet/settings") {
      const target = new URLSearchParams(query).get("packageName") ?? ""
      const app = engine.miniapps.list().find((candidate) => candidate.packageName === target)
      if (!app) return false
      engine.miniapps.clearForeground()
      nav.push("/applet/settings", {packageName: app.packageName, appName: app.name, transition: "fade"})
      return "shown"
    }
    if (path === "/wifi/scan") {
      if (!canSetGlassesWifiNetwork(engine.settings.get<string>(SETTINGS.default_wearable.key))) return false
      engine.miniapps.clearForeground()
      nav.push("/wifi/scan", {backToMiniapp: settingsPackageName})
      return "shown"
    }
    return false
  }

  private navigateForApp(app: ClientApp): void {
    const nav = useNavigationStore.getState()
    const appOpenTransition = "fade"

    if (app.offlineRoute) {
      if (isOfflineHosted(app.packageName)) {
        engine.miniapps.setForeground(app.packageName)
        return
      }
      nav.push(app.offlineRoute, {transition: appOpenTransition})
      return
    }

    if (app.offline) return

    if (app.local) {
      engine.miniapps.setForeground(app.packageName)
    }
  }

  private async syncGlassesMenuApps(): Promise<void> {
    if (this.syncInFlight) {
      this.syncPending = true
      return
    }
    this.syncInFlight = true
    try {
      const apps = engine.miniapps.list()
      let menuItems = engine.settings.get(SETTINGS.menu_apps.key) as GlassesMenuItem[] | undefined
      if (!menuItems) {
        menuItems = await getDefaultMenuApps(apps)
      }

      const itemsForNative = menuItems
        .filter((item) => !shouldHideMiniapp(item.packageName))
        .map((item) => {
          const app = apps.find((candidate) => candidate.packageName === item.packageName)
          return {name: item.name, packageName: item.packageName, running: app?.running ?? false}
        })

      const changed =
        menuItems.length !== itemsForNative.length ||
        itemsForNative.some((item, index) => {
          const old = menuItems![index]
          return old.packageName !== item.packageName || (old.running ?? false) !== item.running
        })

      if (changed) {
        await engine.settings.set(SETTINGS.menu_apps.key, itemsForNative)
      }
    } finally {
      this.syncInFlight = false
      if (this.syncPending) {
        this.syncPending = false
        void this.syncGlassesMenuApps()
      }
    }
  }

  /**
   * The built-in miniapps. `nativeExecution` says when Fleet counts one as running: Gallery and Mirror while they
   * are open, Notify whenever it runs. Settings, Feedback and the Miniapp Developer loader declare none: they are
   * the Mentra App's own screens and tools that happen to sit in the Home grid, not miniapps, so Fleet reports
   * neither their launches nor their time. (A miniapp the loader runs is a local miniapp, counted as itself.)
   */
  private buildOfflineApps(): ClientApp[] {
    const apps: ClientApp[] = [
      {
        packageName: cameraPackageName,
        name: translate("miniApps:gallery"),
        type: "standard",
        offline: true,
        nativeExecution: "open",
        logoUrl: require("@assets/applet-icons/gallery.png"),
        webviewUrl: "",
        permissions: [],
        offlineRoute: "/asg/gallery",
        local: false,
        running: false,
        loading: false,
        healthy: true,
        hidden: false,
        hardwareRequirements: [
          {type: HardwareType.CAMERA, level: HardwareRequirementLevel.REQUIRED},
          {type: HardwareType.EXIST, level: HardwareRequirementLevel.REQUIRED},
        ],
      },
      {
        packageName: settingsPackageName,
        name: translate("miniApps:settings"),
        type: "background",
        offline: true,
        logoUrl: require("@assets/applet-icons/settings.png"),
        local: false,
        running: false,
        loading: false,
        healthy: true,
        hidden: false,
        permissions: [],
        offlineRoute: "/miniapps/settings/main",
        webviewUrl: "",
        hardwareRequirements: [],
      },
      {
        packageName: mirrorPackageName,
        name: translate("miniApps:mirror"),
        offlineRoute: "/miniapps/mirror/mirror",
        nativeExecution: "open",
        webviewUrl: "",
        healthy: true,
        hidden: false,
        permissions: [],
        offline: true,
        running: false,
        loading: false,
        hardwareRequirements: [
          {type: HardwareType.DISPLAY, level: HardwareRequirementLevel.REQUIRED},
          {type: HardwareType.EXIST, level: HardwareRequirementLevel.REQUIRED},
        ],
        type: "background",
        logoUrl: require("@assets/applet-icons/mirror.png"),
        local: false,
      },
      {
        packageName: feedbackPackageName,
        name: translate("miniApps:feedback"),
        type: "background",
        offline: true,
        logoUrl: require("@assets/applet-icons/feedback.png"),
        offlineRoute: "/miniapps/settings/feedback",
        webviewUrl: "",
        healthy: true,
        hidden: false,
        permissions: [],
        running: false,
        loading: false,
        local: false,
        hardwareRequirements: [],
      },
    ]

    {
      apps.push({
        packageName: notifyPackageName,
        name: translate("miniApps:notify"),
        // Notifications is a persistent system helper, not the foreground
        // miniapp. Starting its settings UI must not stop Captions (or any
        // other running standard miniapp).
        type: "background",
        offline: true,
        // It forwards phone notifications to the glasses for as long as it runs, with or without its screen.
        nativeExecution: "running",
        logoUrl: require("@assets/applet-icons/notification.png"),
        webviewUrl: "",
        healthy: true,
        hidden: false,
        // The home-screen launcher uses manifest permissions to request the
        // Android NotificationListenerService grant before opening this UI.
        permissions: Platform.OS === "android" ? [{type: "READ_NOTIFICATIONS", required: true}] : [],
        offlineRoute: "/miniapps/settings/notifications",
        running: false,
        loading: false,
        local: false,
        // A display is the nicest way to surface a notification, not the only
        // one: camera-only glasses (Mentra Live) speak it instead. Requiring
        // DISPLAY greyed the app out entirely there, so notifications could not
        // even be captured or stored on those glasses (OS-1821).
        hardwareRequirements: [
          {type: HardwareType.DISPLAY, level: HardwareRequirementLevel.OPTIONAL},
          {type: HardwareType.EXIST, level: HardwareRequirementLevel.REQUIRED},
        ],
      })
    }

    apps.push({
      packageName: miniappDeveloperPackageName,
      name: translate("miniApps:lmaLoader"),
      type: "standard",
      offline: true,
      offlineRoute: "/miniapps/settings/miniapp-dev",
      local: false,
      webviewUrl: "",
      permissions: [],
      running: false,
      loading: false,
      healthy: true,
      hidden: !engine.settings.get(SETTINGS.miniapp_dev_mode.key),
      hardwareRequirements: [],
      logoUrl: require("@assets/applet-icons/store.png"),
      iconComponent: createElement(DevIcon),
    })

    return apps.filter((app) => !shouldHideMiniapp(app.packageName))
  }
}

const builtInMiniappCatalog = BuiltInMiniappCatalog.getInstance()
export default builtInMiniappCatalog
