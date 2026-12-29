#!/usr/bin/env bash
set -euo pipefail

# Deploys the stack, or previews it. Secrets never pass through this script:
# signing keys are created in Key Vault and the apps read them from there.
# --bootstrap-only runs just the ownership step, which also gives whoever runs
# it access to the deployment's Key Vault, and the private network.
MODE=deploy
case "${1:-}" in
  --validate-only) MODE=validate; shift ;;
  --what-if) MODE=what-if; shift ;;
  --bootstrap-only) MODE=bootstrap; shift ;;
esac

if [[ $# -ne 1 ]]; then
  printf 'Usage: %s [--validate-only | --what-if | --bootstrap-only] deployment.config.json\n' "$0" >&2
  exit 2
fi

CONFIG="$1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

command -v jq >/dev/null || { printf 'jq is required\n' >&2; exit 1; }
if [[ "$MODE" != validate ]]; then
  command -v az >/dev/null || { printf 'az is required\n' >&2; exit 1; }
fi
if [[ "$MODE" == deploy ]] && ! openssl genpkey -algorithm ED25519 -out /dev/null 2>/dev/null; then
  printf 'OpenSSL with Ed25519 support is required to create the signing keys. Azure Cloud Shell has it; on macOS install openssl@3 and put it first on PATH.\n' >&2
  exit 1
fi

# Progress for the person running setup, even when the caller captures output.
progress() { { printf '  %s\n' "$*" > /dev/tty; } 2>/dev/null || true; }

# A rerun after a closed session can find the previous run's deployment still
# in progress; wait for it rather than failing with DeploymentActive.
wait_for_deployment() {
  local state attempt
  for attempt in $(seq 1 90); do
    state="$(az deployment group show --name "$1" --resource-group "$RESOURCE_GROUP" \
      --query properties.provisioningState --output tsv 2>/dev/null || true)"
    case "$state" in
      Running|Accepted|Deploying|Validating|Waiting)
        [[ "$attempt" == 1 ]] && progress "An earlier run's deployment $1 is still in progress; waiting for it..."
        sleep 20 ;;
      *) return 0 ;;
    esac
  done
  printf 'Deployment %s is still running after 30 minutes. Check it in the Azure portal, then run setup again.\n' "$1" >&2
  exit 1
}
[[ -f "$CONFIG" ]] || { printf 'Configuration file not found: %s\n' "$CONFIG" >&2; exit 1; }

# Container App names: lowercase alphanumeric/hyphen, 2-32 characters, start with
# a letter and end alphanumeric. Miniapp configuration limits mirror the Mentra
# App manifest schema (mobile/src/services/deployment/schema.ts). Version policy
# uses strict SemVer 2.0.0 precedence so the recommended floor never sits below
# the required minimum.
jq -e '
  def nonempty: type == "string" and length > 0;
  def guid: test("^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$");
  def container_app_name: type == "string" and test("^[a-z][a-z0-9-]{0,30}[a-z0-9]$") and (test("--") | not);
  def package_name: type == "string" and test("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z0-9_]+)+$");
  def miniapp_configuration:
    type == "object" and
    (keys | length <= 32 and all(test("^[A-Za-z][A-Za-z0-9._-]{0,63}$"))) and
    ([.[]] | all(type == "string" and utf8bytelength <= 2048)) and
    (tojson | utf8bytelength <= 16384);
  def miniapp_configuration_map:
    type == "object" and
    (keys | length <= 100 and all(package_name)) and
    ([.[]] | all(miniapp_configuration));
  # Shape only; Runtime checks each pair against its managed bundle at startup
  # (cloud-v2/packages/runtime/src/services/miniapp-variant.ts).
  def https_url: type == "string" and test("^https://[^/?#@]+(/[^?#]*)?$");
  def miniapp_variant:
    type == "object" and
    (keys - ["packageName", "backendUrl"] | length == 0) and
    ((.packageName // "") | . == "" or package_name) and
    ((.backendUrl // "") | . == "" or https_url);
  def miniapp_variant_map:
    type == "object" and
    (keys | all(package_name)) and
    ([.[]] | all(miniapp_variant));
  def email_domain:
    type == "string" and length <= 253 and
    test("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$") and
    (test("(^|\\.)(mentra\\.glass|mentraglass\\.com)$") | not);
  def semver: type == "string" and test("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$");
  def semver_key:
    capture("^(?<major>[0-9]+)\\.(?<minor>[0-9]+)\\.(?<patch>[0-9]+)(?:-(?<pre>[0-9A-Za-z.-]+))?") |
    [(.major | tonumber), (.minor | tonumber), (.patch | tonumber),
     (if .pre == null then [[2]]
      else (.pre | split(".") | map(if test("^[0-9]+$") then [0, tonumber] else [1, .] end)) end)];
  (.clientMinVersion // "0.0.0") as $minVersion |
  (.clientRecommendedVersion // $minVersion) as $recommendedVersion |
  (.resourceGroup | nonempty) and
  (.location | nonempty) and
  (.registryName | test("^[a-zA-Z0-9]{5,50}$")) and
  (.keyVaultName | type == "string" and test("^[a-zA-Z][a-zA-Z0-9-]{1,22}[a-zA-Z0-9]$")) and
  (.sourceImage | test("^ghcr\\.io/mentra-community/mentra-cloud@sha256:[0-9a-f]{64}$")) and
  (.sourceRegistryMirror == null or (.sourceRegistryMirror | type == "string")) and
  ((.sourceRegistryMirror // "") | . == "" or test("^[a-z0-9]+\\.azurecr\\.io/[a-z0-9]+([._/-][a-z0-9]+)*$")) and
  (.releaseTag | test("^[A-Za-z0-9._-]+$")) and
  (.tenantId | guid) and
  (.coreApiClientId | guid) and
  (.mobileClientId | guid) and
  ((.teamsGraphTenantId // "") | . == "" or guid) and
  ((.teamsGraphClientId // "") | . == "" or guid) and
  ((.teamsGraphOrganizerId // "") | . == "" or guid) and
  (.deploymentId | nonempty) and
  (.displayName | nonempty) and
  (.environmentName | nonempty) and
  (.coreIdentityName | nonempty) and
  (.runtimeIdentityName | nonempty) and
  (.coreIdentityName != .runtimeIdentityName) and
  (.communicationName | nonempty) and
  (.runtimeName | container_app_name) and
  (.coreName | container_app_name) and
  ((.fleet // false) | type == "boolean") and
  (.fleetArchive == null or (.fleetArchive | type == "boolean")) and
  ((.coreAdminEmailDomains // "") | type == "string") and
  # Mentra Portal and MFM: their images, pinned by digest, and their apps.
  ((.fleet // false) == false or (
    (.portalImage | type == "string" and test("^ghcr\\.io/mentra-community/mentra-portal@sha256:[0-9a-f]{64}$")) and
    (.fleetImage | type == "string" and test("^ghcr\\.io/mentra-community/mentra-fleet@sha256:[0-9a-f]{64}$")) and
    (.portalName | container_app_name) and (.fleetName | container_app_name) and (.fleetWorkerName | container_app_name) and
    (.portalIdentityName | nonempty) and (.fleetIdentityName | nonempty) and
    ([.coreIdentityName, .runtimeIdentityName, .portalIdentityName, .fleetIdentityName] | unique | length == 4))) and
  ((.portalHostname // "") | . == "" or (type == "string" and length <= 253 and test("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$"))) and
  ((.portalHostname // "") == "" or (.fleet // false)) and
  ((.portalHostname // "") == "" or .portalHostname != (.workspaceHostname // "")) and
  ((.virtualNetworkName // "") | type == "string" and (. == "" or test("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,52}[a-zA-Z0-9_]$"))) and
  ((.atlasPrivateLinkServiceId // "") | type == "string" and (. == "" or test("^/subscriptions/[0-9a-f-]{36}/resourcegroups/[^/]+/providers/microsoft\\.network/privatelinkservices/[^/]+$"; "i"))) and
  ((.atlasPrivateLinkServiceId // "") == "" or (.virtualNetworkName // "") != "") and
  ((.coreAdminEmails // "") | type == "string") and
  ((.verifiedEmailDomains // []) | type == "array" and all(email_domain) and (unique | length) == length) and
  ((.adminPortalSignIn // false) | type == "boolean") and
  ((.miniappConfiguration // {}) | miniapp_configuration_map) and
  ((.miniappVariants // {}) | miniapp_variant_map) and
  ($minVersion | semver) and
  ($recommendedVersion | semver) and
  (($recommendedVersion | semver_key) >= ($minVersion | semver_key))
' "$CONFIG" >/dev/null || { printf 'Deployment configuration is incomplete or invalid\n' >&2; exit 1; }

# The fallback organizer only works through the Graph application.
jq -e '(.teamsGraphOrganizerId // "") == "" or (.teamsGraphClientId // "") != ""' "$CONFIG" >/dev/null || {
  printf 'teamsGraphOrganizerId requires teamsGraphClientId\n' >&2
  exit 1
}

if [[ "$MODE" == validate ]]; then
  printf 'Mentra Private Deployment configuration passed local validation.\n'
  exit 0
fi

RESOURCE_GROUP="$(jq -r .resourceGroup "$CONFIG")"
LOCATION="$(jq -r .location "$CONFIG")"
DEPLOYMENT_NAME="$(jq -r '.deploymentName // "mentra-private"' "$CONFIG")"
REGISTRY_NAME="$(jq -r .registryName "$CONFIG")"
SOURCE_IMAGE="$(jq -r .sourceImage "$CONFIG")"
SOURCE_MIRROR="$(jq -r '.sourceRegistryMirror // ""' "$CONFIG")"
if [[ -n "$SOURCE_MIRROR" ]]; then
  SOURCE_IMAGE="$SOURCE_MIRROR@${SOURCE_IMAGE##*@}"
fi
RELEASE_TAG="$(jq -r .releaseTag "$CONFIG")"
KEY_VAULT="$(jq -r .keyVaultName "$CONFIG")"
CORE_NAME="$(jq -r .coreName "$CONFIG")"
CORE_IDENTITY="$(jq -r .coreIdentityName "$CONFIG")"
RUNTIME_IDENTITY="$(jq -r .runtimeIdentityName "$CONFIG")"
TEAMS_CLIENT_ID="$(jq -r '.teamsGraphClientId // ""' "$CONFIG")"
ADMIN_PORTAL_SIGN_IN="$(jq -r '.adminPortalSignIn // false' "$CONFIG")"
VIRTUAL_NETWORK="$(jq -r '.virtualNetworkName // ""' "$CONFIG")"
# Mentra Portal and MFM. Their identities exist whether or not Fleet is installed.
FLEET="$(jq -r '.fleet // false' "$CONFIG")"
# MFM's raw-record archive, on by default with Fleet: bootstrap.bicep makes its storage.
FLEET_ARCHIVE="$(jq -r '(.fleet // false) and .fleetArchive != false' "$CONFIG")"
PORTAL_IDENTITY="$(jq -r '.portalIdentityName // ("id-" + .deploymentId + "-portal")' "$CONFIG")"
FLEET_IDENTITY="$(jq -r '.fleetIdentityName // ("id-" + .deploymentId + "-fleet")' "$CONFIG")"

# Wizard calls are bound to an explicit subscription without changing az defaults.
if [[ -n "${MENTRA_SUBSCRIPTION_ID:-}" ]]; then
  az() { command az "$@" --subscription "$MENTRA_SUBSCRIPTION_ID"; }
fi
az account show --output none
# Whoever runs setup gets Key Vault Secrets Officer on this deployment's vault,
# so a later administrator can resume or upgrade without extra steps. The oid
# claim of a token for this subscription is the caller's object ID in the
# deployment tenant, for users, guests and service principals alike.
OPERATOR_ID="${MENTRA_OPERATOR_OBJECT_ID:-}"
OPERATOR_TYPE="${MENTRA_OPERATOR_TYPE:-User}"
if [[ -z "$OPERATOR_ID" ]]; then
  CLAIMS="$(az account get-access-token --query accessToken --output tsv | jq -R '
    split(".")[1] | gsub("-"; "+") | gsub("_"; "/") | . + ("=" * ((4 - length % 4) % 4)) | @base64d | fromjson')"
  OPERATOR_ID="$(jq -r '.oid // ""' <<<"$CLAIMS")"
  [[ "$(jq -r '.idtyp // ""' <<<"$CLAIMS")" == app ]] && OPERATOR_TYPE=ServicePrincipal
fi
[[ "$OPERATOR_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || {
  printf 'Could not determine the signed-in Azure identity\n' >&2
  exit 1
}

BOOTSTRAP_PARAMETERS=(registryName="$REGISTRY_NAME" coreIdentityName="$CORE_IDENTITY" runtimeIdentityName="$RUNTIME_IDENTITY"
  portalIdentityName="$PORTAL_IDENTITY" fleetIdentityName="$FLEET_IDENTITY" fleetArchive="$FLEET_ARCHIVE" keyVaultName="$KEY_VAULT"
  operatorPrincipalId="$OPERATOR_ID" operatorPrincipalType="$OPERATOR_TYPE" resourceTags="$(jq -c '.resourceTags // {}' "$CONFIG")")
NETWORK_PARAMETERS=(virtualNetworkName="$VIRTUAL_NETWORK" atlasPrivateLinkServiceId="$(jq -r '.atlasPrivateLinkServiceId // ""' "$CONFIG")"
  resourceTags="$(jq -c '.resourceTags // {}' "$CONFIG")")
ACCESS_PARAMETERS=(keyVaultName="$KEY_VAULT" coreIdentityName="$CORE_IDENTITY" runtimeIdentityName="$RUNTIME_IDENTITY"
  fleetIdentityName="$FLEET_IDENTITY" teamsGraphClientId="$TEAMS_CLIENT_ID" adminPortalSignIn="$ADMIN_PORTAL_SIGN_IN" fleet="$FLEET")

umask 077
PARAMETERS="$(mktemp "${TMPDIR:-/tmp}/mentra-private-parameters.XXXXXX")"
ERRORS="$(mktemp "${TMPDIR:-/tmp}/mentra-private-errors.XXXXXX")"
trap 'rm -f "$PARAMETERS" "$ERRORS"' EXIT

# Arguments: the Mentra Cloud image, then Mentra Portal's and MFM's (empty without Fleet).
write_parameters() {
jq -n \
  --slurpfile config "$CONFIG" \
  --arg cloudImage "$1" --arg portalImage "${2:-}" --arg fleetImage "${3:-}" \
  --arg portalIdentityName "$PORTAL_IDENTITY" --arg fleetIdentityName "$FLEET_IDENTITY" '
  ($config[0]) as $c |
  {
    "$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
    contentVersion:"1.0.0.0",
    parameters:{
      location:{value:$c.location},
      cloudImage:{value:$cloudImage},
      registryName:{value:$c.registryName},
      keyVaultName:{value:$c.keyVaultName},
      resourceTags:{value:($c.resourceTags // {})},
      tenantId:{value:$c.tenantId},
      coreApiClientId:{value:$c.coreApiClientId},
      mobileClientId:{value:$c.mobileClientId},
      coreAdminEmails:{value:($c.coreAdminEmails // "")},
      coreAdminEmailDomains:{value:($c.coreAdminEmailDomains // "")},
      verifiedEmailDomains:{value:($c.verifiedEmailDomains // [])},
      adminPortalSignIn:{value:($c.adminPortalSignIn // false)},
      workspaceHostname:{value:($c.workspaceHostname // "")},
      workspaceCertificateName:{value:($c.workspaceCertificateName // (($c.runtimeName // "ca-mentra-enterprise-reference") + "-workspace"))},
      additionalWorkspaceDomains:{value:($c.additionalWorkspaceDomains // [])},
      clientMinVersion:{value:($c.clientMinVersion // "0.0.0")},
      clientRecommendedVersion:{value:($c.clientRecommendedVersion // $c.clientMinVersion // "0.0.0")},
      deploymentId:{value:$c.deploymentId},
      displayName:{value:$c.displayName},
      environmentName:{value:$c.environmentName},
      virtualNetworkName:{value:($c.virtualNetworkName // "")},
      runtimeName:{value:$c.runtimeName},
      coreName:{value:$c.coreName},
      coreIdentityName:{value:$c.coreIdentityName},
      runtimeIdentityName:{value:$c.runtimeIdentityName},
      portalIdentityName:{value:$portalIdentityName},
      fleetIdentityName:{value:$fleetIdentityName},
      fleet:{value:($c.fleet // false)},
      fleetArchive:{value:($c.fleetArchive != false)},
      portalImage:{value:$portalImage},
      fleetImage:{value:$fleetImage},
      communicationName:{value:$c.communicationName},
      communicationDataLocation:{value:($c.communicationDataLocation // "United States")},
      teamsGraphTenantId:{value:(if ($c.teamsGraphTenantId // "") == "" then $c.tenantId else $c.teamsGraphTenantId end)},
      teamsGraphClientId:{value:($c.teamsGraphClientId // "")},
      teamsGraphOrganizerId:{value:($c.teamsGraphOrganizerId // "")},
      approvedSystemMiniapps:{value:($c.approvedSystemMiniapps // ["com.mentra.settings"])},
      managedMiniapps:{value:($c.managedMiniapps // [])},
      miniappConfiguration:{value:($c.miniappConfiguration // {})},
      miniappVariants:{value:($c.miniappVariants // {})},
      managedMiniappDirectory:{value:($c.managedMiniappDirectory // "/app/cloud-v2/deploy/azure/enterprise-reference/miniapps")},
      allowedGlassesModels:{value:($c.allowedGlassesModels // ["mentra-live"])},
      telemetryEnabled:{value:($c.telemetryEnabled // false)},
      privacyPolicyUrl:{value:($c.privacyPolicyUrl // "")},
      termsOfServiceUrl:{value:($c.termsOfServiceUrl // "")},
      documentationUrl:{value:($c.documentationUrl // "")},
      supportUrl:{value:($c.supportUrl // "")}
    }
  } | if ($c.reportStorageAccountName // "") != "" then .parameters.reportStorageAccountName={value:$c.reportStorageAccountName} else . end
    | if ($c.fleet // false) then .parameters += {portalName:{value:$c.portalName}, fleetName:{value:$c.fleetName},
        fleetWorkerName:{value:$c.fleetWorkerName}, portalHostname:{value:($c.portalHostname // "")},
        portalCertificateName:{value:($c.portalCertificateName // ($c.portalName + "-hostname"))}} else . end
  ' > "$PARAMETERS"
}

if [[ "$MODE" == what-if ]]; then
  # Azure's own preview of both templates. Nothing is created or changed; the
  # image reference is the one the import will produce for this digest.
  [[ "$(az group exists --name "$RESOURCE_GROUP")" == true ]] || {
    printf 'Resource group %s does not exist yet. Create it with "az group create --name %s --location %s", then preview again.\n' \
      "$RESOURCE_GROUP" "$RESOURCE_GROUP" "$LOCATION" >&2
    exit 1
  }
  if [[ "$FLEET" == true ]]; then
    write_parameters "$REGISTRY_NAME.azurecr.io/mentra-cloud-enterprise@${SOURCE_IMAGE##*@}" \
      "$REGISTRY_NAME.azurecr.io/mentra-portal@$(jq -r '.portalImage | split("@")[1]' "$CONFIG")" \
      "$REGISTRY_NAME.azurecr.io/mentra-fleet@$(jq -r '.fleetImage | split("@")[1]' "$CONFIG")"
  else
    write_parameters "$REGISTRY_NAME.azurecr.io/mentra-cloud-enterprise@${SOURCE_IMAGE##*@}"
  fi
  PREVIEWS="$(mktemp -d "${TMPDIR:-/tmp}/mentra-preview.XXXXXX")"
  trap 'rm -rf "$PARAMETERS" "$ERRORS" "$PREVIEWS"' EXIT
  az deployment group what-if --name "$DEPLOYMENT_NAME-bootstrap" --resource-group "$RESOURCE_GROUP" \
    --template-file "$TEMPLATE_DIR/bootstrap.bicep" --parameters "${BOOTSTRAP_PARAMETERS[@]}" --no-pretty-print --output json > "$PREVIEWS/bootstrap"
  echo null > "$PREVIEWS/network"
  if [[ -n "$VIRTUAL_NETWORK" ]]; then
    az deployment group what-if --name "$DEPLOYMENT_NAME-network" --resource-group "$RESOURCE_GROUP" \
      --template-file "$TEMPLATE_DIR/network.bicep" --parameters "${NETWORK_PARAMETERS[@]}" --no-pretty-print --output json > "$PREVIEWS/network"
  fi
  az deployment group what-if --name "$DEPLOYMENT_NAME" --resource-group "$RESOURCE_GROUP" \
    --template-file "$TEMPLATE_DIR/main.bicep" --parameters "@$PARAMETERS" --no-pretty-print --output json > "$PREVIEWS/main"
  # Access grants need the vault's secrets. Before the first install they don't
  # exist and there is nothing to preview; any other failure stops the preview.
  if ! az deployment group what-if --name "$DEPLOYMENT_NAME-access" --resource-group "$RESOURCE_GROUP" \
    --template-file "$TEMPLATE_DIR/access.bicep" --parameters "${ACCESS_PARAMETERS[@]}" --no-pretty-print --output json \
    > "$PREVIEWS/access" 2>"$ERRORS"; then
    grep -Eq 'ResourceNotFound|ParentResourceNotFound|SecretNotFound|VaultNotFound' "$ERRORS" || { cat "$ERRORS" >&2; exit 1; }
    echo null > "$PREVIEWS/access"
  fi
  jq -n --slurpfile bootstrap "$PREVIEWS/bootstrap" --slurpfile network "$PREVIEWS/network" --slurpfile main "$PREVIEWS/main" \
    --slurpfile access "$PREVIEWS/access" '{bootstrap:$bootstrap[0],network:$network[0],access:$access[0],main:$main[0]}'
  exit 0
fi

# The wizard creates and checks its owned resource group before invoking this
# script. Keep the standalone deploy.sh interface for existing operators.
if [[ "${MENTRA_GROUP_PREPARED:-false}" != true ]]; then
  az group create --name "$RESOURCE_GROUP" --location "$LOCATION" --output none
fi
# A vault deleted together with its resource group stays reserved (purge
# protection); recover it, with its signing keys, instead of failing.
if ! az keyvault show --name "$KEY_VAULT" --output none 2>/dev/null; then
  DELETED_VAULT="$(az keyvault show-deleted --name "$KEY_VAULT" --query properties.vaultId --output tsv 2>/dev/null || true)"
  if [[ -n "$DELETED_VAULT" ]]; then
    if [[ "$(tr '[:upper:]' '[:lower:]' <<<"$DELETED_VAULT")" == *"/resourcegroups/$(tr '[:upper:]' '[:lower:]' <<<"$RESOURCE_GROUP")/"* ]]; then
      progress "Recovering Key Vault $KEY_VAULT, deleted with an earlier copy of this deployment..."
      az keyvault recover --name "$KEY_VAULT" --output none
    else
      printf 'The Key Vault name %s belongs to a deleted vault elsewhere and stays reserved until its purge protection expires. Start setup again with a different deployment name.\n' "$KEY_VAULT" >&2
      exit 1
    fi
  fi
fi
# Someone may have granted the operator Secrets Officer by hand; a second
# assignment under another name would fail, and the role is already there.
VAULT_ID="$(az keyvault show --name "$KEY_VAULT" --query id --output tsv 2>/dev/null || true)"
if [[ -n "$VAULT_ID" && -n "$(az role assignment list --assignee-object-id "$OPERATOR_ID" --scope "$VAULT_ID" \
    --role b86a8fe4-44ce-4948-aee5-eccb2c155cd7 --fill-principal-name false --query '[0].id' --output tsv 2>/dev/null)" ]]; then
  BOOTSTRAP_PARAMETERS=("${BOOTSTRAP_PARAMETERS[@]/#operatorPrincipalId=*/operatorPrincipalId=}")
fi
progress "Preparing the registry, identities and Key Vault..."
wait_for_deployment "$DEPLOYMENT_NAME-bootstrap"
az deployment group create \
  --name "$DEPLOYMENT_NAME-bootstrap" \
  --resource-group "$RESOURCE_GROUP" \
  --template-file "$TEMPLATE_DIR/bootstrap.bicep" \
  --parameters "${BOOTSTRAP_PARAMETERS[@]}" \
  --query properties.provisioningState \
  --output tsv | grep --fixed-strings --line-regexp Succeeded >/dev/null
# The network comes before the database: Atlas's private connection string
# exists only once the private endpoint is registered with Atlas.
if [[ -n "$VIRTUAL_NETWORK" ]]; then
  progress "Preparing the private network..."
  wait_for_deployment "$DEPLOYMENT_NAME-network"
  az deployment group create --name "$DEPLOYMENT_NAME-network" --resource-group "$RESOURCE_GROUP" \
    --template-file "$TEMPLATE_DIR/network.bicep" --parameters "${NETWORK_PARAMETERS[@]}" \
    --query properties.provisioningState --output tsv | grep --fixed-strings --line-regexp Succeeded >/dev/null
fi
if [[ "$MODE" == bootstrap ]]; then
  exit 0
fi

progress "Checking the signing keys in Key Vault..."
if [[ "$FLEET" == true ]]; then
  "$SCRIPT_DIR/ensure-vault-secrets.sh" --fleet "$KEY_VAULT" "$RESOURCE_GROUP" "$CORE_NAME"
  # MFM keeps its data in its own database, which setup stores in Key Vault too.
  az keyvault secret show --vault-name "$KEY_VAULT" --name fleet-mongo-url --query id --output none 2>/dev/null || {
    printf 'Fleet is on, but Key Vault %s has no fleet-mongo-url, the connection string of MFM'"'"'s own MongoDB database. Run setup again; it asks for it.\n' \
      "$KEY_VAULT" >&2
    exit 1
  }
else
  "$SCRIPT_DIR/ensure-vault-secrets.sh" "$KEY_VAULT" "$RESOURCE_GROUP" "$CORE_NAME"
fi
# Core's database is the company's own MongoDB replica set (see
# customer-setup.md); setup stores its connection string in Key Vault.
az keyvault secret show --vault-name "$KEY_VAULT" --name mongo-url --query id --output none 2>/dev/null || {
  printf 'Key Vault %s has no mongo-url, the connection string of Core'"'"'s MongoDB database. Run setup again; it asks for it.\n' \
    "$KEY_VAULT" >&2
  exit 1
}
if [[ -n "$TEAMS_CLIENT_ID" ]]; then
  az keyvault secret show --vault-name "$KEY_VAULT" --name "teams-graph-certificate-$TEAMS_CLIENT_ID" --query id --output none 2>/dev/null || {
    printf 'Graph meeting creation is configured, but Key Vault %s has no certificate for Graph app %s (teams-graph-certificate-%s). Run setup.sh configure-teams.\n' \
      "$KEY_VAULT" "$TEAMS_CLIENT_ID" "$TEAMS_CLIENT_ID" >&2
    exit 1
  }
fi
# Admin portal sign-in: Core reads the Core API app's certificate credential,
# which setup creates in Key Vault. With adminPortalSignIn on, Core cannot start
# without it.
if [[ "$ADMIN_PORTAL_SIGN_IN" == true ]]; then
  az keyvault secret show --vault-name "$KEY_VAULT" --name entra-core-certificate --query id --output none 2>/dev/null || {
    printf 'adminPortalSignIn is on, but Key Vault %s has no entra-core-certificate, the Core API app certificate for admin portal sign-in. Run setup.sh, or create one as entra-setup.md describes.\n' \
      "$KEY_VAULT" >&2
    exit 1
  }
fi
# End of the admin portal certificate check.

# Grant each app read access to exactly its own secrets. New grants take a
# moment to reach Key Vault, and an app that cannot read a secret fails to start.
NEW_GRANTS="$(az deployment group what-if --name "$DEPLOYMENT_NAME-access" --resource-group "$RESOURCE_GROUP" \
  --template-file "$TEMPLATE_DIR/access.bicep" --parameters "${ACCESS_PARAMETERS[@]}" --no-pretty-print --output json |
  jq '[.changes[] | select(.changeType == "Create")] | length')"
wait_for_deployment "$DEPLOYMENT_NAME-access"
az deployment group create --name "$DEPLOYMENT_NAME-access" --resource-group "$RESOURCE_GROUP" \
  --template-file "$TEMPLATE_DIR/access.bicep" --parameters "${ACCESS_PARAMETERS[@]}" \
  --query properties.provisioningState --output tsv | grep --fixed-strings --line-regexp Succeeded >/dev/null
if [[ "$NEW_GRANTS" != 0 ]]; then
  progress "Waiting for new Key Vault access to apply..."
  sleep "${MENTRA_RBAC_WAIT_SECONDS:-60}"
fi

# The helper reports progress on stderr and prints only the digest-pinned
# reference on stdout; tail keeps the last line in case az adds stdout noise.
progress "Copying the Mentra image into your registry..."
IMPORTED_IMAGE="$("$SCRIPT_DIR/import-runtime-image.sh" "$REGISTRY_NAME" "$SOURCE_IMAGE" "$RELEASE_TAG" | tail -n 1)"
[[ "$IMPORTED_IMAGE" =~ ^[a-zA-Z0-9]+\.azurecr\.io/mentra-cloud-enterprise@sha256:[0-9a-f]{64}$ ]] || {
  printf 'Import helper returned an unexpected image reference: %s\n' "$IMPORTED_IMAGE" >&2
  exit 1
}
if [[ "$FLEET" == true ]]; then
  # Mentra Portal and MFM are private images: SOURCE_REGISTRY_USERNAME and
  # SOURCE_REGISTRY_PASSWORD carry Mentra's pull credential.
  progress "Copying Mentra Portal and MFM into your registry..."
  IMPORTED_PORTAL="$("$SCRIPT_DIR/import-runtime-image.sh" "$REGISTRY_NAME" "$(jq -r .portalImage "$CONFIG")" "$RELEASE_TAG" mentra-portal | tail -n 1)"
  IMPORTED_FLEET="$("$SCRIPT_DIR/import-runtime-image.sh" "$REGISTRY_NAME" "$(jq -r .fleetImage "$CONFIG")" "$RELEASE_TAG" mentra-fleet | tail -n 1)"
  [[ "$IMPORTED_PORTAL" =~ ^[a-zA-Z0-9]+\.azurecr\.io/mentra-portal@sha256:[0-9a-f]{64}$ &&
    "$IMPORTED_FLEET" =~ ^[a-zA-Z0-9]+\.azurecr\.io/mentra-fleet@sha256:[0-9a-f]{64}$ ]] || {
    printf 'Import helper returned an unexpected image reference: %s %s\n' "$IMPORTED_PORTAL" "$IMPORTED_FLEET" >&2
    exit 1
  }
  write_parameters "$IMPORTED_IMAGE" "$IMPORTED_PORTAL" "$IMPORTED_FLEET"
else
  write_parameters "$IMPORTED_IMAGE"
fi

# Azure requires an unbound hostname on the app before issuing its managed
# certificate. A fresh custom-domain install first deploys on the generated
# hostname; add this DNS-verified binding before the certificate deployment.
# Existing bindings must remain intact on an unchanged rerun.
WORKSPACE_HOSTNAME="$(jq -r '.workspaceHostname // ""' "$CONFIG")"
# Mentra Portal's hostname follows the same two phases, on the portal app.
PORTAL_HOSTNAME="$(jq -r '.portalHostname // ""' "$CONFIG")"
if [[ -n "$WORKSPACE_HOSTNAME" || -n "$PORTAL_HOSTNAME" ]]; then
  RUNTIME_NAME="$(jq -r .runtimeName "$CONFIG")"
  PORTAL_NAME="$(jq -r '.portalName // ""' "$CONFIG")"
  APPS="$(az containerapp list --resource-group "$RESOURCE_GROUP" --output json)"
  if { [[ -n "$WORKSPACE_HOSTNAME" ]] && ! jq -e --arg app "$RUNTIME_NAME" 'any(.name == $app)' <<<"$APPS" >/dev/null; } ||
    { [[ -n "$PORTAL_HOSTNAME" ]] && ! jq -e --arg app "$PORTAL_NAME" 'any(.name == $app)' <<<"$APPS" >/dev/null; }; then
    # The standalone entry point needs the same two-phase DNS handoff as the
    # packaged installer. Azure cannot bind a hostname to an absent app.
    az deployment group validate --name "$DEPLOYMENT_NAME" --resource-group "$RESOURCE_GROUP" \
      --template-file "$TEMPLATE_DIR/main.bicep" --parameters "@$PARAMETERS" workspaceHostname="" portalHostname="" --output none
    wait_for_deployment "$DEPLOYMENT_NAME"
    az deployment group create --name "$DEPLOYMENT_NAME" --resource-group "$RESOURCE_GROUP" \
      --template-file "$TEMPLATE_DIR/main.bicep" --parameters "@$PARAMETERS" workspaceHostname="" portalHostname="" --output none
    az deployment group show --name "$DEPLOYMENT_NAME" --resource-group "$RESOURCE_GROUP" \
      --query properties.outputs --output json
    printf 'Initial apps created. Configure DNS for %s using the generated hostnames and custom-domain verification ID, then rerun this same command. Signing keys and image pins must remain unchanged.\n' \
      "$(printf '%s ' $WORKSPACE_HOSTNAME $PORTAL_HOSTNAME)" >&2
    exit 3
  fi
  attach_hostname() {
    local app="$1" host="$2"
    [[ -n "$host" ]] || return 0
    az containerapp hostname list --name "$app" --resource-group "$RESOURCE_GROUP" --output json |
      jq -e --arg host "$host" 'any(.name == $host)' >/dev/null && return 0
    az containerapp hostname add --name "$app" --resource-group "$RESOURCE_GROUP" --hostname "$host" --output none
  }
  attach_hostname "$RUNTIME_NAME" "$WORKSPACE_HOSTNAME"
  attach_hostname "$PORTAL_NAME" "$PORTAL_HOSTNAME"
fi

# Provider validation checks permissions, policy and parameters before the
# application deployment. Never print secure parameter/provider responses.
az deployment group validate \
  --name "$DEPLOYMENT_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --template-file "$TEMPLATE_DIR/main.bicep" \
  --parameters "@$PARAMETERS" \
  --output none

progress "Deploying the services (about 10 minutes)..."
wait_for_deployment "$DEPLOYMENT_NAME"
# New Key Vault access can take up to 10 minutes to reach Container Apps, which
# then cannot read a secret yet. Retry only that.
for attempt in $(seq 1 "${MENTRA_KEYVAULT_ATTEMPTS:-10}"); do
  if az deployment group create \
    --name "$DEPLOYMENT_NAME" \
    --resource-group "$RESOURCE_GROUP" \
    --template-file "$TEMPLATE_DIR/main.bicep" \
    --parameters "@$PARAMETERS" \
    --query properties.provisioningState \
    --output tsv 2>"$ERRORS" | grep --fixed-strings --line-regexp Succeeded >/dev/null; then
    break
  fi
  if [[ "$attempt" == "${MENTRA_KEYVAULT_ATTEMPTS:-10}" ]] ||
    ! grep -Eqi 'Unable to get value using Managed identity|unable to fetch secret|ForbiddenByRbac|Key ?Vault.*(denied|forbidden|unauthorized)' "$ERRORS"; then
    cat "$ERRORS" >&2
    exit 1
  fi
  progress "Key Vault access is still being applied; trying again in a minute..."
  sleep "${MENTRA_KEYVAULT_RETRY_SECONDS:-60}"
done

progress "Waiting for the services to start..."
# ARM completion precedes Container Apps readiness. Wait until every service runs
# its new revision; until then the previous Runtime still serves the old
# manifest (for example the Azure address instead of the custom one).
APPS_TO_WAIT=("$CORE_NAME" "$(jq -r .runtimeName "$CONFIG")")
[[ "$FLEET" == true ]] && APPS_TO_WAIT+=($(jq -r '.portalName, .fleetName, .fleetWorkerName' "$CONFIG"))
for app in "${APPS_TO_WAIT[@]}"; do
  READY=false
  for attempt in $(seq 1 "${MENTRA_READY_ATTEMPTS:-60}"); do
    if az containerapp show --name "$app" --resource-group "$RESOURCE_GROUP" --output json | jq -e '
      .properties | (.latestRevisionName != null and .latestRevisionName != "" and
      .latestRevisionName == .latestReadyRevisionName)
    ' >/dev/null; then
      READY=true
      break
    fi
    sleep 10
  done
  [[ "$READY" == true ]] || { printf '%s revision did not become ready. Check its revision logs in the Azure portal, then run setup again.\n' "$app" >&2; exit 1; }
done

# Revoke grants on credentials the apps no longer use. Deployments are
# incremental, so a grant from a previous Graph app would outlive a switch;
# with the current app live, Runtime keeps read access to that app's
# certificate only. The client secrets used before certificates
# (teams-graph-client-secret-*, and Core's entra-browser-client-secret) lose
# their grants too. The Key Vault entries stay for operators.
RUNTIME_PRINCIPAL="$(az identity show --name "$RUNTIME_IDENTITY" --resource-group "$RESOURCE_GROUP" --query principalId --output tsv)"
CORE_PRINCIPAL="$(az identity show --name "$CORE_IDENTITY" --resource-group "$RESOURCE_GROUP" --query principalId --output tsv)"
VAULT_ID="$(az keyvault show --name "$KEY_VAULT" --query id --output tsv)"
stale_grants() {
  az role assignment list --all --assignee-object-id "$1" --fill-principal-name false --output json |
    jq -r --arg principal "$1" --arg secrets "$VAULT_ID/secrets/" --arg current "$TEAMS_CLIENT_ID" '
      ($secrets | ascii_downcase) as $secrets |
      .[] | select(.principalId == $principal) | (.scope | ascii_downcase) as $scope |
      select(($scope | startswith($secrets + "teams-graph-client-secret-"))
        or $scope == $secrets + "entra-browser-client-secret"
        or (($scope | startswith($secrets + "teams-graph-certificate-"))
          and $scope != $secrets + "teams-graph-certificate-" + ($current | ascii_downcase))) | .id'
}
STALE_GRANTS="$(stale_grants "$RUNTIME_PRINCIPAL")
$(stale_grants "$CORE_PRINCIPAL")"
STALE_GRANTS="$(sed '/^$/d' <<<"$STALE_GRANTS")"
if [[ -n "$STALE_GRANTS" ]]; then
  # shellcheck disable=SC2086 # one argument per assignment ID
  # An app must not keep reading a credential it no longer uses; stop until it is removed.
  if ! az role assignment delete --ids $STALE_GRANTS --output none 2>"$ERRORS"; then
    grep '^ERROR' "$ERRORS" | head -n 3 >&2 || true
    printf 'The deployment is live, but an app still has access to a credential it no longer uses. Remove these role assignments in the Azure portal (or fix the error above), then run setup again: %s\n' \
      "$(tr '\n' ' ' <<<"$STALE_GRANTS")" >&2
    exit 1
  fi
  printf 'Removed access to credentials the apps no longer use.\n' >&2
fi
# End of Graph grant cleanup.

WORKSPACE="$(az deployment group show \
  --name "$DEPLOYMENT_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --query properties.outputs.workspaceOrigin.value \
  --output tsv)"
if [[ "${MENTRA_SKIP_SMOKE:-false}" != true ]]; then
  "$SCRIPT_DIR/smoke-test.sh" "$WORKSPACE"
fi

CORE_ORIGIN="$(az deployment group show --name "$DEPLOYMENT_NAME" --resource-group "$RESOURCE_GROUP" \
  --query properties.outputs.coreOrigin.value --output tsv)"
if [[ -n "${MENTRA_ADMIN_TOKEN:-}" && "${MENTRA_SKIP_SMOKE:-false}" != true ]]; then
  AUTH_CONFIG="$(mktemp "${TMPDIR:-/tmp}/mentra-private-auth.XXXXXX")"
  trap 'rm -f "$PARAMETERS" "${AUTH_CONFIG:-}"' EXIT
  [[ "$MENTRA_ADMIN_TOKEN" != *$'\n'* && "$MENTRA_ADMIN_TOKEN" != *$'\r'* && "$MENTRA_ADMIN_TOKEN" != *'"'* && "$MENTRA_ADMIN_TOKEN" != *'\'* ]] || exit 1
  printf 'header = "Authorization: Bearer %s"\n' "$MENTRA_ADMIN_TOKEN" > "$AUTH_CONFIG"
  curl --connect-timeout 10 --max-time 30 --retry-max-time 300 --config "$AUTH_CONFIG" --fail --silent --show-error --retry 12 --retry-delay 10 --retry-all-errors \
    "$CORE_ORIGIN/api/admin/reports?limit=1" | jq -e '.reports | type == "array"' >/dev/null
fi

az deployment group show \
  --name "$DEPLOYMENT_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --query properties.outputs \
  --output json
