import "tsx/cjs"
import {ExpoConfig, ConfigContext} from "@expo/config"
import {AndroidConfig, withStringsXml, type ConfigPlugin} from "expo/config-plugins"
import {VARIANT_RE, resolveAndroidPackageName} from "./scripts/android-package-name.cjs"
import {getBuildNumber} from "./scripts/build-number.mjs"
import {resolveAppTrack} from "./scripts/app-track.cjs"
import {backendTarget} from "./scripts/backend-target.cjs"

const familyBaseVersion = require("../package.json").version as string
const {intuneEnabled} = require("./modules/entra-auth/plugin/withIntune") as {intuneEnabled: () => boolean}
const intuneSdk = require("./modules/entra-auth/intune-sdk.json") as {ios: {deploymentTarget: string}}

// The app's name under its icon on Android, apart from the native project's name.
const withAppLabel =
  (label: string): ConfigPlugin =>
  (config) =>
    withStringsXml(config, (modConfig) => {
      modConfig.modResults = AndroidConfig.Strings.setStringItem(
        [{_: label, $: {name: "app_name", translatable: "false"}}],
        modConfig.modResults,
      )
      return modConfig
    })

const VARIANTS = {
  default: {
    appName: "Mentra",
    packageName: "com.mentra.mentra",
    scheme: "com.mentra",
    miniappLinkPrefix: "",
    includeFirebase: true,
    googleServicesFile: "./google-services.json",
    googleServicesPlist: "./GoogleService-Info.plist",
    icon: "./assets/app-icons/ic_launcher.png",
    adaptiveIcon: "./assets/app-icons/ic_launcher_foreground.png",
  },
  // The dev app, beside the Mentra App on one phone: its own scheme, so a
  // sign-in or `open` link returns to the app that started it, and its own
  // miniapp links under /dev (`apps.mentraglass.com/dev/open?url=…`), so the
  // two apps never claim the same link.
  dev: {
    appName: "Mentra Dev",
    packageName: "com.mentra.mentra.dev",
    scheme: "com.mentra.dev",
    miniappLinkPrefix: "/dev",
    includeFirebase: true,
    googleServicesFile: "./google-services.json",
    googleServicesPlist: "./GoogleService-Info-dev.plist",
    // The Mentra icon with a DEV badge, so the two apps tell apart on a home screen.
    icon: "./assets/app-icons/ic_launcher_dev.png",
    adaptiveIcon: "./assets/app-icons/ic_launcher_foreground_dev.png",
  },
  cn: {
    appName: "Mentra",
    packageName: "com.mentra.mentra.cn",
    scheme: "com.mentra",
    miniappLinkPrefix: "",
    includeFirebase: false,
    googleServicesFile: null,
    googleServicesPlist: null,
    icon: "./assets/app-icons/ic_launcher_china.png",
    adaptiveIcon: "./assets/app-icons/ic_launcher_foreground_china.png",
  },
  stable: {
    appName: "Mentra Stable",
    packageName: "com.mentra.mentra.stable",
    scheme: "com.mentra",
    miniappLinkPrefix: "",
    includeFirebase: true,
    googleServicesFile: "./google-services.json",
    googleServicesPlist: "./GoogleService-Info.plist",
    icon: "./assets/app-icons/ic_launcher.png",
    adaptiveIcon: "./assets/app-icons/ic_launcher_foreground.png",
  },
} as const

const variant =
  process.env.EXPO_PUBLIC_DEPLOYMENT_REGION === "china"
    ? VARIANTS.cn
    : resolveAppTrack() === "dev"
    ? VARIANTS.dev
    : VARIANTS.default

/**
 * @param config ExpoConfig coming from the static config app.json if it exists
 *
 * You can read more about Expo's Configuration Resolution Rules here:
 * https://docs.expo.dev/workflow/configuration/#configuration-resolution-rules
 */
module.exports = ({config}: ConfigContext): Partial<ExpoConfig> => {
  // Optional build-variant suffix. Set MENTRAOS_BUILD_NAME=stable to produce
  // a parallel-installable build with package com.mentra.mentra.stable and app
  // label "stable". Leave unset for the normal Mentra build.
  const variantName = process.env.MENTRAOS_BUILD_NAME?.trim() || null
  const isValidVariant = Boolean(variantName && VARIANT_RE.test(variantName))
  if (variantName && !isValidVariant) {
    throw new Error(
      `MENTRAOS_BUILD_NAME="${variantName}" is invalid. Must start with a letter and contain only letters, digits, spaces, or underscores.`,
    )
  }
  const appName = variantName && isValidVariant ? variantName : variant.appName
  // The native projects keep the Mentra App's name, which the build scripts and
  // CI open (ios/Mentra.xcworkspace, scheme Mentra): only the name a person sees
  // follows the app (CFBundleDisplayName, Android's app_name).
  const projectName = variantName && isValidVariant ? variantName : VARIANTS.default.appName
  const androidPackage = resolveAndroidPackageName()
  const iosBundleId = androidPackage

  // Mapbox runtime token (pk.…) — boots the Mapbox Navigation SDK v3 on BOTH
  // platforms now (iOS migrated off Google Nav to match Android). Injected as:
  //   • Android: AndroidManifest meta-data `com.mapbox.token` (read by
  //     NavigationManager.kt → MapboxOptions.accessToken).
  //   • iOS: Info.plist `MBXAccessToken` (read by the Mapbox iOS SDK at boot).
  // Public token, safe to ship; the secret Downloads:Read token (sk.…) is
  // build-time-only and lives in ~/.gradle/gradle.properties (Android) / the
  // CocoaPods netrc (iOS), never here. Fail loudly in CI/EAS, warn in local
  // dev. See issues/mapbox-navigation-migration.md.
  // The China build (cn variant) ships without Mentra Map, so it has no nav
  const isChinaBuild = variant === VARIANTS.cn
  const mapboxAccessToken = process.env.EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN ?? ""
  if (!mapboxAccessToken && !isChinaBuild) {
    const isCiOrEas =
      process.env.CI === "true" ||
      process.env.CI === "1" ||
      process.env.EAS_BUILD === "true" ||
      process.env.NODE_ENV === "production"
    const msg =
      "EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN is not set. Navigation (iOS + Android) will fail at " +
      "runtime — set it in mobile/.env (see mobile/.env.example) before building."
    if (isCiOrEas) {
      throw new Error(msg)
    }
    console.warn(`[mobile/app.config] ${msg}`)
  }

  const buildNumber = getBuildNumber()
  const coreUrl = backendTarget(process.env.EXPO_PUBLIC_CLOUD_CORE_URL)
  // Generated target metadata cannot be inherited from a previous Expo config.
  const {mentraBackendTarget: _previousBackendTarget, ...originalExtra} = config.extra ?? {}
  const packagedExtra = {
    ...originalExtra,
    mentraBackendTarget: {schemaVersion: 1, coreUrl},
    // The Mentra App's own age rating, as App Store Connect shows it. A miniapp rated above it installs or opens
    // only for a person whose declared age is old enough. Change it with the App Store rating.
    MENTRA_APP_AGE_RATING: "12+",
  }

  return withAppLabel(appName)({
    ...config,
    extra: packagedExtra,
    // A CI build (PR or release) carries its per-build values here, never in the JS bundle, so packaging can rewrite
    // them without recompiling (.github/scripts/pr_mobile_config.py). The app reads them only from here; a local
    // developer build has no mentraBuild and keeps its .env values.
    ...(process.env.MENTRA_MOBILE_FINGERPRINT
      ? {
          extra: {
            ...packagedExtra,
            mentraBuild: {
              schemaVersion: 2,
              mobileFingerprint: process.env.MENTRA_MOBILE_FINGERPRINT,
              mobileSourceCommit: process.env.MENTRA_MOBILE_SOURCE_COMMIT,
              // Expo's config serializer transforms nested nulls: an unset value is "" until packaging writes it.
              otaManifestUrl: process.env.MENTRA_OTA_MANIFEST_URL || "",
              identity: process.env.MENTRA_APP_IDENTITY || familyBaseVersion,
              buildInfo: process.env.MENTRA_BUILD_COMMIT
                ? {
                    commit: process.env.MENTRA_BUILD_COMMIT,
                    branch: process.env.MENTRA_BUILD_BRANCH,
                    time: process.env.MENTRA_BUILD_TIME,
                    user: process.env.MENTRA_BUILD_USER,
                  }
                : "",
              buildNumber,
            },
          },
        }
      : {}),
    name: projectName,
    slug: "Mentra",
    // Coordinated prereleases expose their full identity (for example,
    // 3.1.0-beta.57) to shipped JavaScript while stores retain the plain
    // marketing version so the exact tested binary can be promoted.
    version: process.env.MENTRAOS_NATIVE_MARKETING_VERSION || familyBaseVersion,
    scheme: variant.scheme,
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    icon: variant.icon,
    updates: {
      fallbackToCacheTimeout: 0,
    },
    assetBundlePatterns: ["**/*"],
    android: {
      // icon: "./assets/app-icons/ic_launcher.png",
      package: androidPackage,
      // The native window starts in the app's default theme (light), not the
      // OS one; ThemeProvider switches it when the theme setting is dark or
      // system. iOS stays "automatic" so the system option can read the OS.
      userInterfaceStyle: "light",
      // Keep the current BackHandler behavior while API 36 predictive-back
      // flows are validated on device. React Native supports the new dispatcher,
      // so this temporary opt-out can be removed after regression testing.
      predictiveBackGestureEnabled: false,
      ...(variant.googleServicesFile ? {googleServicesFile: variant.googleServicesFile} : {}),
      versionCode: buildNumber,
      adaptiveIcon: {
        foregroundImage: variant.adaptiveIcon,
        // backgroundImage: "./assets/app-icons/ic_launcher.png",
        backgroundColor: "#fff",
      },
      allowBackup: false,
      permissions: [
        "ACCESS_FINE_LOCATION",
        "NEARBY_WIFI_DEVICES",
        "ACCESS_WIFI_STATE",
        "ACCESS_NETWORK_STATE",
        "CHANGE_WIFI_STATE",
        "CHANGE_NETWORK_STATE",
        // Local-network access is implicit through INTERNET while targeting SDK 36.
        // Declare and request ACCESS_LOCAL_NETWORK when moving to target SDK 37+.
      ],
      // The Google Navigation SDK manifest merges in ACCESS_BACKGROUND_LOCATION,
      // but navigation runs in a location foreground service and works with
      // while-in-use permission only. Blocking it avoids the Play Store
      // background-location declaration/video review.
      blockedPermissions: ["android.permission.ACCESS_BACKGROUND_LOCATION"],
      // App Links for the miniapp links come from the @mentra/engine plugin below.
      intentFilters: [],
    },
    ios: {
      icon: variant.icon,
      supportsTablet: false,
      requireFullScreen: true,
      buildNumber: String(buildNumber),
      bundleIdentifier: iosBundleId,
      appleTeamId: "T5XXXL6N36",
      ...(variant.googleServicesPlist ? {googleServicesFile: variant.googleServicesPlist} : {}),
      // Universal Links for the miniapp links come from the @mentra/engine plugin below.
      associatedDomains: [],
      infoPlist: {
        CFBundleDisplayName: appName,
        // Native collection must remain off until the deployment profile has
        // been restored. FirebaseAnalyticsSetup enables it for consumer or
        // explicitly opted-in workspace deployments.
        FIREBASE_ANALYTICS_COLLECTION_ENABLED: false,
        CFBundleURLTypes: [
          {
            CFBundleURLSchemes: [variant.scheme],
          },
          {
            CFBundleURLSchemes: [`msauth.${iosBundleId}`],
          },
        ],
        LSApplicationQueriesSchemes: ["msauthv2", "msauthv3"],
        NSCameraUsageDescription: "This app needs access to your camera to capture images.",
        NSMicrophoneUsageDescription:
          "The Mentra App uses your phone microphone for features such as live captions, translation, notes, and video recording when they use phone audio. You can connect glasses and use other features without allowing microphone access.",
        NSBluetoothAlwaysUsageDescription: "This app needs access to your Bluetooth to connect to your glasses.",
        NSLocationWhenInUseUsageDescription:
          "Mentra uses your location to display nearby points of interest, weather updates, and navigation directions on your smart glasses. For example, when you're walking, the app can show restaurants within 100 meters or provide turn-by-turn directions to your destination on your glasses display.",
        NSBluetoothPeripheralUsageDescription: "This app needs access to your Bluetooth to connect to your glasses.",
        NSCalendarsUsageDescription:
          "Mentra accesses your calendar to display upcoming events and reminders directly on your smart glasses. For example, the app can show 'Meeting with John at 3 PM in Conference Room A' or remind you '15 minutes until dentist appointment' on your glasses display.",
        NSCalendarsFullAccessUsageDescription:
          "Mentra accesses your calendar to display upcoming events and reminders directly on your smart glasses. For example, the app can show 'Meeting with John at 3 PM in Conference Room A' or remind you '15 minutes until dentist appointment' on your glasses display.",
        NSCalendarsWriteOnlyAccessUsageDescription:
          "Mentra uses write-only calendar access to add events requested by miniapps to your calendar.",
        NSCalendarUsageDescription:
          "Mentra accesses your calendar to display upcoming events and reminders directly on your smart glasses. For example, the app can show 'Meeting with John at 3 PM in Conference Room A' or remind you '15 minutes until dentist appointment' on your glasses display.",
        NSPhotoLibraryUsageDescription:
          "This app needs access to your photo library to provide you with photo based information on your glasses.",
        NSPhotoLibraryAddUsageDescription:
          "Allow Mentra to save photos and videos from your glasses to your camera roll.",
        NSUserNotificationUsageDescription:
          "This app needs access to your notifications to provide you with notifications.",
        NSLocalNetworkUsageDescription:
          "Mentra uses your local network to exchange photos, media, and verified software updates with Mentra Live glasses.",
        // Required because miniapps subscribed to `heading_update` cause
        // the host's HeadingService to read the device compass via
        // CoreMotion. iOS hard-crashes any access to motion sensors
        // without this usage string declared.
        NSMotionUsageDescription:
          "Mentra reads your device compass to show heading direction in navigation and similar miniapps on your glasses.",
        NSBonjourServices: ["_mentra-live._tcp", "_http._tcp"],
        NSAppTransportSecurity: {
          NSAllowsLocalNetworking: true,
          NSAllowsArbitraryLoads: true,
          NSExceptionDomains: {
            localhost: {
              NSExceptionAllowsInsecureHTTPLoads: true,
            },
          },
        },
        UIBackgroundModes: ["bluetooth-central", "audio", "location", "processing", "fetch"],
        NSLocationAlwaysAndWhenInUseUsageDescription:
          "Mentra requires background location access to deliver continuous updates for apps like navigation and running, even when the app isn't in the foreground.",
        UIRequiresFullScreen: true,
        // Every orientation, so an unfolded foldable iPhone shows the app full
        // screen in landscape rather than letterboxing a portrait window.
        // plugins/ios-large-screen-rotation.ts keeps phones in portrait.
        UISupportedInterfaceOrientations: [
          "UIInterfaceOrientationPortrait",
          "UIInterfaceOrientationPortraitUpsideDown",
          "UIInterfaceOrientationLandscapeLeft",
          "UIInterfaceOrientationLandscapeRight",
        ],
        BGTaskSchedulerPermittedIdentifiers: ["com.mentra.background-timer"],
        // Mapbox Navigation SDK v3 (iOS) reads its public access token from
        // Info.plist under `MBXAccessToken` at boot. Replaces the old
        // GOOGLE_NAV_API_KEY now that iOS nav is Mapbox (matching Android,
        // which injects the same pk.… token as AndroidManifest meta-data).
        // Public token, safe to ship.
        MBXAccessToken: mapboxAccessToken,
      },
      config: {
        usesNonExemptEncryption: false,
      },
      entitlements: {
        // Preserve the app's default keychain namespace while adding MSAL's
        // shared cache group. Replacing the default group makes existing app
        // credentials unreadable after an upgrade.
        "keychain-access-groups": [
          `$(AppIdentifierPrefix)${iosBundleId}`,
          "$(AppIdentifierPrefix)com.microsoft.adalcache",
        ],
        "com.apple.developer.networking.wifi-info": true,
        "com.apple.developer.networking.HotspotConfiguration": true,
      },
    },
    plugins: [
      // our custom plugins:
      "./plugins/remove-ipad-orientations.js",
      "./plugins/ios-large-screen-rotation.ts",
      // Crust owns the Android dependencies and iOS Mapbox SPM/build-order setup.
      "@mentra/crust",
      "@mentra/acs-meeting",
      // Microsoft's Intune App SDK, when the build sets MENTRA_INTUNE_SDK=1.
      "@mentra/entra-auth",
      // The engine claims the miniapp links (the open link and the package link) as Universal Links and App Links
      // on the directory website's hosts; the rest of that website stays in the browser. The dev app claims them
      // under /dev; the website's apple-app-site-association file lists each app's paths.
      variant.miniappLinkPrefix ? ["@mentra/engine", {miniappLinkPrefix: variant.miniappLinkPrefix}] : "@mentra/engine",
      "./plugins/android.ts",
      // Xcode 26 rejects pod resource-bundle targets still pinned to iOS 11.
      "./plugins/ios-pod-min-deployment-target.ts",
      [
        "./modules/bluetooth-sdk/app.plugin.js",
        {
          node: true,
          // Bluetooth SDK usage analytics are the single source of truth for
          // glasses WAU across every host, the Mentra App included. Cloud V2
          // support profiles are a separate per-account diagnostic and do not
          // replace them. The lane lets PostHog separate store builds from the
          // dev and staging release lanes that share this bundle id.
          analytics: {environment: process.env.EXPO_PUBLIC_BUILD_ENV || "dev"},
        },
      ],
      // "./plugins/withSplashScreen.ts",
      // library plugins:
      "expo-asset",
      "expo-localization",
      "expo-font",
      [
        "expo-media-library",
        {
          photosPermission: "Allow Mentra to save photos from your glasses.",
          savePhotosPermission: "Allow Mentra to save photos from your glasses.",
          // Disabled - we save photos from glasses, we don't need to read EXIF location from user's library
          // Google Play rejects ACCESS_MEDIA_LOCATION for apps without core photo gallery functionality
          isAccessMediaLocationEnabled: false,
        },
      ],
      [
        "expo-splash-screen",
        {
          image: "./assets/logo/logo_light.png",
          resizeMode: "cover",
          imageWidth: 100,
          // No dark variant: the native splash (and Android's starting window
          // when the app resumes) is drawn from the OS theme before any JS
          // runs, but the app's theme is its own setting, light by default.
          // A dark splash in system dark mode flashed dark, then light.
          backgroundColor: "#fff",
        },
      ],
      "expo-router",
      [
        "react-native-permissions",
        {
          iosPermissions: [
            "Camera",
            "Microphone",
            "Calendars",
            "CalendarsWriteOnly",
            "Bluetooth",
            "LocationAccuracy",
            "LocationWhenInUse",
            "LocationAlways",
            "Notifications",
            "PhotoLibrary",
            "PhotoLibraryAddOnly", // For save-only operations (no "select photos" prompt)
          ],
        },
      ],
      [
        "expo-camera",
        {
          cameraPermission: "Allow $(PRODUCT_NAME) to access your camera",
          recordAudioAndroid: true,
        },
      ],
      // "react-native-bottom-tabs",
      [
        "expo-build-properties",
        {
          android: {
            minSdkVersion: 29,
            targetSdkVersion: 36,
            compileSdkVersion: 37, // Expo SDK 58's; targetSdkVersion is what changes runtime behavior
            enableCoreLibraryDesugaring: true,
            // Expo SDK 58's template turns R8 on for release builds. Ours have never been
            // minified; doing so needs keep rules (EventBus subscribers, JNI) and a device pass.
            enableMinifyInReleaseBuilds: false,
          },
          ios: {
            // MSAL's minimum (Expo SDK 58's is 16.4). Intune's SDK needs 18, in the builds that have it.
            deploymentTarget: intuneEnabled() ? intuneSdk.ios.deploymentTarget : "17.0",
            extraPods: [
              {
                name: "FirebaseCore",
                modular_headers: true,
              },
              {
                name: "FirebaseCoreInternal",
                modular_headers: true,
              },
              {
                name: "FirebaseInstallations",
                modular_headers: true,
              },
              {
                name: "GoogleAppMeasurement",
                modular_headers: true,
              },
              {
                name: "GoogleUtilities",
                modular_headers: true,
              },
              {
                name: "nanopb",
                modular_headers: true,
              },
              {
                name: "SDWebImage",
                modular_headers: true,
              },
              {
                name: "SDWebImageSVGCoder",
                modular_headers: true,
              },
            ],
          },
          // buildReactNativeFromSource: true,
          // useHermesV1: true
        },
      ],
      [
        "@sentry/react-native/expo",
        {
          url: "https://sentry.io/",
          project: "mentra-os",
          organization: "mentra-labs",
          experimental_android: {
            enableAndroidGradlePlugin: false,
            autoUploadProguardMapping: true,
            includeProguardMapping: true,
            dexguardEnabled: true,
            uploadNativeSymbols: true,
            autoUploadNativeSymbols: true,
            includeNativeSources: true,
            includeSourceContext: true,
          },
        },
      ],
      "@livekit/react-native-expo-plugin",
      "@config-plugins/react-native-webrtc",
      [
        "expo-location",
        {
          locationAlwaysAndWhenInUsePermission: "Allow Mentra to use your location.",
        },
      ],
      ...(variant.includeFirebase ? ["@react-native-firebase/app"] : []),
      "expo-audio",
      [
        "expo-video",
        {
          supportsBackgroundPlayback: true,
          supportsPictureInPicture: true,
        },
      ],
      "expo-web-browser",
      "expo-image",
    ],
    experiments: {
      tsconfigPaths: true,
      typedRoutes: true,
    },
  } as ExpoConfig)
}
