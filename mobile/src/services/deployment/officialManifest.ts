import Constants from "expo-constants"

import {APP_STORE_REVIEW_URL, APP_STORE_URL, PLAY_STORE_URL} from "@/constants/appConfig"

import {packagedOtaPin} from "./packagedOtaPin"
import {backendTarget} from "../../../scripts/backend-target.cjs"
import type {ConsumerDeployment, DeploymentManifest} from "./types"

/**
 * Mentra's multitenant Microsoft app (`cloud-v2/deploy/azure/hosted-app`): one registration for dev, staging and
 * production. Only this built-in manifest may name the `organizations` authority; a workspace manifest names its
 * own tenant (`validateDeploymentManifest`).
 */
export const MENTRA_MICROSOFT_APP_CLIENT_ID = "384eabaa-1140-4c74-88da-a19c687b152e"

/** Embedded defaults. Expo inlines these environment reads into each build. */
export function createOfficialManifest(): DeploymentManifest {
  return {
    schemaVersion: 1,
    deploymentId: "mentra-official",
    displayName: "Mentra",
    services: {
      coreUrl: backendTarget(process.env.EXPO_PUBLIC_CLOUD_CORE_URL),
      runtimeUrl: process.env.EXPO_PUBLIC_CLOUD_RUNTIME_URL?.trim() || "https://runtime.dev.us-west-2.mentraglass.com",
    },
    auth: [
      {mode: "mentra-account"},
      {
        mode: "microsoft-entra",
        authorityUrl: "https://login.microsoftonline.com/organizations",
        clientId: MENTRA_MICROSOFT_APP_CLIENT_ID,
        sessionScopes: [`api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`],
        // Granted at connect: a company account joins and calls in Teams as its own Teams user, through Runtime.
        teamsScopes: [
          "https://auth.msft.communication.azure.com/Teams.ManageCalls",
          "https://auth.msft.communication.azure.com/Teams.ManageChats",
        ],
        // Granted at connect: colleagues, their job titles and presence, for `session.contacts`.
        directoryScopes: [
          "https://graph.microsoft.com/User.Read",
          "https://graph.microsoft.com/User.Read.All",
          "https://graph.microsoft.com/People.Read",
          "https://graph.microsoft.com/Presence.Read.All",
        ],
      },
    ],
    artifacts: {
      mentraLiveOtaManifestUrl: packagedOtaPin(
        Constants.expoConfig?.extra,
        process.env.EXPO_PUBLIC_ASG_OTA_VERSION_URL,
      ),
      sttModelBaseUrl: null,
      ttsModelBaseUrl: null,
      firstPartyMiniappsUrl: process.env.EXPO_PUBLIC_MINIAPPS_URL?.trim() || "https://miniapps.dev.mentraglass.com/",
      directoryUrl: process.env.EXPO_PUBLIC_DIRECTORY_URL?.trim() || "https://api.apps.dev.mentraglass.com/",
    },
    appUpdates: {
      mode: "store",
      storeUrls: {android: PLAY_STORE_URL, ios: APP_STORE_URL},
      reviewUrls: {android: PLAY_STORE_URL, ios: APP_STORE_REVIEW_URL},
    },
    content: {
      wallpaperUrls: [
        "https://mentra-wallpapers.mentraglass.com/landscape1.jpeg",
        "https://mentra-wallpapers.mentraglass.com/landscape2.jpeg",
        "https://mentra-wallpapers.mentraglass.com/landscape3.jpeg",
        "https://mentra-wallpapers.mentraglass.com/trees.jpg",
        "https://mentra-wallpapers.mentraglass.com/clouds.jpeg",
        "https://mentra-wallpapers.mentraglass.com/firewatch.jpg",
      ],
    },
    links: {
      privacyPolicyUrl: "https://mentraglass.com/privacy-policy",
      termsOfServiceUrl: "https://mentraglass.com/terms-of-service",
      documentationUrl: "https://docs.mentraglass.com",
      supportUrl: null,
    },
    systemMiniapps: {approvedPackageNamesOverride: null},
    // Core lists Mentra's defaults (defaultMiniapps.ts).
    miniapps: {managed: [], defaults: [], configuration: {}},
    glasses: {allowedModelsOverride: null},
    features: {
      runtimeRealtimeSession: true,
      managedStreams: true,
      nativeMeetings: true,
      cloudSpeech: true,
      onDeviceSpeech: true,
      navigation: process.env.EXPO_PUBLIC_DEPLOYMENT_REGION !== "china",
    },
    telemetry: true,
  }
}

export function createConsumerDeployment(): ConsumerDeployment {
  return {kind: "consumer", source: "embedded", manifest: createOfficialManifest()}
}
