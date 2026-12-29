@description('Azure region for the Core, Runtime, and database.')
param location string = resourceGroup().location

@description('Installer ownership and operator-supplied resource tags.')
param resourceTags object = {}

@description('Built Mentra Cloud image, including registry host and immutable digest.')
param cloudImage string

@description('Existing Azure Container Registry created by bootstrap.bicep.')
param registryName string

@description('Existing Key Vault created by bootstrap.bicep. It holds refresh-token-pepper, the mentra- and miniapp- JWT key pairs, oidc-cookie-keys and oidc-admin-portal-client-secret (Core\'s sign-in server), entra-core-certificate (the Core API app\'s certificate credential, its private key and certificate in PEM, with which Core\'s sign-in server signs people in through Entra) and, when Graph meeting creation is enabled, teams-graph-certificate-<teamsGraphClientId> (the Graph app\'s certificate credential) and teams-meeting-receipt-key. No client secret is used anywhere.')
param keyVaultName string

param tenantId string
param coreApiClientId string
param mobileClientId string

@description('Comma-separated administrator emails for existing Core admin authorization. For an org API key, allowlist api-key@<keyId>.local. This is not a bearer credential.')
param coreAdminEmails string = ''

@description('Comma-separated email domains whose verified addresses are Organization Admins, as coreAdminEmails lists single addresses.')
param coreAdminEmailDomains string = ''

@description('Email domains the customer\'s Entra directory issues, each subdomain listed separately: lowercase, no trailing dot, no Mentra domain. Core treats an Entra email as verified only in these domains.')
param verifiedEmailDomains array = []

@description('Admin portal sign-in with the customer\'s Entra directory, through Core\'s sign-in server on Core\'s host. Requires the Key Vault secrets entra-core-certificate (the Core API app\'s certificate credential), oidc-cookie-keys and oidc-admin-portal-client-secret, granted to Core by access.bicep with the same setting. When false, Core serves the admin portal but its sign-in is not configured.')
param adminPortalSignIn bool = false

@description('Durable Core attachment storage account. The default is stable for this resource group.')
param reportStorageAccountName string = 'mentra${uniqueString(subscription().id, resourceGroup().id)}'

@description('Optional canonical workspace hostname. DNS must point directly to the Container App before enabling it.')
param workspaceHostname string = ''

@description('Managed certificate resource name for the canonical hostname. Use a new name when changing hostnames so the previous certificate can remain bound.')
param workspaceCertificateName string = '${runtimeName}-workspace'

@description('Existing hostname bindings to retain during a migration. Each entry has hostname and certificateName; the managed certificate must already exist in this Container Apps environment.')
param additionalWorkspaceDomains array = []

@description('Oldest Mentra App version allowed to use this deployment (SemVer).')
param clientMinVersion string = '0.0.0'

@description('Mentra App version recommended by this deployment (SemVer). Must be >= clientMinVersion; empty defaults to clientMinVersion. deploy.sh rejects a lower value because the Mentra App evaluates the recommended floor first.')
param clientRecommendedVersion string = ''

param deploymentId string = 'mentra-enterprise-reference'
param displayName string = 'Mentra Enterprise Demo'
param environmentName string = 'cae-mentra-enterprise-reference'
@description('Network from network.bicep whose apps subnet holds the environment. Empty keeps the environment outside any network. Changing it means creating the environment again.')
param virtualNetworkName string = ''
param runtimeName string = 'ca-mentra-enterprise-reference'
param coreName string = 'ca-mentra-ent-ref-core'
@description('Existing per-app identities created by bootstrap.bicep. Each pulls the image and reads only its own secrets.')
param coreIdentityName string = 'id-mentra-enterprise-reference-core'
param runtimeIdentityName string = 'id-mentra-enterprise-reference-runtime'
param portalIdentityName string = 'id-mentra-enterprise-reference-portal'
param fleetIdentityName string = 'id-mentra-enterprise-reference-fleet'

@description('Mentra Portal (the workspace portal, with Fleet Management and the organization view) and MFM (Mentra Fleet Management), beside Core. MFM keeps its data in its own database, whose connection string is the Key Vault secret fleet-mongo-url, and is reachable only from inside the environment: Core forwards phones\' reports and the portal\'s requests to it. Requires portalImage, fleetImage and the Key Vault secrets fleet-forwarding-secret, fleet-forwarding-secrets, fleet-service-secret and core-service-secrets (and, with adminPortalSignIn, oidc-workspace-portal-client-secret), granted by access.bicep with the same setting.')
param fleet bool = false
@description('Mentra Portal\'s image in this deployment\'s registry, pinned by digest, for fleet.')
param portalImage string = ''
@description('MFM\'s image in this deployment\'s registry, pinned by digest, for fleet.')
param fleetImage string = ''
param portalName string = 'ca-mentra-ent-ref-portal'
@description('Optional hostname for Mentra Portal, such as portal.example.com. Its CNAME must point to the portal app and its asuid TXT hold the environment\'s verification ID before it is set; empty serves the portal on its Azure address.')
param portalHostname string = ''
@description('Managed certificate resource name for portalHostname. Use a new name when changing the hostname.')
param portalCertificateName string = '${portalName}-hostname'
param fleetName string = 'ca-mentra-ent-ref-fleet'
param fleetWorkerName string = 'ca-mentra-ent-ref-fleet-wk'
@description('MFM keeps every raw record for the account\'s life in the archive, the container fleet-archive of this storage account, which bootstrap.bicep creates with fleetArchive and in which only MFM\'s identity may write. False keeps no archive: a raw record leaves MFM\'s database once aggregated and 15 days old.')
param fleetArchive bool = true
param fleetArchiveStorageAccountName string = 'mfm${uniqueString(subscription().id, resourceGroup().id)}'
param communicationName string = take('mentra-${uniqueString(subscription().id, resourceGroup().id)}', 63)
@description('ACS data location approved by the customer, for example United States or Europe.')
param communicationDataLocation string = 'United States'
@description('Microsoft Graph tenant for meeting creation. Employee organizers must belong to this tenant.')
param teamsGraphTenantId string = tenantId
@description('Graph application with OnlineMeetings.ReadWrite.All and a Teams application access policy. Its certificate credential is the Key Vault secret teams-graph-certificate-<this ID>, so a new app ID and its certificate take effect together; meeting receipts are signed with teams-meeting-receipt-key.')
param teamsGraphClientId string = ''
@description('Licensed organizer object ID used when the caller has no eligible Teams identity.')
param teamsGraphOrganizerId string = ''
param approvedSystemMiniapps array = ['com.mentra.settings']
@description('Customer-managed userland miniapp entries: packageName, version, bundleUrl, and sha256.')
param managedMiniapps array = []
@description('Non-secret configuration exposed to opted-in miniapps: an object keyed by package name whose values are objects of string entries (keys ^[A-Za-z][A-Za-z0-9._-]{0,63}$, values <= 2048 bytes, <= 32 entries and <= 16 KiB per package). Bicep does not enforce these Mentra App limits; deploy.sh validates them before deployment.')
param miniappConfiguration object = {}
@description('Customer variants of managed miniapps: an object keyed by the source package name (com.mentra.call), each value {packageName, backendUrl}. Runtime stamps the pair into the served bundle and its manifest entry; the miniapp backend reads the same pair as PACKAGE_NAME and PUBLIC_BASE_URL. Empty serves Mentra\'s bundles unchanged.')
param miniappVariants object = {}
@description('Container directory holding managed miniapp ZIPs. Empty delegates these routes to customer ingress.')
param managedMiniappDirectory string = '/app/cloud-v2/deploy/azure/enterprise-reference/miniapps'
param allowedGlassesModels array = ['mentra-live']
param telemetryEnabled bool = false

@description('Reference demo only, not offered by the installer: Runtime also runs cloud speech-to-text (Soniox), text-to-speech (ElevenLabs) and glasses photos, with Redis as a sidecar. The Key Vault secrets soniox-api-key and elevenlabs-api-key, and the Runtime identity\'s read access to them, are set up by hand.')
param cloudSpeechAndPhotos bool = false
@description('Digest-pinned Redis image in this deployment\'s registry, for cloudSpeechAndPhotos.')
param redisImage string = ''
@description('Reference demo only, not offered by the installer: phones download the on-device speech models from their public hosts (GitHub) and transcribe on the phone, so miniapps that prefer on-device speech stay off cloud speech. Customer stacks keep it false: customer-hosted models are not implemented.')
param onDeviceSpeech bool = false

@description('Organization privacy-policy URL. Empty serves the image-bundled same-origin document.')
param privacyPolicyUrl string = ''
@description('Organization terms URL. Empty serves the image-bundled same-origin document.')
param termsOfServiceUrl string = ''
param documentationUrl string = ''
param supportUrl string = ''

var loginEndpoint = az.environment().authentication.loginEndpoint
var effectiveClientRecommendedVersion = empty(clientRecommendedVersion) ? clientMinVersion : clientRecommendedVersion
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}

resource coreIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: coreIdentityName
}

resource runtimeIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: runtimeIdentityName
}

resource portalIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: portalIdentityName
}

resource fleetIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: fleetIdentityName
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}


// Container Apps read the latest version of each secret with their own
// identity; nothing secret passes through deployment parameters. That includes
// Core's database: the company's own MongoDB replica set (MongoDB Atlas on Azure
// is the recommended one), whose connection string setup stores in Key Vault as
// mongo-url. This template creates no database.
var vaultUri = vault.properties.vaultUri

resource communication 'Microsoft.Communication/communicationServices@2023-04-01' = {
  name: communicationName
  location: 'global'
  tags: resourceTags
  properties: { dataLocation: communicationDataLocation }
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: environmentName
  location: location
  tags: resourceTags
  // Named rather than left to Azure's default, since the environment type
  // decides how its subnet is set up. Inside the network, Core reaches its
  // database through the private endpoint; the apps stay public.
  properties: union({
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
  }, empty(virtualNetworkName) ? {} : {
    vnetConfiguration: {
      infrastructureSubnetId: resourceId('Microsoft.Network/virtualNetworks/subnets', virtualNetworkName, 'apps')
      internal: false
    }
  })
}

resource workspaceCertificate 'Microsoft.App/managedEnvironments/managedCertificates@2024-03-01' = if (!empty(workspaceHostname)) {
  parent: environment
  name: workspaceCertificateName
  location: location
  properties: {
    subjectName: workspaceHostname
    domainControlValidation: 'CNAME'
  }
}

resource portalCertificate 'Microsoft.App/managedEnvironments/managedCertificates@2024-03-01' = if (fleet && !empty(portalHostname)) {
  parent: environment
  name: portalCertificateName
  location: location
  properties: {
    subjectName: portalHostname
    domainControlValidation: 'CNAME'
  }
}

// Reuse Core's filesystem storage provider on a durable Azure Files mount.
// No attachment bytes or storage keys are exposed by the workspace manifest.
resource reportStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: reportStorageAccountName
  location: location
  tags: resourceTags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    // The Container Apps AzureFile mount authenticates with an account key.
    allowSharedKeyAccess: true
  }
}

resource reportFileService 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' = {
  parent: reportStorage
  name: 'default'
  properties: {
    shareDeleteRetentionPolicy: { enabled: true, days: 7 }
  }
}

resource reportFiles 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = {
  parent: reportFileService
  name: 'core-attachments'
  properties: { shareQuota: 100, enabledProtocols: 'SMB' }
}

resource reportMount 'Microsoft.App/managedEnvironments/storages@2024-03-01' = {
  parent: environment
  name: 'core-attachments'
  properties: {
    azureFile: {
      accountName: reportStorage.name
      accountKey: reportStorage.listKeys().keys[0].value
      shareName: reportFiles.name
      accessMode: 'ReadWrite'
    }
  }
}

var generatedRuntimeHostname = '${runtimeName}.${environment.properties.defaultDomain}'
var generatedCoreHostname = '${coreName}.${environment.properties.defaultDomain}'
var workspaceOrigin = 'https://${empty(workspaceHostname) ? generatedRuntimeHostname : workspaceHostname}'
var coreOrigin = 'https://${generatedCoreHostname}'
var portalOrigin = 'https://${empty(portalHostname) ? '${portalName}.${environment.properties.defaultDomain}' : portalHostname}'
// MFM's ingress is internal: only apps in this environment reach it.
var fleetOrigin = 'https://${fleetName}.internal.${environment.properties.defaultDomain}'
// The workforce directory. The Mentra App signs in through the Mobile client;
// the admin portal, served by Core on its own host, signs in through the Core
// API app itself, so both tokens carry the same audience and the same oid.
var oidcProviders = [
  union({
    id: 'workforce'
    protocol: 'oidc'
    providerKind: 'microsoft-entra'
    tenantId: deploymentId
    issuer: '${loginEndpoint}${tenantId}/v2.0'
    jwksUrl: '${loginEndpoint}${tenantId}/discovery/v2.0/keys'
    audience: coreApiClientId
    subjectClaim: 'oid'
    directoryTenantClaim: 'tid'
    expectedDirectoryTenantId: tenantId
    requiredScopes: ['mentra.session']
    allowedClientIds: [mobileClientId]
    verifiedEmailDomains: verifiedEmailDomains
  }, adminPortalSignIn ? {
    browser: {
      clientId: coreApiClientId
      clientCertificateEnv: 'ENTRA_BROWSER_CLIENT_CERTIFICATE'
      scopes: ['openid', 'email', 'profile']
      emailClaim: 'email'
      displayName: displayName
    }
  } : {})
]
// The admin portal is a client of Core's sign-in server on a Private Cloud, and
// with Fleet so is Mentra Portal, on its own host.
var oidcClients = concat([
  {
    clientId: 'admin-portal'
    kind: 'admin_portal'
    secretEnv: 'CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET'
    redirectUris: ['${coreOrigin}/api/admin/auth/callback']
  }
], fleet ? [
  {
    clientId: 'mentra-portal'
    kind: 'workspace_portal'
    secretEnv: 'CLOUD_CORE_OIDC_WORKSPACE_PORTAL_CLIENT_SECRET'
    redirectUris: ['${portalOrigin}/api/portal/auth/callback']
  }
] : [])
var resolvedManagedMiniapps = map(managedMiniapps, app => {
      packageName: app.packageName
      version: app.version
      bundleUrl: contains(app, 'bundlePath') ? '${workspaceOrigin}${app.bundlePath}' : app.bundleUrl
      sha256: app.sha256
    })
var deploymentManifest = {
  schemaVersion: 1
  deploymentId: deploymentId
  displayName: displayName
  branding: {
    logoUrls: {
      light: '${workspaceOrigin}/branding/logo-light.png'
      dark: '${workspaceOrigin}/branding/logo-dark.png'
    }
  }
  services: {
    coreUrl: coreOrigin
    runtimeUrl: workspaceOrigin
  }
  auth: {
    mode: 'microsoft-entra'
    authorityUrl: '${loginEndpoint}${tenantId}'
    clientId: mobileClientId
    sessionScopes: ['api://${coreApiClientId}/mentra.session']
    teamsScopes: [
      'https://auth.msft.communication.azure.com/Teams.ManageCalls'
      'https://auth.msft.communication.azure.com/Teams.ManageChats'
    ]
  }
  artifacts: {
    mentraLiveOtaManifestUrl: null
    sttModelBaseUrl: null
    ttsModelBaseUrl: null
  }
  appUpdates: {
    mode: 'managed'
    storeUrls: { android: null, ios: null }
    reviewUrls: { android: null, ios: null }
  }
  content: { wallpaperUrls: [] }
  links: {
    privacyPolicyUrl: empty(privacyPolicyUrl) ? '${workspaceOrigin}/legal/privacy' : privacyPolicyUrl
    termsOfServiceUrl: empty(termsOfServiceUrl) ? '${workspaceOrigin}/legal/terms' : termsOfServiceUrl
    documentationUrl: empty(documentationUrl) ? null : documentationUrl
    supportUrl: empty(supportUrl) ? null : supportUrl
  }
  systemMiniapps: { approvedPackageNamesOverride: approvedSystemMiniapps }
  miniapps: {
    managed: resolvedManagedMiniapps
    configuration: miniappConfiguration
  }
  glasses: { allowedModelsOverride: allowedGlassesModels }
  // Runtime requires these to match its services: realtime-audio turns on the
  // realtime session and cloud speech, and camera turns on managed streams.
  features: {
    runtimeRealtimeSession: cloudSpeechAndPhotos
    managedStreams: cloudSpeechAndPhotos
    nativeMeetings: true
    cloudSpeech: cloudSpeechAndPhotos
    onDeviceSpeech: onDeviceSpeech
    navigation: false
  }
  telemetry: telemetryEnabled
}

var speechAndPhotosEnv = cloudSpeechAndPhotos ? [
  { name: 'SONIOX_API_KEY', secretRef: 'soniox-api-key' }
  { name: 'ELEVENLABS_API_KEY', secretRef: 'elevenlabs-api-key' }
  { name: 'AUDIO_PROVIDER', value: 'soniox' }
  // Photos are stored on the replica and served from /api/camera/blob.
  { name: 'STORAGE_PROVIDER', value: 'local' }
  { name: 'REDIS_URL', value: 'redis://127.0.0.1:6379' }
  // Container Apps ingress carries no UDP, so the phone streams audio over the realtime WebSocket.
  { name: 'AUDIO_UDP_AUTO_DETECT_LAN', value: 'false' }
  { name: 'AUDIO_WORKERS', value: '1' }
] : []
var redisSidecar = cloudSpeechAndPhotos ? [
  {
    name: 'redis'
    image: redisImage
    // Sessions, audio and pending photos are transient; a failed snapshot must not stop writes.
    args: ['--appendonly', 'no', '--stop-writes-on-bgsave-error', 'no']
    resources: { cpu: json('0.25'), memory: '0.5Gi' }
  }
] : []

resource core 'Microsoft.App/containerApps@2024-03-01' = {
  name: coreName
  location: location
  tags: resourceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${coreIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3000
        transport: 'auto'
        allowInsecure: false
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: coreIdentity.id
        }
      ]
      secrets: concat([
        { name: 'mongo-url', keyVaultUrl: '${vaultUri}secrets/mongo-url', identity: coreIdentity.id }
        { name: 'refresh-token-pepper', keyVaultUrl: '${vaultUri}secrets/refresh-token-pepper', identity: coreIdentity.id }
        { name: 'mentra-jwt-private-key', keyVaultUrl: '${vaultUri}secrets/mentra-jwt-private-key', identity: coreIdentity.id }
        { name: 'mentra-jwt-public-key', keyVaultUrl: '${vaultUri}secrets/mentra-jwt-public-key', identity: coreIdentity.id }
        { name: 'miniapp-jwt-private-key', keyVaultUrl: '${vaultUri}secrets/miniapp-jwt-private-key', identity: coreIdentity.id }
        { name: 'miniapp-jwt-public-key', keyVaultUrl: '${vaultUri}secrets/miniapp-jwt-public-key', identity: coreIdentity.id }
      ], adminPortalSignIn ? [
        { name: 'entra-core-certificate', keyVaultUrl: '${vaultUri}secrets/entra-core-certificate', identity: coreIdentity.id }
        { name: 'oidc-cookie-keys', keyVaultUrl: '${vaultUri}secrets/oidc-cookie-keys', identity: coreIdentity.id }
        { name: 'oidc-admin-portal-client-secret', keyVaultUrl: '${vaultUri}secrets/oidc-admin-portal-client-secret', identity: coreIdentity.id }
      ] : [], fleet ? [
        { name: 'fleet-forwarding-secret', keyVaultUrl: '${vaultUri}secrets/fleet-forwarding-secret', identity: coreIdentity.id }
        { name: 'core-service-secrets', keyVaultUrl: '${vaultUri}secrets/core-service-secrets', identity: coreIdentity.id }
      ] : [], fleet && adminPortalSignIn ? [
        { name: 'oidc-workspace-portal-client-secret', keyVaultUrl: '${vaultUri}secrets/oidc-workspace-portal-client-secret', identity: coreIdentity.id }
      ] : [])
    }
    template: {
      containers: [
        {
          name: 'core'
          image: cloudImage
          command: ['bun', 'packages/core/src/index.ts']
          env: concat([
            { name: 'PORT', value: '3000' }
            { name: 'MONGO_URL', secretRef: 'mongo-url' }
            { name: 'REFRESH_TOKEN_PEPPER', secretRef: 'refresh-token-pepper' }
            { name: 'MENTRA_JWT_PRIVATE_KEY', secretRef: 'mentra-jwt-private-key' }
            { name: 'MENTRA_JWT_PUBLIC_KEY', secretRef: 'mentra-jwt-public-key' }
            { name: 'MENTRA_MINIAPP_JWT_PRIVATE_KEY', secretRef: 'miniapp-jwt-private-key' }
            { name: 'MENTRA_MINIAPP_JWT_PUBLIC_KEY', secretRef: 'miniapp-jwt-public-key' }
            { name: 'CLOUD_CORE_ISSUER', value: coreOrigin }
            { name: 'CLOUD_CORE_ADMIN_EMAILS', value: coreAdminEmails }
            { name: 'CLOUD_CORE_ADMIN_EMAIL_DOMAINS', value: coreAdminEmailDomains }
            { name: 'CLOUD_STORAGE_PROVIDER', value: 'local' }
            { name: 'CLOUD_STORAGE_LOCAL_DIR', value: '/mnt/core-attachments' }
            { name: 'CLOUD_CORE_OIDC_PROVIDERS', value: string(oidcProviders) }
            // The admin portal is the image's built portal, served by Core on
            // Core's host, and signs in through Core's sign-in server there.
            { name: 'CLOUD_CORE_ADMIN_PORTAL_URL', value: coreOrigin }
            { name: 'CLOUD_CORE_ADMIN_STATIC_DIR', value: '/app/admin-dist' }
            { name: 'LOG_STDOUT_JSON', value: 'true' }
            { name: 'SERVICE_NAME', value: 'core-enterprise-reference' }
          ], adminPortalSignIn ? [
            // Core's sign-in server, on Core's host; Entra returns people to
            // <core>/interaction/callback/workforce.
            { name: 'ENTRA_BROWSER_CLIENT_CERTIFICATE', secretRef: 'entra-core-certificate' }
            { name: 'CLOUD_CORE_OIDC_ISSUER', value: coreOrigin }
            { name: 'CLOUD_CORE_OIDC_COOKIE_KEYS', secretRef: 'oidc-cookie-keys' }
            { name: 'CLOUD_CORE_OIDC_CLIENTS', value: string(oidcClients) }
            { name: 'CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET', secretRef: 'oidc-admin-portal-client-secret' }
          ] : [], fleet ? [
            // Fleet installed: Core forwards phones' reports and Fleet's
            // screens to this stack's own MFM, and nowhere else.
            { name: 'CLOUD_CORE_ENABLED_FEATURES', value: 'fleet.managed' }
            { name: 'CLOUD_CORE_FLEET_URL', value: fleetOrigin }
            { name: 'CLOUD_CORE_FLEET_SECRET', secretRef: 'fleet-forwarding-secret' }
            { name: 'CLOUD_CORE_SERVICE_SECRETS', secretRef: 'core-service-secrets' }
            // The Overview's membership history reaches 114 days back.
            { name: 'CLOUD_CORE_FLEET_HISTORY_MAX_DAYS', value: '120' }
            { name: 'CLOUD_CORE_ENTERPRISE_PORTAL_URL', value: portalOrigin }
          ] : [], fleet && adminPortalSignIn ? [
            { name: 'CLOUD_CORE_OIDC_WORKSPACE_PORTAL_CLIENT_SECRET', secretRef: 'oidc-workspace-portal-client-secret' }
          ] : [])
          resources: { cpu: json('0.5'), memory: '1Gi' }
          volumeMounts: [{ volumeName: 'core-attachments', mountPath: '/mnt/core-attachments' }]
          probes: [
            { type: 'Startup', httpGet: { path: '/healthz', port: 3000 }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 60 }
            { type: 'Liveness', httpGet: { path: '/healthz', port: 3000 }, initialDelaySeconds: 20, periodSeconds: 10 }
            { type: 'Readiness', httpGet: { path: '/ready', port: 3000 }, initialDelaySeconds: 10, periodSeconds: 5 }
          ]
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
      volumes: [{ name: 'core-attachments', storageType: 'AzureFile', storageName: reportMount.name }]
    }
  }
}

var additionalWorkspaceBindings = [for domain in additionalWorkspaceDomains: {
  name: domain.hostname
  bindingType: 'SniEnabled'
  certificateId: resourceId('Microsoft.App/managedEnvironments/managedCertificates', environmentName, domain.certificateName)
}]
var workspaceAliasOrigins = [for domain in additionalWorkspaceDomains: 'https://${domain.hostname}']

resource runtime 'Microsoft.App/containerApps@2024-03-01' = {
  name: runtimeName
  location: location
  tags: resourceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${runtimeIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3001
        transport: 'auto'
        allowInsecure: false
        customDomains: concat(empty(workspaceHostname)
          ? []
          : [
              {
                name: workspaceHostname
                bindingType: 'SniEnabled'
                certificateId: workspaceCertificate.id
              }
            ], additionalWorkspaceBindings)
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: runtimeIdentity.id
        }
      ]
      secrets: concat([
        { name: 'acs-connection-string', value: communication.listKeys().primaryConnectionString }
      ], empty(teamsGraphClientId) ? [] : [
        { name: 'teams-graph-certificate', keyVaultUrl: '${vaultUri}secrets/teams-graph-certificate-${teamsGraphClientId}', identity: runtimeIdentity.id }
        { name: 'teams-meeting-receipt-key', keyVaultUrl: '${vaultUri}secrets/teams-meeting-receipt-key', identity: runtimeIdentity.id }
      ], cloudSpeechAndPhotos ? [
        { name: 'soniox-api-key', keyVaultUrl: '${vaultUri}secrets/soniox-api-key', identity: runtimeIdentity.id }
        { name: 'elevenlabs-api-key', keyVaultUrl: '${vaultUri}secrets/elevenlabs-api-key', identity: runtimeIdentity.id }
      ] : [])
    }
    template: {
      containers: concat([
        {
          name: 'runtime'
          image: cloudImage
          command: ['bun', 'packages/runtime/src/index.ts']
          env: concat([
            { name: 'PORT', value: '3001' }
            { name: 'RUNTIME_SERVICES', value: cloudSpeechAndPhotos ? 'meetings,realtime-audio,tts,camera' : 'meetings' }
            { name: 'MEETING_PROVIDERS', value: 'acs-teams' }
            { name: 'CLOUD_CLIENT_MIN_VERSION', value: clientMinVersion }
            { name: 'CLOUD_CLIENT_RECOMMENDED_VERSION', value: effectiveClientRecommendedVersion }
            {
              name: 'DEPLOYMENT_MANIFEST_JSON'
              value: string(deploymentManifest)
            }
            { name: 'DEPLOYMENT_WORKSPACE_ALIASES', value: string(workspaceAliasOrigins) }
            { name: 'DEPLOYMENT_PRIVACY_PATH', value: '/app/cloud-v2/deploy/azure/enterprise-reference/privacy.html' }
            { name: 'DEPLOYMENT_TERMS_PATH', value: '/app/cloud-v2/deploy/azure/enterprise-reference/terms.html' }
            {
              name: 'DEPLOYMENT_LOGO_LIGHT_PATH'
              value: '/app/cloud-v2/deploy/azure/enterprise-reference/assets/logo-light.png'
            }
            {
              name: 'DEPLOYMENT_LOGO_DARK_PATH'
              value: '/app/cloud-v2/deploy/azure/enterprise-reference/assets/logo-dark.png'
            }
            {
              name: 'DEPLOYMENT_MANAGED_MINIAPP_DIR'
              value: managedMiniappDirectory
            }
            // Runtime stamps each pair into its managed bundle and the manifest entry it serves.
            { name: 'DEPLOYMENT_MINIAPP_VARIANTS', value: empty(miniappVariants) ? '' : string(miniappVariants) }
            { name: 'CLOUD_RUNTIME_AUTH_AUDIENCE', value: 'cloud-runtime' }
            {
              name: 'CLOUD_RUNTIME_AUTH_ISSUERS'
              value: '[{"issuer":"${coreOrigin}","jwksUrl":"${coreOrigin}/.well-known/jwks.json","userIdClaim":"sub","tenantIdClaim":"tenant_id","algorithms":["EdDSA"]}]'
            }
            { name: 'ENTRA_TENANT_ID', value: tenantId }
            { name: 'ENTRA_CLIENT_ID', value: mobileClientId }
            { name: 'ACS_CONNECTION_STRING', secretRef: 'acs-connection-string' }
            { name: 'TEAMS_GRAPH_TENANT_ID', value: teamsGraphTenantId }
            { name: 'TEAMS_GRAPH_CLIENT_ID', value: teamsGraphClientId }
            { name: 'TEAMS_GRAPH_ORGANIZER_ID', value: teamsGraphOrganizerId }
            union({ name: 'TEAMS_GRAPH_CLIENT_CERTIFICATE' }, empty(teamsGraphClientId) ? { value: '' } : { secretRef: 'teams-graph-certificate' })
            union({ name: 'TEAMS_MEETING_RECEIPT_KEY' }, empty(teamsGraphClientId) ? { value: '' } : { secretRef: 'teams-meeting-receipt-key' })
            { name: 'LOG_STDOUT_JSON', value: 'true' }
            { name: 'SERVICE_NAME', value: 'runtime-enterprise-reference' }
          ], speechAndPhotosEnv)
          // With the Redis sidecar the app totals 1 CPU and 2 GiB, a valid Container Apps size.
          resources: cloudSpeechAndPhotos ? { cpu: json('0.75'), memory: '1.5Gi' } : { cpu: json('0.5'), memory: '1Gi' }
          probes: [
            { type: 'Liveness', httpGet: { path: '/healthz', port: 3001 }, initialDelaySeconds: 10, periodSeconds: 10 }
            { type: 'Readiness', httpGet: { path: '/ready', port: 3001 }, initialDelaySeconds: 5, periodSeconds: 5 }
          ]
        }
      ], redisSidecar)
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

// Mentra Portal: the workspace portal's site, which relays /api/* to Core.
resource portal 'Microsoft.App/containerApps@2024-03-01' = if (fleet) {
  name: portalName
  location: location
  tags: resourceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${portalIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 5175
        transport: 'auto'
        allowInsecure: false
        customDomains: empty(portalHostname) ? [] : [
          {
            name: portalHostname
            bindingType: 'SniEnabled'
            certificateId: portalCertificate.id
          }
        ]
      }
      registries: [{ server: registry.properties.loginServer, identity: portalIdentity.id }]
    }
    template: {
      containers: [
        {
          name: 'portal'
          image: portalImage
          env: [
            { name: 'CORE_URL', value: coreOrigin }
          ]
          resources: { cpu: json('0.25'), memory: '0.5Gi' }
          probes: [
            { type: 'Liveness', httpGet: { path: '/_portal/health', port: 5175 }, initialDelaySeconds: 5, periodSeconds: 10 }
            { type: 'Readiness', httpGet: { path: '/_portal/health', port: 5175 }, initialDelaySeconds: 5, periodSeconds: 5 }
          ]
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

// MFM runs as two apps from one image and settings, as on Mentra's own
// environments: the web role serves Core's forwarded requests with every
// background job off, the worker role runs aggregation, the overview, Core's
// change feed and expiry, and serves nothing. With fleetArchive, the worker
// keeps every raw record in the stack's own storage account, through MFM's
// identity; without it, a record leaves MFM's database once aggregated and
// past the replay window.
var fleetSecrets = [
  { name: 'mongo-url', keyVaultUrl: '${vaultUri}secrets/fleet-mongo-url', identity: fleetIdentity.id }
  { name: 'forwarding-secrets', keyVaultUrl: '${vaultUri}secrets/fleet-forwarding-secrets', identity: fleetIdentity.id }
  { name: 'service-secret', keyVaultUrl: '${vaultUri}secrets/fleet-service-secret', identity: fleetIdentity.id }
]
var fleetEnv = concat([
  { name: 'MONGO_URL', secretRef: 'mongo-url' }
  { name: 'MFM_CORE_FORWARDING_SECRETS', secretRef: 'forwarding-secrets' }
  { name: 'MFM_CORE_URL', value: coreOrigin }
  { name: 'MFM_CORE_SERVICE_SECRET', secretRef: 'service-secret' }
  { name: 'LOG_STDOUT_JSON', value: 'true' }
], fleet && fleetArchive ? [
  // Signed in as MFM's own identity; the account takes no keys.
  { name: 'MFM_ARCHIVE_AZURE_CONTAINER_URL', value: 'https://${fleetArchiveStorageAccountName}.blob.${az.environment().suffixes.storage}/fleet-archive' }
  { name: 'MFM_ARCHIVE_AZURE_CLIENT_ID', value: fleetIdentity.properties.clientId }
] : [])

resource fleetWeb 'Microsoft.App/containerApps@2024-03-01' = if (fleet) {
  name: fleetName
  location: location
  tags: resourceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${fleetIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: false
        targetPort: 3004
        transport: 'auto'
        allowInsecure: false
      }
      registries: [{ server: registry.properties.loginServer, identity: fleetIdentity.id }]
      secrets: fleetSecrets
    }
    template: {
      containers: [
        {
          name: 'fleet'
          image: fleetImage
          command: ['bun', 'fleet/src/index.ts', '--role=web']
          env: fleetEnv
          resources: { cpu: json('0.5'), memory: '1Gi' }
          probes: [
            { type: 'Startup', httpGet: { path: '/healthz', port: 3004 }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 60 }
            { type: 'Liveness', httpGet: { path: '/healthz', port: 3004 }, initialDelaySeconds: 15, periodSeconds: 10 }
            { type: 'Readiness', httpGet: { path: '/ready', port: 3004 }, initialDelaySeconds: 15, periodSeconds: 5 }
          ]
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

resource fleetWorker 'Microsoft.App/containerApps@2024-03-01' = if (fleet) {
  name: fleetWorkerName
  location: location
  tags: resourceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${fleetIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry.properties.loginServer, identity: fleetIdentity.id }]
      secrets: fleetSecrets
    }
    template: {
      containers: [
        {
          name: 'fleet-worker'
          image: fleetImage
          command: ['bun', 'fleet/src/index.ts', '--role=worker']
          // Container Apps has no command probes, so the worker answers its
          // heartbeat check (stale after a minute) on a port of its own.
          env: concat(fleetEnv, [{ name: 'MFM_WORKER_HEALTH_PORT', value: '3005' }])
          resources: { cpu: json('1'), memory: '2Gi' }
          probes: [
            { type: 'Startup', httpGet: { path: '/healthz', port: 3005 }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 60 }
            { type: 'Liveness', httpGet: { path: '/healthz', port: 3005 }, periodSeconds: 30, timeoutSeconds: 5, failureThreshold: 3 }
          ]
        }
      ]
      // One worker: a second would wait on the first's leases.
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

output workspaceOrigin string = workspaceOrigin
output coreOrigin string = coreOrigin
output portalOrigin string = fleet ? portalOrigin : ''
output generatedRuntimeHostname string = generatedRuntimeHostname
output generatedCoreHostname string = generatedCoreHostname
output customDomainVerificationId string = environment.properties.customDomainConfiguration.customDomainVerificationId
output communicationResourceId string = communication.id
output registryLoginServer string = registry.properties.loginServer
output keyVaultName string = vault.name
