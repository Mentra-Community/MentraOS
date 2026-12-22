#!/usr/bin/env python3
"""Portable, resumable Azure installer. Python standard library only."""
import argparse
import base64
import contextlib
import datetime
import getpass
import hashlib
import http.client
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import uuid
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
PROVIDERS = ('Microsoft.App', 'Microsoft.ContainerRegistry', 'Microsoft.ManagedIdentity',
             'Microsoft.Communication', 'Microsoft.Storage', 'Microsoft.KeyVault', 'Microsoft.Network')
BINDING_KEYS = ('subscriptionId', 'tenantId', 'resourceGroup', 'registryName', 'location',
                'workspaceHostname', 'environmentName', 'runtimeName', 'coreName', 'coreIdentityName', 'runtimeIdentityName',
                'communicationName', 'reportStorageAccountName', 'deploymentName',
                'resourceTags', 'coreApiClientId', 'mobileClientId', 'keyVaultName', 'virtualNetworkName')
# Key Vault holds every original secret; nothing secret is stored locally.
ADMIN_KEY_SECRET = 'mentra-admin-key'
# Core's database: the company's own MongoDB replica set, never created by setup.
MONGO_SECRET = 'mongo-url'
# The Atlas project's Azure private endpoint service (network.bicep). Azure resource IDs are
# case-insensitive, and Atlas writes /resourcegroups/.
ATLAS_SERVICE = re.compile(r'^/subscriptions/[0-9a-f-]{36}/resourcegroups/[^/]+/providers/microsoft\.network/privatelinkservices/[^/]+$',
                           re.IGNORECASE)
MONGO_URL = re.compile(r'^mongodb(\+srv)?://[^/?#\s]+/[^/?#\s]+(\?\S*)?$')
# Fleet (Mentra Portal and MFM): MFM keeps its data in its own database, never Core's.
FLEET_MONGO_SECRET = 'fleet-mongo-url'
# The release's private images, pinned by digest; Mentra's pull credential reads them.
FLEET_IMAGES = {'portalImage': re.compile(r'ghcr\.io/mentra-community/mentra-portal@sha256:[0-9a-f]{64}'),
                'fleetImage': re.compile(r'ghcr\.io/mentra-community/mentra-fleet@sha256:[0-9a-f]{64}')}
# Teams settings, email domains and admin portal sign-in may be added after
# installation; resume rolls them out.
UPDATABLE_KEYS = {'sourceRegistryMirror', 'coreAdminEmails', 'teamsGraphTenantId', 'teamsGraphClientId',
                  'teamsGraphOrganizerId', 'verifiedEmailDomains', 'adminPortalSignIn', 'fleet', 'fleetArchive',
                  'coreAdminEmailDomains'}
GUID = re.compile(r'^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$')
# Admin portal sign-in: Core's sign-in server signs people in as the Core API app,
# with this certificate credential from Key Vault (its private key and
# certificate, PEM), and Entra returns them to this path on Core's host (the
# sign-in server's callback for the provider "workforce").
PORTAL_CERTIFICATE = 'entra-core-certificate'
PORTAL_CERTIFICATE_LABEL = 'Mentra admin portal'
MEETINGS_CERTIFICATE_LABEL = 'Mentra Private Cloud'
# Mentra Private Cloud authenticates to Microsoft with certificates only. Releases
# before them used client secrets, stored under these names and created in Entra
# with these labels; setup removes them once a deployment runs on certificates.
LEGACY_PORTAL_SECRET = 'entra-browser-client-secret'
LEGACY_TEAMS_SECRET_PREFIX = 'teams-graph-client-secret-'
# A certificate setup creates is valid for 2 years. The running apps hold an
# older one until Container Apps reads Key Vault again (at a restart, or within
# about 30 minutes), so a renewal removes replaced certificates only when the
# last one was added this long ago. However often a failed renewal is repeated,
# the certificate in use stays.
CERTIFICATE_DAYS = 730
SETTLED_CERTIFICATE_HOURS = 24
PORTAL_CALLBACK = '/interaction/callback/workforce'
PORTAL_STEP = 'Admin portal sign-in'
SECRETS_STEP = 'Remove old client secrets'
SIGN_IN_SCOPES = ('openid', 'email', 'profile')
# Built-in directory roles (by role template ID) that can grant the sign-in apps'
# delegated permissions for the whole organization. A custom role can too, so the
# grant itself, not this list, decides.
CONSENT_ROLES = ('62e90394-69f5-4237-9190-012177145e10',  # Global Administrator
                 'e8611ab8-c189-46e8-94e1-60213ab1f814',  # Privileged Role Administrator
                 '158c047a-c907-4556-b7ef-446551a6b5f7',  # Cloud Application Administrator
                 '9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3')  # Application Administrator
CONSENT_APPROVERS = 'Global Administrator, Cloud Application Administrator or Application Administrator'
CONSENT_POLL_SECONDS = 30
# Core treats an Entra email as verified only in the organization's own domains,
# and refuses Mentra's.
MENTRA_EMAIL_DOMAINS = ('mentra.glass', 'mentraglass.com')
DOMAIN_LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
EMAIL_DOMAINS_PROMPT = 'Email domains your Microsoft Entra directory issues, comma-separated (list each subdomain)'


class SetupError(Exception):
    pass


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as exc:
        raise SetupError(f'Cannot read JSON file {path}: {exc}') from None


def write_json(path, value):
    path = Path(path)
    if path.is_symlink():
        raise SetupError(f'Refusing symlink: {path}')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, indent=2)
            stream.write('\n')
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def run(argv, env=None, capture=True, explain=False):
    # Provider output can contain credentials, so it is withheld by default.
    # The deployment scripts take no secrets (keys live in Key Vault), so with
    # explain=True their error tail is shown, with any registry password removed.
    result = subprocess.run(argv, env=env, text=True, stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE)
    if result.returncode:
        name = f'{Path(argv[1] if argv[0] == "bash" and len(argv) > 1 else argv[0]).name}'
        if explain:
            lines = [line for line in (result.stderr or '').splitlines() if line.strip() and 'WARNING' not in line]
            detail = '\n'.join(lines[-12:])
            for secret in filter(None, (os.environ.get('SOURCE_REGISTRY_PASSWORD'), (env or {}).get('SOURCE_REGISTRY_PASSWORD'))):
                detail = detail.replace(secret, '***')
            raise SetupError(f'{name} failed (exit {result.returncode}):\n{detail or "(no error output)"}')
        raise SetupError(f'{Path(argv[0]).name} {argv[1] if len(argv) > 1 else ""} failed '
                         f'(exit {result.returncode}). Check Azure Portal deployment operations. '
                         'Raw provider output is withheld because it may contain secrets.')
    return result.stdout or ''


def azure(config, *args):
    return json.loads(run(['az', *args, '--subscription', config['subscriptionId'], '--output', 'json']))


def check_release():
    release = read_json(ROOT / 'release.json')
    if release.get('schemaVersion') != 1 or not re.fullmatch(
            r'ghcr\.io/mentra-community/mentra-cloud@sha256:[0-9a-f]{64}', release.get('sourceImage', '')):
        raise SetupError('Invalid release metadata')
    required = {'setup.sh', 'installer/setup.py', 'installer/admin-key.ts', 'main.bicep', 'bootstrap.bicep', 'network.bicep',
                'access.bicep', 'deployment.config.example.json', 'scripts/deploy.sh', 'scripts/configure-entra.sh',
                'scripts/ensure-vault-secrets.sh', 'scripts/import-runtime-image.sh', 'scripts/smoke-test.sh'}
    inventory = release.get('files')
    if not isinstance(inventory, dict) or not required.issubset(inventory):
        raise SetupError('Release inventory is incomplete')
    for filename, expected in release['files'].items():
        path = ROOT / filename
        if (not isinstance(expected, str) or not re.fullmatch(r'[0-9a-f]{64}', expected)
                or Path(filename).is_absolute() or '..' in Path(filename).parts
                or not path.resolve().is_relative_to(ROOT) or path.is_symlink() or not path.is_file()):
            raise SetupError(f'Invalid release file: {filename}')
        if digest(path) != expected:
            raise SetupError(f'Release file changed: {filename}. Obtain the original installer package.')
    if not re.fullmatch(r'[A-Za-z0-9._-]+', release.get('releaseTag', '')):
        raise SetupError('Invalid image release tag')
    images = [key for key in FLEET_IMAGES if key in release]
    if images and (len(images) != len(FLEET_IMAGES)
                   or not all(isinstance(release[k], str) and FLEET_IMAGES[k].fullmatch(release[k]) for k in images)):
        raise SetupError('Invalid Mentra Portal or MFM image in the release')
    apps = release.get('managedMiniapps')
    if not isinstance(apps, list) or not any(isinstance(a, dict) and a.get('packageName') == 'com.mentra.call' for a in apps):
        raise SetupError('Release must include Mentra Call')
    for app in apps:
        if (not isinstance(app, dict) or not isinstance(app.get('version'), str)
                or not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+', app.get('packageName', ''))
                or not re.fullmatch(r'[0-9a-f]{64}', app.get('sha256', ''))
                or app.get('bundlePath') != f"/miniapps/{app['packageName']}-{app.get('version')}.zip"
                or '/' in app.get('version', '') or '\\' in app.get('version', '')):
            raise SetupError('Invalid managed miniapp release')
    return release


@contextlib.contextmanager
def locked(directory):
    # Cloud Shell, Linux and macOS release this advisory lock even if the
    # installer is killed. Keep the inode in place to prevent recovery races.
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    value = directory.stat()
    if value.st_uid != os.getuid() or stat.S_IMODE(value.st_mode) & 0o077:
        raise SetupError('Setup directory must be owner-only (chmod 700). In persistent Cloud Shell use $HOME/mentra-install, not the clouddrive SMB share.')
    path = directory / '.setup-lock'
    if path.is_symlink():
        raise SetupError('Refusing a symlink setup lock')
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'r+') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SetupError('Another setup is running; wait for it to finish') from None
        try:
            stream.seek(0)
            stream.truncate()
            stream.write(json.dumps({'pid': os.getpid(), 'hostname': socket.gethostname()}))
            stream.flush()
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def recover_identity(directory, config, state):
    # Journal the two-file identity update before publishing either file. A
    # killed process can finish the same authorized update on its next load.
    journal = directory / 'identity.pending.json'
    if not journal.exists():
        return
    pending = read_json(journal)
    if state.get('outputs') or state.get('configHash'):
        raise SetupError('Pending identity update conflicts with a deployed configuration')
    previous = pending['previousBinding']
    updated = dict(config, coreApiClientId=pending['coreApiClientId'], mobileClientId=pending['mobileClientId'])
    binding = {k: updated.get(k) for k in BINDING_KEYS}
    if (any(updated.get(k) != previous.get(k) for k in BINDING_KEYS
            if k not in ('coreApiClientId', 'mobileClientId'))
            or state['binding'] not in (previous, binding)
            or (digest(directory / 'deployment.config.json') != pending['previousConfigHash']
                and config != updated)):
        raise SetupError('Pending identity update conflicts with saved configuration; restore the original files')
    write_json(directory / 'deployment.config.json', updated)
    config.update(updated)
    state['binding'] = binding
    checkpoint(directory, state, 'identity_configured')
    journal.unlink()


def load(directory):
    config = read_json(directory / 'deployment.config.json')
    state = read_json(directory / 'state.json')
    if state.get('schemaVersion') != 1 or state['deploymentId'] != config['deploymentId']:
        raise SetupError('State belongs to a different deployment')
    release = check_release()
    recover_upgrade(directory, config, state)
    if state['releaseHash'] != digest(ROOT / 'release.json'):
        matching = find_previous_package(state)
        raise SetupError((f'This deployment is managed by {matching / "setup.sh"}; run that instead. ' if matching else
                          'This package is not the one the deployment runs. ') + 'To upgrade, run the install command again.')
    recover_identity(directory, config, state)
    recover_configuration(directory, config, state)
    for key in BINDING_KEYS:
        if config.get(key) != state['binding'].get(key):
            raise SetupError(f'{key} changed since initialization. Restore the original configuration.')
    if config['sourceImage'] != release['sourceImage'] or config['releaseTag'] != release['releaseTag']:
        raise SetupError('Image pin changed. Use a reviewed release package.')
    if config.get('managedMiniapps') != release['managedMiniapps']:
        raise SetupError('Managed miniapp pin changed. Use a reviewed release package.')
    if state.get('configHash') and state['configHash'] != digest(directory / 'deployment.config.json'):
        raise SetupError('Configuration changed after deployment started. Restore it, then run setup again.')
    return config, state, release


def recover_upgrade(directory, config, state):
    journal = directory / 'upgrade.pending.json'
    if not journal.exists():
        return
    pending = read_json(journal)
    if pending['targetReleaseHash'] != digest(ROOT / 'release.json'):
        raise SetupError('An upgrade is pending. Resume using its target installer package; do not edit saved state.')
    previous = pending['previousConfig']
    updated = pending['updatedConfig']
    allowed = {'sourceImage', 'releaseTag', 'managedMiniapps', 'clientMinVersion', 'clientRecommendedVersion'}
    release = check_release()
    if (config not in (previous, updated)
            or state['releaseHash'] not in (pending['previousReleaseHash'], pending['targetReleaseHash'])
            or state.get('configHash') not in (pending['previousConfigHash'], pending['updatedConfigHash'])
            or any(previous.get(k) != state['binding'].get(k) for k in BINDING_KEYS)
            or any(previous.get(k) != updated.get(k) for k in set(previous) | set(updated) if k not in allowed)
            or any(updated.get(k) != release.get(k) for k in ('sourceImage', 'releaseTag', 'managedMiniapps', 'clientMinVersion'))
            or updated.get('clientRecommendedVersion') != release['clientMinVersion']):
        raise SetupError('Pending upgrade conflicts with saved configuration. Restore the protected upgrade backup.')
    write_json(directory / 'deployment.config.json', updated)
    config.update(updated)
    checkpoint(directory, state, 'upgrade_ready', releaseHash=pending['targetReleaseHash'],
               configHash=pending['updatedConfigHash'], upgrade=pending['summary'])
    journal.unlink()


def release_version(release):
    value = release['releaseTag']
    match = re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([A-Za-z0-9.-]+))?', value)
    if not match:
        raise SetupError('Upgrade requires a coordinated semantic release identity')
    base = tuple(int(x) for x in match.group(1, 2, 3))
    suffix = match.group(4)
    if suffix is None:
        return base + (1, ())
    identifiers = suffix.split('.')
    if any(not x or (x.isdigit() and len(x) > 1 and x.startswith('0')) for x in identifiers):
        raise SetupError('Upgrade requires a canonical semantic release identity')
    parts = tuple((0, int(x)) if x.isdigit() else (1, x) for x in identifiers)
    return base + (0, parts)


def publish_backup(destination, contents):
    fd, name = tempfile.mkstemp(dir=destination.parent, prefix='.upgrade-backup-')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        # Same supported owner-only POSIX filesystem as setup state. Publish
        # a complete inode without replacing a concurrently created backup.
        os.link(name, destination)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def check_upgradable(config):
    # Pre-release installers kept the signing keys on disk and have no Key Vault
    # or per-app identities. Their deployments are reinstalled, not upgraded.
    if not all(config.get(k) for k in ('keyVaultName', 'coreIdentityName', 'runtimeIdentityName')):
        raise SetupError('This deployment was made by a pre-release installer that kept its keys outside Key Vault, '
                         'and it cannot be upgraded. Install a new deployment with this package instead.')


def upgradable_phase(config, state):
    # Deployed and verified, or deployed but failing verification (a newer release may fix that).
    return state['phase'] == 'infrastructure_verified' or (
        state['phase'] == 'deployed' and (not custom_hostnames(config) or state.get('domainVerified')))


def config_for_phase(directory):
    return read_json(directory / 'deployment.config.json')


def select_upgrade(args, directory):
    if not args.backup_confirmed:
        raise SetupError('Upgrade requires --backup-confirmed after backing up the database, attachments and original signing material')
    if not args.previous_package:
        raise SetupError('upgrade requires --previous-package PATH to the retained original installer package')
    previous_root = Path(args.previous_package).resolve()
    if previous_root == ROOT:
        raise SetupError('Use the new target package for upgrade and retain the previous package separately')
    import importlib.util
    spec = importlib.util.spec_from_file_location('mentra_previous_installer', previous_root / 'installer/setup.py')
    if not spec or not spec.loader:
        raise SetupError('Cannot load the retained previous installer')
    previous = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(previous)
    config, state, old_release = previous.load(directory)
    check_upgradable(config)
    if not upgradable_phase(config, state):
        raise SetupError('Verify the current deployment with its original package before upgrade')
    target = check_release()
    if release_version(target) < release_version(old_release):
        raise SetupError('Release downgrade is refused: image rollback does not roll back database migrations')
    if target['releaseTag'] == old_release['releaseTag'] and target['sourceImage'] != old_release['sourceImage']:
        raise SetupError('A coordinated release identity cannot change its image digest')
    if digest(ROOT / 'release.json') == state['releaseHash']:
        raise SetupError('This package is already selected; run setup again to continue.')
    updated = dict(config, **{k: target[k] for k in ('sourceImage', 'releaseTag', 'managedMiniapps', 'clientMinVersion')},
                   clientRecommendedVersion=target['clientMinVersion'])
    preflight(updated, require_identity=True)
    # Keep the exact original bytes and state before publishing the new pins.
    # This snapshot supports diagnosis, not automatic database/image downgrade.
    backup = directory / 'upgrades' / digest(ROOT / 'release.json')
    backup.mkdir(parents=True, mode=0o700, exist_ok=True)
    if backup.is_symlink() or backup.stat().st_uid != os.getuid() or backup.stat().st_mode & 0o077:
        raise SetupError('Upgrade backup directory must be owner-only and not a symlink')
    for name in ('deployment.config.json', 'state.json'):
        destination = backup / name
        original = (directory / name).read_bytes()
        if destination.exists():
            if destination.is_symlink() or destination.read_bytes() != original:
                raise SetupError('Upgrade backup conflicts with original state; never overwrite recovery evidence')
        else:
            publish_backup(destination, original)
    temporary = directory / 'upgrade.update.json'
    write_json(temporary, updated)
    summary = {'fromRelease': old_release['releaseTag'], 'toRelease': target['releaseTag'],
               'fromImage': old_release['sourceImage'], 'toImage': target['sourceImage'], 'backup': str(backup)}
    write_json(directory / 'upgrade.pending.json', {
        'previousConfig': config, 'updatedConfig': updated, 'previousReleaseHash': state['releaseHash'],
        'targetReleaseHash': digest(ROOT / 'release.json'), 'previousConfigHash': digest(directory / 'deployment.config.json'),
        'updatedConfigHash': digest(temporary), 'summary': summary})
    temporary.unlink()
    recover_upgrade(directory, config, state)
    return ({'status': 'upgrade_ready', **summary,
                'next': 'Run setup again with this package, then verify employee sign-in, Calls and report retrieval. Original keys and resource bindings are retained. Retain both packages and your database/files backup.'})


def recover_configuration(directory, config, state):
    journal = directory / 'configuration.pending.json'
    if not journal.exists():
        return
    pending = read_json(journal)
    previous = pending['previousConfig']
    changes = pending['changes']
    if not changes or set(changes) - UPDATABLE_KEYS:
        raise SetupError('Unsupported pending configuration update')
    updated = dict(previous, **changes)
    # Only the distribution endpoint, administrator allowlist and Teams Graph
    # settings can change. Never adopt resource bindings, release pins, or other edits.
    if (config not in (previous, updated)
            or state.get('configHash') not in (None, pending['previousConfigHash'], pending['updatedConfigHash'])
            or any(previous.get(k) != state['binding'].get(k) for k in BINDING_KEYS)):
        raise SetupError('Pending configuration update conflicts with saved configuration; restore the original files')
    write_json(directory / 'deployment.config.json', updated)
    config.update(updated)
    checkpoint(directory, state, state['phase'], configHash=pending['updatedConfigHash'] if state.get('configHash') else None)
    journal.unlink()


def update_configuration(directory, config, state, **changes):
    previous = dict(config)
    updated = dict(config, **changes)
    temporary = directory / 'configuration.update.json'
    write_json(temporary, updated)
    pending = {'previousConfig': previous, 'changes': changes,
               'previousConfigHash': digest(directory / 'deployment.config.json'),
               'updatedConfigHash': digest(temporary)}
    write_json(directory / 'configuration.pending.json', pending)
    temporary.unlink()
    recover_configuration(directory, config, state)


def configure_mirror(args, directory, config, state):
    if not args.mirror:
        raise SetupError('configure-mirror requires --mirror REGISTRY.azurecr.io/REPOSITORY')
    updated = dict(config, sourceRegistryMirror=args.mirror)
    check_source_image(updated)
    update_configuration(directory, config, state, sourceRegistryMirror=args.mirror)
    return ({'status': 'mirror_configured', 'image': config['sourceImage'],
                'next': 'Run setup again. The release digest and deployed resource settings are unchanged.'})


def emit(args, value):
    if args.json:
        print(json.dumps(value, indent=2))
    elif isinstance(value, dict):
        for key, item in value.items():
            print(f'{key}: {json.dumps(item) if isinstance(item, (list, dict)) else item}')
    else:
        print(value)


# Azure region -> Azure Communication Services data location.
DATA_LOCATIONS = {'canada': 'Canada', 'brazil': 'Brazil', 'uk': 'UK', 'australia': 'Australia', 'japan': 'Japan',
                  'korea': 'Korea', 'india': 'India', 'uae': 'UAE', 'southafrica': 'Africa', 'eastasia': 'Asia Pacific',
                  'southeastasia': 'Asia Pacific', 'europe': 'Europe', 'france': 'Europe', 'germany': 'Europe',
                  'norway': 'Europe', 'switzerland': 'Europe', 'sweden': 'Europe', 'poland': 'Europe', 'italy': 'Europe',
                  'spain': 'Europe', 'austria': 'Europe', 'belgium': 'Europe', 'denmark': 'Europe', 'finland': 'Europe',
                  'israel': 'Europe', 'qatar': 'UAE', 'newzealand': 'Australia', 'malaysia': 'Asia Pacific',
                  'indonesia': 'Asia Pacific', 'taiwan': 'Asia Pacific', 'chile': 'Brazil'}
# Settings recovered from Azure's record of the last deployment when the local folder was lost.
RESTORED_KEYS = ('registryName', 'keyVaultName', 'environmentName', 'runtimeName', 'coreName', 'coreIdentityName',
                 'runtimeIdentityName', 'communicationName', 'location', 'tenantId', 'coreApiClientId', 'mobileClientId', 'coreAdminEmails', 'workspaceHostname',
                 'workspaceCertificateName', 'additionalWorkspaceDomains', 'displayName', 'communicationDataLocation',
                 'teamsGraphTenantId', 'teamsGraphClientId', 'teamsGraphOrganizerId', 'verifiedEmailDomains', 'adminPortalSignIn',
                 'miniappConfiguration', 'miniappVariants', 'allowedGlassesModels', 'telemetryEnabled', 'privacyPolicyUrl',
                 'termsOfServiceUrl', 'documentationUrl', 'supportUrl', 'reportStorageAccountName', 'virtualNetworkName',
                 'fleet', 'portalHostname', 'fleetArchive', 'coreAdminEmailDomains')
# Restored even when empty: an empty value there is a deliberate choice.
RESTORED_AS_IS = ('managedMiniappDirectory',)


def data_location(region):
    return next((value for key, value in DATA_LOCATIONS.items() if key in region), 'United States')


def clean_answer(key, value):
    value = (value or '').strip()
    if key in ('subscriptionId', 'tenantId'):
        value = value.lower()
        return value if GUID.fullmatch(value) else None
    if key == 'displayName':
        return value or None
    if key == 'deploymentId':
        return value if re.fullmatch(r'[a-z][a-z0-9-]{2,17}[a-z0-9]', value) and '--' not in value else None
    if key == 'location':
        value = value.lower().replace(' ', '')
        return value if re.fullmatch(r'[a-z0-9]+', value) else None
    if key == 'atlasPrivateLinkServiceId':
        return value if not value or ATLAS_SERVICE.fullmatch(value) else None
    if key in ('workspaceHostname', 'portalHostname'):
        value = re.sub(r'^https?://', '', value.lower()).rstrip('/')
        if value and (not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}', value) or len(value) > 253
                      or value.count('.') < 2):
            return None
        return value
    return value


def email_domains(value):
    """The organization's email domains in the form Core requires. A SetupError names any value refused."""
    if isinstance(value, str):
        value = value.replace(',', ' ').split()
    if not isinstance(value, list) or not all(isinstance(domain, str) for domain in value):
        raise SetupError('Email domains must be a list of domain names, such as ["acme.com"].')
    domains = []
    for domain in (item.strip() for item in value):
        if domain.endswith('.'):
            raise SetupError(f'Email domain "{domain}" ends with a dot; enter it without the dot.')
        if domain != domain.lower():
            raise SetupError(f'Email domain "{domain}" must be lowercase: {domain.lower()}')
        if len(domain) > 253 or '.' not in domain or not all(DOMAIN_LABEL.fullmatch(label) for label in domain.split('.')):
            raise SetupError(f'"{domain}" is not an email domain such as acme.com: use letters, digits and hyphens, '
                             'with at least one dot.')
        if any(domain == mentra or domain.endswith('.' + mentra) for mentra in MENTRA_EMAIL_DOMAINS):
            raise SetupError(f'"{domain}" is a Mentra domain; list only your organization\'s email domains.')
        if domain in domains:
            raise SetupError(f'Email domain "{domain}" is listed twice.')
        domains.append(domain)
    if not domains:
        raise SetupError('Enter at least one email domain, such as acme.com.')
    return domains


def suggested_email_domain(account):
    # The signed-in administrator's own domain, unless they are a guest here.
    name = (account.get('user') or {}).get('name') or ''
    if '@' not in name or '#ext#' in name.lower():
        return ''
    try:
        return email_domains([name.rsplit('@', 1)[1].lower()])[0]
    except SetupError:
        return ''


def ask_email_domains(default=''):
    while True:
        answer = input(EMAIL_DOMAINS_PROMPT + (f' [{default}]' if default else '') + ': ').strip() or default
        try:
            return email_domains(answer)
        except SetupError as error:
            print(f'  {error}')


ANSWER_HELP = {'subscriptionId': 'an Azure subscription ID (a UUID)', 'tenantId': 'a Microsoft Entra tenant ID (a UUID)',
               'displayName': 'a company name', 'deploymentId': '4-19 lowercase letters, digits or single hyphens, starting with a letter',
               'location': 'an Azure region such as westus2 or westeurope',
               'workspaceHostname': 'a subdomain such as mentra.example.com, or nothing',
               'portalHostname': 'a subdomain such as portal.example.com (not the workspace address), or nothing',
               'atlasPrivateLinkServiceId': 'the resource ID /subscriptions/.../providers/Microsoft.Network/privateLinkServices/pls_..., '
                                            'or nothing'}


def subscription_visible(subscription):
    return subprocess.run(['az', 'account', 'show', '--subscription', subscription, '--output', 'none'],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def existing_deployment(subscription, group, name):
    """The owner and last deployment settings of this deployment, if an earlier setup made it."""
    def az(*argv):
        result = subprocess.run(['az', *argv, '--subscription', subscription, '--output', 'json'],
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            return json.loads(result.stdout or 'null') if result.returncode == 0 else None
        except ValueError:
            return None
    tags = az('group', 'show', '--name', group, '--query', 'tags')
    tags = tags if isinstance(tags, dict) else {}
    owner = tags.get('mentraInstallerOwner', '')
    if tags.get('mentraDeploymentId') != name or not GUID.fullmatch(owner):
        return None
    parameters = az('deployment', 'group', 'show', '--resource-group', group, '--name', 'mentra-private',
                    '--query', 'properties.parameters')
    parameters = parameters if isinstance(parameters, dict) else {}
    return {'owner': owner, 'release': tags.get('mentraRelease', ''), 'group': group,
            'settings': {k: v['value'] for k, v in parameters.items() if isinstance(v, dict) and 'value' in v}}


def init(args, directory):
    # A config without state is what an interrupted init leaves; start it again.
    if (directory / 'state.json').exists():
        raise SetupError('Setup directory already initialized. Use status, install, or resume.')
    release = check_release()
    inputs = read_json(args.config) if args.config else {}
    allowed = set(read_json(ROOT / 'deployment.config.example.json')) | {'subscriptionId'}
    if not isinstance(inputs, dict) or set(inputs) - allowed:
        raise SetupError('Initialization accepts only documented configuration fields; secrets are created in Key Vault.')
    if any(inputs.get(k) for k in ('teamsGraphClientId', 'teamsGraphOrganizerId', 'teamsGraphTenantId')):
        # Meeting creation needs its secret in the vault, which exists only after installation.
        raise SetupError('Leave the teamsGraph settings out of --config; after installation, set up meeting creation '
                         'with setup.sh configure-teams.')
    placeholders = [k for k, v in inputs.items() if isinstance(v, str) and re.search(r'<[^>]*>', v)]
    if placeholders:
        raise SetupError('Replace the example placeholders in --config: ' + ', '.join(sorted(placeholders)))
    interactive = sys.stdin.isatty() and not getattr(args, 'yes', False)
    account = signed_in_account() if interactive else {}
    if account:
        print(f"Signed in to Azure as {account.get('user', {}).get('name', 'unknown')}, "
              f"subscription {account.get('name')} ({account.get('id')}).")
    # Defaults come from the current Azure login only when a person can review them.
    prompts = [('subscriptionId', 'Azure subscription ID', account.get('id', '')),
               ('tenantId', 'Microsoft Entra tenant ID', account.get('tenantId', '')),
               ('displayName', 'Company name, as employees will see it', ''),
               ('deploymentId', 'Short deployment name (lowercase letters, digits, hyphens)', None),
               ('location', 'Azure region', 'westus2'),
               ('workspaceHostname', 'Custom web address, e.g. mentra.example.com (Enter to use an Azure address)', ''),
               ('atlasPrivateLinkServiceId', 'MongoDB Atlas private endpoint service resource ID (see "The database" in '
                'customer-setup.md; Enter if your database is not Atlas)', '')]
    if getattr(args, 'fleet', False) or inputs.get('fleet'):
        prompts.append(('portalHostname', 'Custom web address for Mentra Portal, e.g. portal.example.com (Enter to use an '
                        'Azure address)', ''))
    for key, label, default in prompts:
        if key == 'deploymentId' and default is None:
            default = suggested_deployment_id(inputs.get('displayName', ''))
        if key == 'tenantId' and interactive and inputs.get('subscriptionId') not in ('', account.get('id')):
            # Suggest the tenant of the subscription actually chosen.
            chosen = subprocess.run(['az', 'account', 'show', '--subscription', inputs['subscriptionId'], '--query', 'tenantId',
                                     '--output', 'tsv'], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            default = chosen.stdout.strip() if chosen.returncode == 0 else ''
        if key in inputs:
            value = clean_answer(key, inputs[key])
            if value is None:
                raise SetupError(f'{key} in --config must be {ANSWER_HELP[key]}.')
            inputs[key] = value
            continue
        if not interactive:
            if key in ('location', 'workspaceHostname', 'portalHostname', 'atlasPrivateLinkServiceId'):
                inputs[key] = default
                continue
            raise SetupError(f'{key} is required in --config for unattended initialization')
        while True:
            value = clean_answer(key, input(label + (f' [{default}]' if default else '') + ': ') or (default or ''))
            if value is not None:
                inputs[key] = value
                break
            print(f'  Please enter {ANSWER_HELP[key]}.')
    # Organization Admins sign in to the admin portal with an email in one of these.
    domains = getattr(args, 'email_domains', None) or inputs.get('verifiedEmailDomains')
    if domains is not None:
        inputs['verifiedEmailDomains'] = email_domains(domains)
    elif interactive:
        inputs['verifiedEmailDomains'] = ask_email_domains(suggested_email_domain(account))
    else:
        raise SetupError('verifiedEmailDomains is required in --config for unattended initialization: '
                         'the email domains your Entra directory issues, such as ["acme.com"].')
    if inputs.get('subscriptionId') is None or not GUID.fullmatch(inputs.get('subscriptionId', '')):
        raise SetupError('subscriptionId must be a UUID')
    if inputs.get('portalHostname') and inputs['portalHostname'] == inputs.get('workspaceHostname'):
        raise SetupError('Mentra Portal needs a web address of its own, not the workspace address.')
    for key in ('coreApiClientId', 'mobileClientId'):
        if inputs.get(key):
            inputs[key] = inputs[key].strip().lower()
    subscription = inputs['subscriptionId']
    if not subscription_visible(subscription):
        raise SetupError(f'Your Azure login cannot use subscription {subscription}. Check the ID, or run az login.')
    name = inputs['deploymentId']
    group = inputs.get('resourceGroup') or f'rg-{name}'
    earlier = existing_deployment(subscription, group, name)
    if earlier:
        # The local setup folder was lost; Azure still knows this deployment.
        print(f'Found deployment {name} in resource group {group}, made by an earlier setup whose files are not here.')
        if not confirm('Continue managing that deployment?', True, interactive):
            raise SetupError('Choose a different deployment name to create a separate deployment.')
        if earlier['release'] and earlier['release'] != release['releaseTag']:
            if release_version(release) < release_version({'releaseTag': earlier['release']}):
                raise SetupError(f"That deployment runs {earlier['release']}, newer than this package "
                                 f"({release['releaseTag']}). Run the install command again for the latest package.")
            print(f"  It runs {earlier['release']}; continuing upgrades it to {release['releaseTag']}.")
            if not (getattr(args, 'backup_confirmed', False) or confirm(
                    'Have you backed up the database and report files, and are you ready to upgrade?', False, interactive)):
                raise SetupError('Back up first, then run setup again (or pass --backup-confirmed).')
    ownership = earlier['owner'] if earlier else str(uuid.uuid4())
    config = read_json(ROOT / 'deployment.config.example.json')
    config.update(inputs)
    config['deploymentName'] = 'mentra-private'
    if getattr(args, 'fleet', False):
        config['fleet'] = True
    fleet_settings(config, release)
    config.update(sourceImage=release['sourceImage'], releaseTag=release['releaseTag'],
                  managedMiniapps=release['managedMiniapps'], clientMinVersion=release['clientMinVersion'],
                  clientRecommendedVersion=release['clientMinVersion'])
    defaults = dict(resourceGroup=group, registryName=name.replace('-', '') + ownership.replace('-', '')[:8],
                    environmentName=f'cae-{name}', runtimeName=f'ca-{name}', coreName=f'ca-{name}-core',
                    coreIdentityName=f'id-{name}-core', runtimeIdentityName=f'id-{name}-runtime',
                    communicationName=f'{name}-acs-{ownership[:8]}', virtualNetworkName=f'vnet-{name}',
                    keyVaultName='kv' + name.replace('-', '')[:14] + ownership.replace('-', '')[:8],
                    communicationDataLocation=data_location(config['location']),
                    coreApiClientId='', mobileClientId='', coreAdminEmails='',
                    privacyPolicyUrl='', termsOfServiceUrl='')
    for key, value in defaults.items():
        config[key] = inputs.get(key, value)
    deployed = earlier['settings'] if earlier else {}
    for key in RESTORED_KEYS:
        if deployed.get(key) not in (None, ''):
            config[key] = deployed[key]
    for key in RESTORED_AS_IS:
        if key in deployed:
            config[key] = deployed[key]
    if earlier and not deployed.get('virtualNetworkName'):
        # Its Container Apps environment is outside any network and cannot be moved into one.
        if inputs.get('virtualNetworkName') or inputs.get('atlasPrivateLinkServiceId'):
            raise SetupError('That deployment was created without a private network, and setup cannot move it into one '
                             '(see "Connecting Atlas privately" in customer-setup.md). Leave virtualNetworkName and '
                             'atlasPrivateLinkServiceId out.')
        config.update(virtualNetworkName='', atlasPrivateLinkServiceId='')
    # An explicit list wins, even an empty one: given now, else the deployment's own.
    if 'approvedSystemMiniapps' in inputs:
        config['approvedSystemMiniapps'] = inputs['approvedSystemMiniapps']
    elif 'approvedSystemMiniapps' in deployed:
        config['approvedSystemMiniapps'] = deployed['approvedSystemMiniapps']
    else:
        config['approvedSystemMiniapps'] = ['com.mentra.settings', 'com.mentra.feedback']
    validate_resource_names(config)
    tags = inputs.get('resourceTags') or {}
    if not isinstance(tags, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in tags.items()):
        raise SetupError('resourceTags in --config must map tag names to text values.')
    # The deployment's own tags (for example ones a policy requires) come back too.
    restored = deployed.get('resourceTags') if isinstance(deployed.get('resourceTags'), dict) else {}
    config['resourceTags'] = dict(restored, **tags, mentraDeploymentId=name, mentraInstallerOwner=ownership)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_json(directory / 'deployment.config.json', config)
    state = dict(schemaVersion=1, deploymentId=name, releaseHash=digest(ROOT / 'release.json'),
                 binding={k: config.get(k) for k in BINDING_KEYS},
                 owner=ownership, phase='initialized', createdAt=now(), secretsCreated=False, checks={}, outputs={})
    if earlier:
        state['recoveredAt'] = now()
        hosts = custom_hostnames(config)
        if hosts and all(deployed.get(key) == config.get(key) for key in ('workspaceHostname', 'portalHostname')
                         if config.get(key)):
            # The custom addresses are already live; keep them bound through the next rollout.
            state.update(dns=dns_records(config), domainVerified=True)
    write_json(directory / 'state.json', state)
    return {'status': 'initialized', 'directory': str(directory), 'next': 'Run setup.sh to continue.'}


def validate_resource_names(config):
    mirror = config.get('sourceRegistryMirror', '')
    if not isinstance(mirror, str) or (mirror and not re.fullmatch(r'[a-z0-9]+\.azurecr\.io/[a-z0-9]+(?:[._/-][a-z0-9]+)*', mirror)):
        raise SetupError('Invalid Azure source registry mirror')
    patterns = {'registryName': r'[a-z0-9]{5,50}', 'resourceGroup': r'[a-zA-Z0-9_-]{1,90}',
                'runtimeName': r'[a-z][a-z0-9-]{0,29}[a-z0-9]', 'coreName': r'[a-z][a-z0-9-]{0,29}[a-z0-9]',
                'environmentName': r'[a-zA-Z0-9-]{2,60}', 'coreIdentityName': r'[a-zA-Z0-9_-]{2,128}',
                'runtimeIdentityName': r'[a-zA-Z0-9_-]{2,128}',
                'communicationName': r'[a-zA-Z0-9-]{2,63}', 'location': r'[a-z0-9]{2,40}',
                'keyVaultName': r'[a-zA-Z][a-zA-Z0-9-]{1,22}[a-zA-Z0-9]'}
    for key, pattern in patterns.items():
        if not isinstance(config.get(key), str) or not re.fullmatch(pattern, config[key]):
            raise SetupError(f'Invalid Azure resource name: {key}')
    if config.get('reportStorageAccountName') and not re.fullmatch(r'[a-z0-9]{3,24}', config['reportStorageAccountName']):
        raise SetupError('Invalid Azure resource name: reportStorageAccountName')


def check_openssl():
    # macOS ships LibreSSL, which may exist but cannot generate our Ed25519 keys.
    # Exercise the exact key algorithm before creating any Azure resources.
    with tempfile.TemporaryDirectory(prefix='mentra-openssl-') as directory:
        result = subprocess.run(['openssl', 'genpkey', '-algorithm', 'ED25519',
                                 '-out', str(Path(directory) / 'key.pem')],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise SetupError('OpenSSL must support Ed25519 key generation. Use Azure Cloud Shell Bash, '
                         'or install OpenSSL 3 and put it first on PATH.')


class NoRegistryRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def check_source_image(config, image=None):
    # The release's Mentra Cloud image (through the mirror when one is set), or
    # another image of the release, read from its own registry.
    username = os.environ.get('SOURCE_REGISTRY_USERNAME', '')
    password = os.environ.get('SOURCE_REGISTRY_PASSWORD', '')
    if bool(username) != bool(password):
        raise SetupError('Set both SOURCE_REGISTRY_USERNAME and SOURCE_REGISTRY_PASSWORD for a private image.')
    # Accept the official GHCR source or a customer-approved ACR mirror, always
    # with the release's unchanged digest. Never follow authentication URLs or
    # redirects supplied by a registry. Credentials exist only in memory.
    opener = urllib.request.build_opener(NoRegistryRedirects())
    token_headers = {}
    if username:
        encoded = base64.b64encode((username + ':' + password).encode()).decode()
        token_headers['Authorization'] = 'Basic ' + encoded
    mirror = config.get('sourceRegistryMirror', '')
    if mirror and not re.fullmatch(r'[a-z0-9]+\.azurecr\.io/[a-z0-9]+(?:[._/-][a-z0-9]+)*', mirror):
        raise SetupError('sourceRegistryMirror must be an Azure registry/repository without a tag, digest or credentials.')
    registry, repository = (image.split('@', 1)[0] if image else mirror or 'ghcr.io/mentra-community/mentra-cloud').split('/', 1)
    token_path = '/token' if registry == 'ghcr.io' else '/oauth2/token'
    token_url = 'https://' + registry + token_path + '?service=' + registry + '&scope=' + urllib.parse.quote('repository:' + repository + ':pull', safe='')
    try:
        with opener.open(urllib.request.Request(token_url, headers=token_headers), timeout=30) as response:
            data = json.load(response)
            token = data.get('token') or data['access_token']
        pin = (image or config['sourceImage']).split('@', 1)[1]
        url = 'https://' + registry + '/v2/' + repository + '/manifests/' + pin
        headers = {'Authorization': 'Bearer ' + token,
                   'Accept': 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, '
                             'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'}
        with opener.open(urllib.request.Request(url, headers=headers), timeout=30) as response:
            if response.headers.get('Docker-Content-Digest') != pin:
                raise SetupError('Source registry did not confirm the pinned image digest.')
    except (urllib.error.URLError, OSError, ValueError, KeyError):
        if image:
            raise SetupError('Cannot read Mentra Portal and MFM, the private images Fleet runs. Obtain package read access '
                             'from Mentra and set SOURCE_REGISTRY_USERNAME and SOURCE_REGISTRY_PASSWORD in this shell, then '
                             'run setup again. No Azure resources are changed by this image-access check.') from None
        raise SetupError('Cannot read the pinned release image. '
                         'For a private release, obtain package read access or an approved ACR mirror from Mentra and set '
                         'SOURCE_REGISTRY_USERNAME and SOURCE_REGISTRY_PASSWORD in this shell. '
                         'Run configure-mirror --mirror REGISTRY.azurecr.io/REPOSITORY to correct the distribution endpoint, then run setup again. '
                         'No Azure resources are changed by this image-access check.') from None
    return 'authenticated' if username else 'public'


def preflight(config, require_identity=False):
    missing = [tool for tool in ('az', 'bash', 'jq', 'curl', 'openssl') if not shutil.which(tool)]
    if missing:
        raise SetupError('Missing tools: ' + ', '.join(missing) + '. Use Azure Portal → Cloud Shell → Bash.')
    check_openssl()
    account = azure(config, 'account', 'show')
    if account['id'].lower() != config['subscriptionId'].lower() or account['tenantId'].lower() != config['tenantId'].lower():
        raise SetupError('Azure login tenant/subscription does not match this deployment. Run az login --tenant TENANT_ID.')
    if account.get('state') != 'Enabled':
        raise SetupError('Azure subscription is not enabled')
    if require_identity and not all(GUID.fullmatch(config.get(k, '')) for k in ('coreApiClientId', 'mobileClientId')):
        raise SetupError('Entra registrations are missing. Run configure-entra before install, or supply existing customer app IDs with init --config.')
    providers = {p: azure(config, 'provider', 'show', '--namespace', p)['registrationState'] for p in PROVIDERS}
    missing = [p for p, value in providers.items() if value != 'Registered']
    if missing:
        raise SetupError('Register these providers, wait for Registered, then run setup again: ' + ', '.join(missing))
    groups = azure(config, 'group', 'list')
    group = next((g for g in groups if g['name'].lower() == config['resourceGroup'].lower()), None)
    if group and group.get('tags', {}).get('mentraInstallerOwner') != config['resourceTags']['mentraInstallerOwner']:
        raise SetupError('Resource group already exists and is not owned by this installer. Choose a new group; automatic adoption is refused.')
    source_access = 'checked before install'
    if require_identity:
        staged = False
        if group:
            # Resume can proceed during an upstream outage once the exact
            # release is staged. An owned group alone never proves that.
            result = subprocess.run(['az', 'acr', 'manifest', 'show-metadata', '--registry', config['registryName'],
                                     '--name', 'mentra-cloud-enterprise:' + config['releaseTag'],
                                     '--subscription', config['subscriptionId'], '--output', 'json'],
                                    text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if result.returncode == 0:
                try:
                    staged = json.loads(result.stdout).get('digest') == config['sourceImage'].split('@', 1)[1]
                except ValueError:
                    pass
        source_access = 'verified in customer registry' if staged else check_source_image(config)
        if config.get('fleet'):
            for image in fleet_settings(config, check_release()).values():
                if isinstance(image, str) and image.startswith('ghcr.io/'):
                    check_source_image(config, image)
    return {'tenant': account['tenantId'], 'subscription': account['id'], 'providers': providers,
            'sourceImageAccess': source_access,
            'resourceGroup': 'owned' if group else 'new',
            'teamsSetup': 'Run check-teams --teams-user EMPLOYEE_OBJECT_ID before installation. Guest joining needs no employee Teams license; meeting creation needs Graph consent, an organizer license and a Teams access policy.',
            'permissionNote': 'Azure Owner, or Contributor plus RBAC assignment permission, is required. Install runs ARM validation before deployment. Some policy/quota constraints are only evaluated when Azure provisions resources.'}


def environment(config):
    env = {k: v for k, v in os.environ.items() if not k.startswith(('MENTRA_ADMIN_TOKEN', 'MENTRA_CALL_', 'TEAMS_GRAPH_'))}
    env['MENTRA_SUBSCRIPTION_ID'] = config['subscriptionId']
    env['MENTRA_EXPECTED_TENANT_ID'] = config['tenantId']
    env['MENTRA_GROUP_PREPARED'] = 'true'
    env['MENTRA_SKIP_SMOKE'] = 'true'
    env['MENTRA_REQUIRE_CALL'] = 'true'
    # Call is served under its variant's package name when the deployment renames it.
    env['MENTRA_REQUIRED_CALL_PACKAGE'] = ((config.get('miniappVariants') or {}).get('com.mentra.call') or {}).get(
        'packageName') or 'com.mentra.call'
    return env


def checkpoint(directory, state, phase, **values):
    state.update(values, phase=phase, updatedAt=now())
    write_json(directory / 'state.json', state)


def fleet_settings(config, release):
    """Mentra Portal's and MFM's apps, identities and images for deploy.sh; nothing without Fleet."""
    if not config.get('fleet'):
        return {}
    if not all(key in release for key in FLEET_IMAGES):
        raise SetupError('This release has no Mentra Portal or MFM images, so it cannot install Fleet. '
                         'Run the install command for a release that has them.')
    name = config['deploymentId']
    names = dict(portalName=f'ca-{name}-portal', fleetName=f'ca-{name}-fleet', fleetWorkerName=f'ca-{name}-fleet-wk',
                 portalIdentityName=f'id-{name}-portal', fleetIdentityName=f'id-{name}-fleet')
    return dict({key: config.get(key) or value for key, value in names.items()},
                **{key: release[key] for key in FLEET_IMAGES})


def script_config(config, **overrides):
    """The configuration every deploy.sh call gets: the saved one with the release's Fleet settings, which come from
    release.json (checked by load()) and are not saved settings."""
    fleet = fleet_settings(config, check_release()) if config.get('fleet') else {}
    return dict(config, **fleet, **overrides)


def deploy(directory, config, state, custom_domains):
    # The first deployment of a custom address runs without it: Azure binds a hostname only once its DNS points at an
    # app that exists.
    hosts = {} if custom_domains else {'workspaceHostname': '', 'portalHostname': ''}
    write_json(directory / 'effective.config.json', script_config(config, **hosts))
    output = run(['bash', str(ROOT / 'scripts/deploy.sh'), str(directory / 'effective.config.json')], env=environment(config),
                 explain=True)
    # Helpers may print progress before the final output; parse only the final
    # ARM outputs object, and retain an allowlist of public outputs.
    decoder = json.JSONDecoder()
    candidates = []
    for match in re.finditer(r'(?m)^\{', output):
        try:
            value, _ = decoder.raw_decode(output[match.start():])
            if 'workspaceOrigin' in value:
                candidates.append(value)
        except ValueError:
            pass
    if not candidates:
        raise SetupError('Deployment completed without recognized public outputs. Inspect Azure Portal, then run setup again.')
    outputs = {k: v['value'] for k, v in candidates[-1].items() if k in
               ('workspaceOrigin', 'coreOrigin', 'portalOrigin', 'generatedRuntimeHostname', 'generatedCoreHostname',
                'customDomainVerificationId', 'communicationResourceId', 'registryLoginServer', 'keyVaultName')}
    checkpoint(directory, state, 'deployed', outputs=outputs)
    # Lets setup continue this deployment from another computer (see init).
    azure(config, 'group', 'update', '--name', config['resourceGroup'], '--set', f"tags.mentraRelease={config['releaseTag']}")
    return outputs


def custom_hostnames(config):
    """The custom addresses, each with the app it points at: the workspace's on Runtime, and with Fleet Mentra Portal's."""
    hosts = []
    if config.get('workspaceHostname'):
        hosts.append((config['workspaceHostname'], config.get('runtimeName')))
    if config.get('fleet') and config.get('portalHostname'):
        hosts.append((config['portalHostname'], config.get('portalName') or f"ca-{config['deploymentId']}-portal"))
    return hosts


def dns_records(config):
    records = []
    for host, app_name in custom_hostnames(config):
        app = azure(config, 'containerapp', 'show', '--name', app_name, '--resource-group', config['resourceGroup'])
        records += [{'type': 'CNAME', 'name': host, 'value': app['properties']['configuration']['ingress']['fqdn'], 'proxy': False},
                    {'type': 'TXT', 'name': 'asuid.' + host, 'value': app['properties']['customDomainVerificationId']}]
    return records


def dns_handoff(directory, config, state):
    records = dns_records(config)
    write_json(directory / 'dns-records.json', {'records': records, 'instructions':
               'Ask your DNS admin to add these records with DNS-only routing. Leave all mail/MX records unchanged. Run setup again once they resolve.'})
    checkpoint(directory, state, 'awaiting_dns', dns=records)
    return records


def check_dns(config, state):
    if not shutil.which('dig'):
        raise SetupError('dig is required for DNS verification; Azure Cloud Shell includes it.')
    for record in state['dns']:
        if record['type'] == 'CNAME':
            matches = run(['dig', '+short', 'CNAME', record['name']]).strip().rstrip('.').lower() == record['value'].lower()
        else:
            matches = run(['dig', '+short', 'TXT', record['name']]).replace('"', '').strip() == record['value']
        if not matches:
            raise SetupError('DNS records do not match dns-records.json yet. Confirm DNS-only CNAME and asuid TXT, wait, then '
                             'run setup again.')


def configure_azure_dns(args, directory, config, state):
    if not state.get('dns') or not args.dns_zone or not args.dns_resource_group:
        raise SetupError('Complete the first install/DNS handoff, then specify --dns-zone and --dns-resource-group')
    subscription = args.dns_subscription or config['subscriptionId']
    if not GUID.fullmatch(subscription):
        raise SetupError('DNS subscription must be a UUID')
    zone_config = dict(config, subscriptionId=subscription)
    account = azure(zone_config, 'account', 'show')
    if account['tenantId'].lower() != config['tenantId'].lower():
        raise SetupError('DNS subscription must belong to this deployment tenant')
    zone = azure(zone_config, 'network', 'dns', 'zone', 'show', '--name', args.dns_zone,
                 '--resource-group', args.dns_resource_group)
    zone_name = zone['name'].lower().rstrip('.')
    if not all(host.endswith('.' + zone_name) for host, _ in custom_hostnames(config)):
        raise SetupError('Customer hostnames must be subdomains of the selected Azure DNS zone')
    records = azure(zone_config, 'network', 'dns', 'record-set', 'list', '--zone-name', zone['name'],
                    '--resource-group', args.dns_resource_group)
    desired = []
    for record in state['dns']:
        name = record['name'][:-len(zone_name) - 1]
        kind = record['type']
        value = ({'CNAMERecord': {'cname': record['value']}} if kind == 'CNAME'
                 else {'TXTRecords': [{'value': [record['value']]}]})
        existing = next((r for r in records if r['name'].lower() == name.lower()
                         and r['type'].split('/')[-1].upper() == kind), None)
        if existing:
            normalized = {k.lower(): v for k, v in existing.items()}
            actual = {key: normalized.get(key.lower()) for key in value}
            if kind == 'CNAME':
                matches = (actual['CNAMERecord'] or {}).get('cname', '').rstrip('.').lower() == record['value'].lower()
            else:
                matches = any(''.join(r.get('value', [])) == record['value'] for r in actual['TXTRecords'] or [])
            if not matches:
                raise SetupError(f'Azure DNS {kind} record {name} already exists with different content; no records changed')
        else:
            # Check conflicts before creating either record. Conditional creation
            # also refuses a competing operator's record between list and PUT.
            if kind == 'CNAME' and any(r['name'].lower() == name.lower() for r in records):
                raise SetupError('Customer hostname already has another record type; no records changed')
            if kind == 'TXT' and any(r['name'].lower() == name.lower() and r['type'].split('/')[-1].upper() == 'CNAME' for r in records):
                raise SetupError('Verification hostname already has a CNAME record; no records changed')
            desired.append((name, kind, value))
    for name, kind, value in desired:
        body = {'properties': dict(value, TTL=300, metadata={'mentraInstallerOwner': state['owner']})}
        run(['az', 'rest', '--method', 'put', '--url', 'https://management.azure.com' + zone['id'] + '/' + kind + '/' + name + '?api-version=2018-05-01',
             '--headers', 'If-None-Match=*', '--body', json.dumps(body), '--output', 'none'])
    return {'status': 'dns_records_configured', 'next': 'Wait for propagation, then run setup again. Existing records and mail settings were preserved.'}


def ensure_group(config, state, checks=None):
    checks = checks or preflight(config)
    if checks['resourceGroup'] == 'new':
        azure(config, 'group', 'create', '--name', config['resourceGroup'], '--location', config['location'],
              '--tags', *[f'{key}={value}' for key, value in config['resourceTags'].items()])
    return checks


def install(args, directory, config, state):
    # Returns the resulting status; signing keys are created in Key Vault by deploy.sh.
    if state['phase'] == 'deployed' and (not custom_hostnames(config) or state.get('domainVerified')):
        # The final deployment already finished; only its verification remained.
        return verify(args, directory, config, state)
    checks = preflight(config, require_identity=True)
    checkpoint(directory, state, state['phase'], checks=checks)
    write_json(directory / 'effective.config.json', script_config(config))
    run(['bash', str(ROOT / 'scripts/deploy.sh'), '--validate-only', str(directory / 'effective.config.json')],
        env=environment(config), explain=True)
    ensure_group(config, state, checks)
    ensure_portal_certificate(directory, config, state)
    if config.get('teamsGraphClientId') and not vault_get(config, teams_certificate(config['teamsGraphClientId'])):
        # A deployment from before certificates gets its Graph app's certificate on its upgrade.
        ensure_teams_certificate(directory, config, state, config['teamsGraphClientId'])
    ensure_database(args, config)
    domain_verified = state.get('domainVerified', False)
    checkpoint(directory, state, 'deploying', configHash=digest(directory / 'deployment.config.json'))
    if custom_hostnames(config):
        if not state.get('dns'):
            deploy(directory, config, state, False)
            records = dns_handoff(directory, config, state)
            return {'status': 'awaiting_dns', 'records': records, 'next': 'Add the DNS records, then run setup again.'}
        if not args.dns_ready and not domain_verified:
            checkpoint(directory, state, 'awaiting_dns')
            return {'status': 'awaiting_dns', 'records': state['dns'], 'next': 'Run setup again once the DNS records resolve.'}
        check_dns(config, state)
    deploy(directory, config, state, True)
    if custom_hostnames(config):
        checkpoint(directory, state, 'deployed', domainVerified=True)
    return verify(args, directory, config, state)


def verify(args, directory, config, state):
    if state.get('upgrade') and state['phase'] not in ('deployed', 'infrastructure_verified'):
        raise SetupError('Selected upgrade has not completed deployment. Run setup again with the new package before verify.')
    origin = state.get('outputs', {}).get('workspaceOrigin')
    if not origin:
        raise SetupError('No deployment outputs saved. Run setup again first.')
    outputs = state.get('outputs', {})
    deployed = {config.get('workspaceHostname'): origin, config.get('portalHostname'): outputs.get('portalOrigin')}
    if custom_hostnames(config) and (not state.get('domainVerified') or any(
            deployed.get(host) != 'https://' + host for host, _ in custom_hostnames(config))):
        raise SetupError('Final customer domain is not deployed yet. Add the DNS records and run setup again.')
    run(['bash', str(ROOT / 'scripts/smoke-test.sh'), origin], env=environment(config), explain=True)
    # Azure resource administrators need not have Entra license-read rights.
    # Check when possible, but report an unknown result rather than blocking
    # working Core/guest joining or interpreting permission errors as no license.
    try:
        teams = inspect_teams(args, config)
    except SetupError as exc:
        teams = {'teamsSubscription': 'unknown', 'verifiedMeetingCreation': False,
                 'next': str(exc)}
    checkpoint(directory, state, 'infrastructure_verified', verifiedAt=now())
    checkpoint(directory, state, state['phase'], teamsSetupChecks=teams)
    # The deployment runs on certificates now: the client secrets of releases before them go.
    left = retire_client_secrets(config)
    if left:
        checkpoint(directory, state, state['phase'], handoffs=other_handoffs(state, SECRETS_STEP) + [
            {'step': SECRETS_STEP, 'action': 'Setup could not ' + '; '.join(left) + '. Do it, or run setup again.'}])
    elif any(h.get('step') == SECRETS_STEP for h in state.get('handoffs') or []):
        checkpoint(directory, state, state['phase'], handoffs=other_handoffs(state, SECRETS_STEP))
    return {'status': 'infrastructure_verified', 'workspace': origin,
            'teamsSetup': teams,
            'remaining': 'Assign employees in Entra, validate a licensed Teams account and guest fallback on the Mentra App, submit/retrieve feedback. Server smoke tests do not certify device or Teams policy behavior.'}


def inspect_teams(args, config):
    # Installer-operator Graph access only; do not grant the Runtime license
    # inventory permissions or infer Teams identity from an M365 product name.
    # --tenant and --subscription are mutually exclusive for this CLI command.
    guidance = ('Cannot inspect Teams licenses. Ask an Entra administrator with license-read permission to run '
                'check-teams --teams-user EMPLOYEE_OBJECT_ID in this tenant; no license or permission was changed.')
    graph_tenant = config.get('teamsGraphTenantId') or config['tenantId']
    if graph_tenant.lower() != config['tenantId'].lower():
        raise SetupError('Teams Graph must use the deployment Entra tenant for this installer profile. Correct teamsGraphTenantId before checking licenses; another tenant inventory would not verify employee access.')
    try:
        profile = json.loads(run(['az', 'account', 'get-access-token', '--tenant', config['tenantId'],
                                  '--resource-type', 'ms-graph', '--output', 'json']))
        token = profile['accessToken']
    except (SetupError, ValueError, KeyError):
        raise SetupError(guidance) from None
    def graph(path):
        request = urllib.request.Request('https://graph.microsoft.com/v1.0/' + path,
                                        headers={'Authorization': 'Bearer ' + token})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        except (OSError, http.client.HTTPException, ValueError):
            raise SetupError(guidance) from None
    inventory = graph('subscribedSkus')['value']
    teams_products = [s for s in inventory if s.get('capabilityStatus') == 'Enabled'
                      and any(p.get('servicePlanName') == 'TEAMS1' for p in s.get('servicePlans', []))]
    identities = []
    for label, user in (('guest meeting organizer', config.get('teamsGraphOrganizerId')),
                        ('test employee', getattr(args, 'teams_user', None))):
        if not user:
            continue
        licensed = graph('users/' + urllib.parse.quote(user, safe='') + '/licenseDetails')['value']
        has_teams = any(p.get('servicePlanName') == 'TEAMS1' and p.get('provisioningStatus') == 'Success'
                        for sku in licensed for p in sku.get('servicePlans', []))
        identities.append({'role': label, 'teamsLicense': 'enabled' if has_teams else 'missing_or_provisioning',
                           'next': ('Validate meeting creation and ACS exchange; license alone does not prove policy/consent.' if has_teams
                                    else 'Assign a license that includes Microsoft Teams and wait for provisioning. Unlicensed employees may join as guests; guest meeting creation still needs a licensed organizer.')})
    checks = {'teamsSubscription': 'available' if teams_products else 'missing', 'identities': identities,
              'meetingCreationClientConfigured': bool(config.get('teamsGraphClientId')),
              'guestOrganizerConfigured': bool(config.get('teamsGraphOrganizerId')),
              'next': ('Confirm employee/organizer license assignments, Graph OnlineMeetings.ReadWrite.All admin consent, and the Teams application access policy. Joining and creating meetings have different requirements.' if teams_products
                       else 'In Microsoft 365 admin center → Marketplace, choose a plan that includes Teams, then assign it to the intended employee and guest organizer. Business Basic without Teams is insufficient. Guest joining is still available; guest meeting creation needs a licensed organizer.'),
              'verifiedMeetingCreation': False}
    return checks


def check_teams(args, directory, config, state):
    checks = inspect_teams(args, config)
    checkpoint(directory, state, state['phase'], teamsSetupChecks=checks)
    return checks


def execute_admin_script(config, current, owner, script):
    import pty
    code = base64.b64encode(script).decode()
    if not GUID.fullmatch(owner):
        raise SetupError('Invalid saved deployment owner')
    remote = '/app/cloud-v2/packages/core/mentra-admin-' + owner + '.ts'
    command = f'''bun -e "console.log('MENTRA_SCRIPT_READY'); const rl=require('node:readline').createInterface({{input:process.stdin}}); const chunks=[]; const encoded=await new Promise(resolve=>rl.on('line',line=>{{if(line==='MENTRA_SCRIPT_END')resolve(chunks.join(''));else chunks.push(line)}})); rl.close(); await Bun.write('{remote}',Buffer.from(encoded,'base64')); process.argv=['bun','{remote}','{owner}']; await import('{remote}')"'''
    master, slave = pty.openpty()
    try:
        process = subprocess.Popen(['az', 'containerapp', 'exec', '--name', config['coreName'],
                                '--resource-group', config['resourceGroup'], '--subscription', config['subscriptionId'],
                                '--revision', current['properties']['latestReadyRevisionName'],
                                '--command', command], stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                start_new_session=True)
        import time
        import select
        import signal
        start = time.monotonic()
        stdout = b''
        sent = False
        while time.monotonic() - start < 120:
            if select.select([process.stdout], [], [], 1)[0]:
                chunk = os.read(process.stdout.fileno(), 65536)
                stdout += chunk
                if not sent and b'MENTRA_SCRIPT_READY' in stdout:
                    # Both the local PTY and Azure's remote terminal may
                    # have canonical input limits. Keep each line <4 KiB.
                    payload = '\n'.join(code[i:i + 2000] for i in range(0, len(code), 2000)) + '\nMENTRA_SCRIPT_END\n'
                    remaining = payload.encode()
                    while remaining:
                        remaining = remaining[os.write(master, remaining):]
                    sent = True
                if b'MENTRA_ADMIN_END' in stdout or not chunk:
                    break
            if process.poll() is not None:
                break
        # Azure's stdin thread can outlive a finished remote command.
        # Terminate this invocation's process group, never other CLI work.
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                process.terminate()
        process.communicate(timeout=5)
        result = subprocess.CompletedProcess([], process.returncode, stdout.decode(), '')
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        raise SetupError('Admin bootstrap timed out. Retry to retrieve the same saved key; provider output withheld.') from None
    finally:
        os.close(slave)
        os.close(master)
    return result


# The identity installer/admin-key.ts mints the operator key as; keep both in sync.
# An operator key works only while its creator's email is in CLOUD_CORE_ADMIN_EMAILS.
OPERATOR_EMAIL = 'operator@private-cloud.local'
# The installer mints mak_ operator keys. An msk_ administrator key from an earlier
# installer is an operator key too, created by its own address, api-key@<keyId>.local.
OPERATOR_KEY = re.compile(r'(mak|msk)_local_([0-9A-HJKMNP-TV-Z]{26})\.[A-Za-z0-9_-]{43}')
CORE_REVISION_TIMEOUT_SECONDS = 900


def operator_key_creator(prefix, key_id):
    return OPERATOR_EMAIL if prefix == 'mak' else 'api-key@' + key_id + '.local'


def core_admin_emails(current):
    return next((entry.get('value', '') for entry in current['properties']['template']['containers'][0]['env']
                 if entry['name'] == 'CLOUD_CORE_ADMIN_EMAILS'), '')


def admin_allowlist(*values):
    emails = {email.strip() for value in values for email in value.split(',')}
    return ','.join(sorted(email for email in emails if email))


def working_key(credential, allowlist):
    """The saved key's creator when its creator is allowlisted, so Core accepts it; otherwise None."""
    key = OPERATOR_KEY.fullmatch(credential.get('value', ''))
    if not key or credential.get('id') != key.group(2):
        return None
    creator = operator_key_creator(key.group(1), key.group(2))
    listed = {email.strip().lower() for email in allowlist.split(',')}
    return creator if creator.lower() in listed else None


def wait_for_core_allowlist(config, allowlist):
    import time
    deadline = time.monotonic() + CORE_REVISION_TIMEOUT_SECONDS
    while True:
        current = azure(config, 'containerapp', 'show', '--name', config['coreName'], '--resource-group', config['resourceGroup'])
        properties = current['properties']
        if (properties.get('latestReadyRevisionName') == properties.get('latestRevisionName')
                and core_admin_emails(current) == allowlist):
            return current
        if time.monotonic() >= deadline:
            raise SetupError('Core has not finished rolling out the administrator allowlist. Retry bootstrap-admin.')
        time.sleep(10)


def bootstrap_admin(args, directory, config, state):
    # The administrator key lives in Key Vault. Core's own journal returns the
    # same key if this is retried before the Key Vault write completes.
    if not state.get('outputs', {}).get('coreOrigin'):
        raise SetupError('Deploy Core before creating its administrator key')
    current = azure(config, 'containerapp', 'show', '--name', config['coreName'], '--resource-group', config['resourceGroup'])
    deployed = core_admin_emails(current)
    allowlist = admin_allowlist(deployed, config.get('coreAdminEmails', ''), OPERATOR_EMAIL)
    # Preserve the setting in installer configuration so later setup runs retain it.
    if config.get('coreAdminEmails', '') != allowlist:
        update_configuration(directory, config, state, coreAdminEmails=allowlist)
    if deployed != allowlist:
        # Core mints an operator key only for an Organization Admin, so the
        # installer identity must be allowlisted in the revision that runs it.
        azure(config, 'containerapp', 'update', '--name', config['coreName'], '--resource-group', config['resourceGroup'],
              '--set-env-vars', 'CLOUD_CORE_ADMIN_EMAILS=' + allowlist)
        current = wait_for_core_allowlist(config, allowlist)
    saved = vault_get(config, ADMIN_KEY_SECRET)
    credential = {'id': (saved.get('tags') or {}).get('keyId', ''), 'value': saved.get('value', '')} if saved else {}
    creator = working_key(credential, allowlist)
    if creator and admin_key_refused(state['outputs']['coreOrigin'], credential['value']):
        # Allowlisted but refused: revoked in the admin portal, say. admin-key.ts replaces it.
        creator = None
    if creator and config.get('fleet') and admin_key_refused(state['outputs']['coreOrigin'], credential['value'],
                                                             '/api/admin/fleet/overview', 403):
        # Minted before Fleet, so it lacks organization.fleet.administer; admin-key.ts mints one with every scope.
        creator = None
    if not creator:
        # No key yet, a saved key whose creator is not allowlisted, or one Core refuses.
        # Core returns the journaled key while it still works, and mints a mak_ key otherwise.
        result = execute_admin_script(config, current, state['owner'], (ROOT / 'installer/admin-key.ts').read_bytes())
        match = re.search(r'MENTRA_ADMIN_BEGIN(.*?)MENTRA_ADMIN_END', result.stdout, re.S)
        if not match:
            raise SetupError('Core admin bootstrap did not return a credential. Check the selected Core revision; raw output withheld.')
        credential = json.loads(match.group(1))
        creator = working_key(credential, allowlist)
        if not creator:
            raise SetupError('Core returned an invalid administrator credential')
    if not saved or saved.get('value') != credential['value']:
        vault_set(config, ADMIN_KEY_SECRET, credential['value'], keyId=credential['id'])
    check_admin_access(state['outputs']['coreOrigin'], credential['value'])
    checkpoint(directory, state, state['phase'], adminKey={'keyVault': config['keyVaultName'], 'secret': ADMIN_KEY_SECRET,
                                                            'keyId': credential['id'], 'verifiedAt': now()})
    return {'status': 'admin_key_ready', 'keyVault': config['keyVaultName'], 'secret': ADMIN_KEY_SECRET,
            'read': admin_key_command(config),
            'next': 'Use this key as MENTRA_ADMIN_TOKEN to retrieve feedback reports. '
                    'It works while ' + creator + ' stays in coreAdminEmails.'}


def admin_key_command(config):
    return (f"az keyvault secret show --vault-name {config['keyVaultName']} --name {ADMIN_KEY_SECRET} "
            f"--subscription {config['subscriptionId']} --query value --output tsv")


def admin_key_refused(core_origin, token, path='/api/admin/reports?limit=1', refusal=401):
    """True only when Core answers `refusal` for the key: 401 for reports when it is revoked, expired or unknown, 403
    for Fleet when it predates Fleet's scope. Anything else is not a refusal."""
    request = urllib.request.Request(core_origin.rstrip('/') + path, headers={'Authorization': 'Bearer ' + token})
    try:
        with urllib.request.urlopen(request, timeout=30):
            return False
    except urllib.error.HTTPError as error:
        return error.code == refusal
    except (OSError, http.client.HTTPException):
        return False


def check_admin_access(core_origin, token, attempts=30, wait=10):
    # Core restarts after an allowlist change; the key must retrieve reports.
    import time
    request = urllib.request.Request(core_origin.rstrip('/') + '/api/admin/reports?limit=1',
                                     headers={'Authorization': 'Bearer ' + token})
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                if isinstance(json.load(response).get('reports'), list):
                    return
        except (OSError, http.client.HTTPException, ValueError, AttributeError):
            pass
        if attempt + 1 < attempts:
            time.sleep(wait)
    raise SetupError('The administrator key could not retrieve reports from Core yet. Wait for the Core revision, then run setup again.')


def app_name(config, role):
    # Includes the deployment, so a company's test and production deployments never share a name.
    return f"{config['displayName']} Mentra {role} ({config['deploymentId']})"


def configure_entra(args, directory, config, state):
    preflight(config)
    if state.get('outputs') or state.get('configHash'):
        raise SetupError('Do not replace identity registrations after deployment. Reconcile existing IDs through the standalone helper.')
    core, mobile = (getattr(args, 'core_client_id', None) or '').lower(), (getattr(args, 'mobile_client_id', None) or '').lower()
    if core or mobile:
        # Apps an Entra administrator created with the helper; only read them here.
        if not (GUID.fullmatch(core) and GUID.fullmatch(mobile)):
            raise SetupError('Give both --core-client-id and --mobile-client-id.')
        for client_id in (core, mobile):
            found = graph(config, 'GET', graph_filter('applications', f'appId eq {odata(client_id)}', 'signInAudience'))['value']
            if not found or found[0].get('signInAudience') != 'AzureADMyOrg':
                raise SetupError(f'{client_id} is not a single-tenant app registration in tenant {config["tenantId"]}.')
        write_json(directory / 'identity.pending.json', dict(previousBinding=state['binding'],
                   previousConfigHash=digest(directory / 'deployment.config.json'), coreApiClientId=core, mobileClientId=mobile))
        recover_identity(directory, config, state)
        return {'status': 'configured', 'next': 'Run setup again to continue.'}
    argv = ['bash', str(ROOT / 'scripts/configure-entra.sh'), '--core-name', app_name(config, 'Core'),
            '--mobile-name', app_name(config, 'Mobile'), '--installer-owner', state['owner']]
    for field, flag in (('coreApiClientId', '--core-client-id'), ('mobileClientId', '--mobile-client-id')):
        if config.get(field):
            argv += [flag, config[field]]
    if args.grant_admin_consent:
        argv.append('--grant-admin-consent')
    # The helper's own progress goes to stderr, which run() keeps for error reports.
    print('  This can take a few minutes while Microsoft Entra catches up...', flush=True)
    result = json.loads(run(argv, env=environment(config), explain=True))
    if result['tenantId'].lower() != config['tenantId'].lower():
        raise SetupError('Entra helper returned another tenant')
    write_json(directory / 'identity.pending.json', dict(previousBinding=state['binding'],
               previousConfigHash=digest(directory / 'deployment.config.json'),
               coreApiClientId=result['coreApiClientId'], mobileClientId=result['mobileClientId']))
    recover_identity(directory, config, state)
    write_json(directory / 'entra.json', result)
    return {'status': 'configured', 'next': 'Assign employees to the Mobile enterprise application in Entra. Teams Graph creation needs customer app permissions and a Teams application access policy; see handoff documentation.'}


# ---------------------------------------------------------------------------
# Guided setup: one command that installs, resumes and upgrades.
# ---------------------------------------------------------------------------

GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000'
DEFAULT_ACCESS_ROLE = '00000000-0000-0000-0000-000000000000'
PLANNED_APP_ID = '00000000-0000-0000-0000-000000000000'
MEETINGS_PERMISSION = 'OnlineMeetings.ReadWrite.All'
VAULT_RETRIES = 30
RETRY_SECONDS = 10
GRAPH_RETRY_SECONDS = 2
ENTRA_ATTEMPTS = 12
ENTRA_RETRY_SECONDS = 5


class GraphError(SetupError):
    def __init__(self, code):
        super().__init__(f'Microsoft Graph request failed (HTTP {code}). Provider output withheld.')
        self.code = code


def signed_in_account():
    result = subprocess.run(['az', 'account', 'show', '--output', 'json'], text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        return json.loads(result.stdout) if result.returncode == 0 else {}
    except ValueError:
        return {}


def suggested_deployment_id(display_name):
    slug = re.sub(r'^[^a-z]+', '', re.sub(r'[^a-z0-9]+', '-', display_name.lower()).strip('-'))
    candidate = (slug[:12].rstrip('-') or 'company') + '-mentra'
    return candidate if re.fullmatch(r'[a-z][a-z0-9-]{2,17}[a-z0-9]', candidate) else 'company-mentra'


def install_home():
    # Packages from the install command live in <home>/packages/<version>/.
    return ROOT.parents[2] if ROOT.parents[1].name == 'packages' else None


def default_directory():
    home = install_home()
    if not home:
        return Path('mentra-state')
    # Packages before 3.3.0-dev.712 defaulted to mentra-setup; never start a second deployment.
    if not (home / 'mentra-state/state.json').exists() and (home / 'mentra-setup/state.json').exists():
        return home / 'mentra-setup'
    return home / 'mentra-state'


def setup_command():
    home = install_home()
    return f'cd {home} && ./mentra-private-cloud/setup.sh' if home else f'{ROOT / "setup.sh"}'


def vault_az(config, *args, missing_ok=False):
    # New role assignments can take minutes to reach Key Vault; retry only then.
    import time
    argv = ['az', 'keyvault', 'secret', *args, '--vault-name', config['keyVaultName'],
            '--subscription', config['subscriptionId'], '--output', 'json']
    granted = False
    for attempt in range(VAULT_RETRIES):
        result = subprocess.run(argv, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode == 0:
            return json.loads(result.stdout or 'null')
        if missing_ok and 'SecretNotFound' in result.stderr:
            return None
        # Role propagation shows as ForbiddenByRbac (or a bare Forbidden on older CLIs), and
        # a new vault's name can take a moment to resolve. A firewall or policy block will
        # not clear by waiting.
        rbac = 'ForbiddenByRbac' in result.stderr or ('Forbidden' in result.stderr and 'ForbiddenBy' not in result.stderr)
        resolving = re.search(r'getaddrinfo|Name or service not known|nodename nor servname|Failed to establish a new connection',
                              result.stderr)
        if not (rbac or resolving):
            reason = next((line for line in result.stderr.splitlines() if line.startswith('ERROR')), 'no details')
            raise SetupError(f"Key Vault {config['keyVaultName']} refused the request: {reason[:300]}")
        if attempt + 1 == VAULT_RETRIES:
            break
        if rbac and not granted:
            grant_vault_access(config)
            granted = True
        time.sleep(RETRY_SECONDS)
    raise SetupError(f"Key Vault {config['keyVaultName']} refused the request. Setup gave you the Key Vault Secrets "
                     'Officer role, which can take a few minutes to apply; run setup again shortly. Provider output withheld.')


def grant_vault_access(config):
    # Each deploy gives its runner Key Vault access. An administrator resuming a
    # deployment someone else finished gets it here, from the same template.
    with tempfile.TemporaryDirectory(prefix='mentra-config-') as temp:
        path = Path(temp) / 'deployment.config.json'
        write_json(path, script_config(config))
        run(['bash', str(ROOT / 'scripts/deploy.sh'), '--bootstrap-only', str(path)], env=environment(config), explain=True)


def ensure_vault(config):
    # The ownership template creates the vault. deploy.sh applies that template
    # too, so on a first install this only runs it a step earlier.
    found = subprocess.run(['az', 'keyvault', 'show', '--name', config['keyVaultName'], '--resource-group',
                            config['resourceGroup'], '--subscription', config['subscriptionId'], '--output', 'none'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if found.returncode:
        grant_vault_access(config)


def vault_get(config, name):
    return vault_az(config, 'show', '--name', name, missing_ok=True)


def vault_set(config, name, value, **tags):
    # Secret values travel through a private file, never a command-line argument.
    with tempfile.TemporaryDirectory(prefix='mentra-secret-') as temp:
        path = Path(temp) / 'value'
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'w') as stream:
            stream.write(value)
        extra = ['--tags', *[f'{k}={v}' for k, v in tags.items()]] if tags else []
        vault_az(config, 'set', '--name', name, '--file', str(path), '--encoding', 'utf-8',
                 '--content-type', 'text/plain', '--query', 'id', *extra)


_GRAPH_TOKENS = {}
GRAPH_ATTEMPTS = 5


def graph_token(tenant):
    # Tokens last about an hour; a guided run can take longer, so refresh early.
    import time
    token, expires = _GRAPH_TOKENS.get(tenant, (None, 0))
    if time.time() > expires - 300:
        try:
            value = json.loads(run(['az', 'account', 'get-access-token', '--tenant', tenant,
                                    '--resource-type', 'ms-graph', '--output', 'json']))
            token = value['accessToken']
            expires = float(value.get('expires_on') or time.time() + 1800)
        except (SetupError, ValueError, KeyError, TypeError):
            raise GraphError('token') from None
        _GRAPH_TOKENS[tenant] = (token, expires)
    return token


def graph(config, method, path, body=None, missing_ok=False, headers=None):
    import time
    url = path if path.startswith('https://') else 'https://graph.microsoft.com/v1.0/' + path
    data = None if body is None else json.dumps(body).encode()
    for attempt in range(GRAPH_ATTEMPTS):
        request = urllib.request.Request(url, data=data, method=method,
                                         headers={'Authorization': 'Bearer ' + graph_token(config['tenantId']),
                                                  'Content-Type': 'application/json', **(headers or {})})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as error:
            if missing_ok and error.code == 404:
                return None
            # Throttling is never applied, so any request may repeat it. A POST that
            # failed otherwise may have been applied; repeating it could duplicate it.
            retryable = (429,) if method == 'POST' else (429, 500, 502, 503, 504)
            if error.code not in retryable or attempt + 1 == GRAPH_ATTEMPTS:
                raise GraphError(error.code) from None
            try:
                wait = float(error.headers.get('Retry-After') or 0)
            except (TypeError, ValueError):
                wait = 0
        except (OSError, http.client.HTTPException):
            # A request that may have reached Graph is only repeated when that is harmless.
            if method == 'POST' or attempt + 1 == GRAPH_ATTEMPTS:
                raise GraphError('network') from None
            wait = 0
        except ValueError:
            raise GraphError('response') from None
        time.sleep(min(max(wait, GRAPH_RETRY_SECONDS * 2 ** attempt), 30))


def odata(value):
    # An OData string literal; a quote inside it is doubled, as in O'Reilly.
    return "'" + str(value).replace("'", "''") + "'"


def graph_filter(collection, expression, select=''):
    query = '$filter=' + urllib.parse.quote(expression, safe="'=")
    return f'{collection}?{query}' + (f'&$select={select}' if select else '')


def service_principal(config, app_id, select='id,appRoles,appRoleAssignmentRequired'):
    found = graph(config, 'GET', graph_filter('servicePrincipals', f"appId eq {odata(app_id)}", select))['value']
    return found[0] if found else None


def core_app(config, select):
    found = graph(config, 'GET', graph_filter('applications', f"appId eq {odata(config['coreApiClientId'])}", select))['value']
    if not found:
        raise SetupError(f"The Core app {config['coreApiClientId']} is not an app registration in tenant {config['tenantId']}.")
    return found[0]


def operator_object_id(config):
    # The signed-in operator's object ID in the deployment tenant, from their Graph token; '' if unknown.
    try:
        payload = graph_token(config['tenantId']).split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    except (GraphError, IndexError, ValueError, AttributeError):
        return ''
    oid = str(claims.get('oid', '')) if isinstance(claims, dict) else ''
    return oid if GUID.fullmatch(oid) else ''


def make_certificate(label):
    """A new self-signed RSA certificate and its key, made in a private temporary folder that is removed at once.

    Returns the PEM bundle (private key, then certificate) Core and Runtime read, the certificate's DER as base64 for
    Entra, its SHA-1 thumbprint and its start and end dates."""
    with tempfile.TemporaryDirectory(prefix='mentra-certificate-') as temp:
        key, cert = Path(temp) / 'key.pem', Path(temp) / 'cert.pem'
        subject = '/CN=' + re.sub(r'[^A-Za-z0-9 ()._-]', '', label)[:60]
        made = subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days',
                               str(CERTIFICATE_DAYS), '-subj', subject, '-keyout', str(key), '-out', str(cert)],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if made.returncode:
            raise SetupError('OpenSSL could not create a certificate. Use Azure Cloud Shell Bash, or install OpenSSL 3.')
        der = subprocess.run(['openssl', 'x509', '-in', str(cert), '-outform', 'der'], stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, check=True).stdout
        dates = subprocess.run(['openssl', 'x509', '-in', str(cert), '-noout', '-startdate', '-enddate'], stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, text=True, check=True).stdout.splitlines()
        starts, expires = (datetime.datetime.strptime(' '.join(line.split('=', 1)[1].split()), '%b %d %H:%M:%S %Y %Z')
                           .strftime('%Y-%m-%dT%H:%M:%SZ') for line in dates)
        bundle = key.read_text().strip() + '\n' + cert.read_text().strip() + '\n'
    return {'bundle': bundle, 'der': base64.b64encode(der).decode(), 'thumbprint': hashlib.sha1(der).hexdigest().upper(),
            'starts': starts, 'expires': expires}


def app_certificates(config, app_object_id):
    """The app registration's certificate credentials, with their keys (Graph returns keys only when selected)."""
    return graph(config, 'GET', f'applications/{app_object_id}?$select=keyCredentials').get('keyCredentials') or []


def settled_certificates(config, app_object_id, expected=None, reads=3):
    """The app's certificate credentials once Graph answers the same `reads` times in a row (and, given `expected`
    display names, with exactly those). Graph's reads lag its writes and differ between its replicas, and a list read
    too early would drop a certificate added moments before."""
    import time
    seen, streak = None, 0
    for attempt in range(ENTRA_ATTEMPTS * 2):
        current = app_certificates(config, app_object_id)
        names = sorted(c.get('displayName') or '' for c in current)
        if expected is not None and names != expected:
            streak = 0
        else:
            streak = streak + 1 if names == seen else 1
        seen = names
        if streak >= reads:
            return current
        time.sleep(ENTRA_RETRY_SECONDS)
    missing = sorted(set(expected or ()) - set(seen))
    if missing:
        raise SetupError(f"Microsoft Entra has not settled on the app's certificates: it doesn't show {', '.join(missing)}. Run this "
                         'again in a few minutes. If another deployment that shares the app was being set up or renewed at the '
                         f'same time, let it finish first, then check its certificate is still on the app; if not, run '
                         f'{setup_command()} renew-certificates for it. Deployments that share an app take turns.')
    raise SetupError('Microsoft Entra has not settled on the app\'s certificates yet. Run setup again in a few minutes.')


def set_certificates(config, app_object_id, credentials):
    """Replaces the app's certificate credentials, waits until Graph reads them back everywhere, and returns them.

    Graph can only replace the whole list, so two deployments sharing an app could drop one another's certificate by
    writing at the same moment. Callers read the list right before, and one that then finds a certificate missing fails."""
    keep = ('customKeyIdentifier', 'displayName', 'endDateTime', 'key', 'keyId', 'startDateTime', 'type', 'usage')
    graph(config, 'PATCH', f'applications/{app_object_id}',
          {'keyCredentials': [{k: c[k] for k in keep if c.get(k) is not None} for c in credentials]})
    return settled_certificates(config, app_object_id, sorted(c.get('displayName') or '' for c in credentials))


def bundle_thumbprint(bundle):
    """The SHA-1 thumbprint of the certificate in a Key Vault bundle, or '' without one."""
    cert = re.search(r'-----BEGIN CERTIFICATE-----(.+?)-----END CERTIFICATE-----', bundle, re.S)
    return hashlib.sha1(base64.b64decode(''.join(cert.group(1).split()))).hexdigest().upper() if cert else ''


def replaced_certificates(certificates, label, saved_thumbprint):
    """The key IDs of this deployment's certificates that no running app can still hold: all but its newest and the one
    in Key Vault, and none at all while its newest is younger than SETTLED_CERTIFICATE_HOURS."""
    cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=SETTLED_CERTIFICATE_HOURS)).strftime('%Y-%m-%dT%H:%M:%SZ')
    mine = sorted((c for c in certificates if (c.get('displayName') or '').startswith(label + ' ')), key=lambda c: c['startDateTime'])
    if not mine or mine[-1]['startDateTime'] > cutoff:
        return set()
    return {c['keyId'] for c in mine[:-1] if not (saved_thumbprint and c['displayName'].endswith(' ' + saved_thumbprint[:8]))}


def upload_certificate(config, app_object_id, certificate, label, saved_thumbprint=''):
    """Adds the certificate to the app registration, keeping its other certificates but this deployment's replaced ones.
    Returns the expiry Entra shows for it, the date it stops accepting it."""
    current = settled_certificates(config, app_object_id)
    retired = replaced_certificates(current, label, saved_thumbprint)
    added = {'type': 'AsymmetricX509Cert', 'usage': 'Verify', 'key': certificate['der'],
             # Without dates, Entra may give the credential a shorter life than its certificate.
             'startDateTime': certificate['starts'], 'endDateTime': certificate['expires'],
             'displayName': f"{label} {certificate['thumbprint'][:8]}"}
    settled = set_certificates(config, app_object_id, [c for c in current if c.get('keyId') not in retired] + [added])
    return next(c['endDateTime'] for c in settled if c.get('displayName') == added['displayName'])


def remove_certificate(config, app_object_id, thumbprint):
    """Takes a certificate setup just uploaded off the app registration again (its key never reached Key Vault)."""
    current = settled_certificates(config, app_object_id)
    set_certificates(config, app_object_id, [c for c in current if not (c.get('displayName') or '').endswith(' ' + thumbprint[:8])])


def certificate_label(config, label):
    """The display name of this deployment's certificates on an app. It names the deployment, so deployments that share
    an app (Mentra's demo stacks) never retire each other's certificates."""
    return f"{label} ({config['deploymentId']})"


def add_client_certificate(config, app_object_id, secret_name, label):
    """Adds a new certificate to an app registration, then stores it and its private key in Key Vault; returns its
    expiry, as Entra shows it. Entra has the certificate before Key Vault offers it, so an app that reads the new version can use it."""
    label = certificate_label(config, label)
    saved = vault_get(config, secret_name)
    certificate = make_certificate(label)
    expires = upload_certificate(config, app_object_id, certificate, label, bundle_thumbprint((saved or {}).get('value') or ''))
    try:
        vault_set(config, secret_name, certificate['bundle'])
    except BaseException:
        # The private key is gone; take its certificate off the app instead of leaving one nobody holds.
        with contextlib.suppress(GraphError):
            remove_certificate(config, app_object_id, certificate['thumbprint'])
        raise
    return expires


def certificate_expiry(config, app_object_id, label):
    """When the newest certificate setup made for this app expires, or ''."""
    label = certificate_label(config, label)
    try:
        return max((c.get('endDateTime') or '' for c in app_certificates(config, app_object_id)
                    if (c.get('displayName') or '').startswith(label)), default='')
    except GraphError:
        return ''


def client_assertion(client_id, audience, bundle):
    """A private_key_jwt client assertion (RS256, x5t) signed by openssl, from a Key Vault certificate bundle."""
    import time
    key = re.search(r'-----BEGIN (?:RSA )?PRIVATE KEY-----.+?-----END (?:RSA )?PRIVATE KEY-----', bundle, re.S)
    cert = re.search(r'-----BEGIN CERTIFICATE-----(.+?)-----END CERTIFICATE-----', bundle, re.S)
    if not key or not cert:
        raise SetupError('The saved certificate credential is incomplete.')
    der = base64.b64decode(''.join(cert.group(1).split()))
    b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b'=').decode()
    now = int(time.time())
    header = {'alg': 'RS256', 'typ': 'JWT', 'x5t': b64(hashlib.sha1(der).digest())}
    payload = {'aud': audience, 'iss': client_id, 'sub': client_id, 'jti': uuid.uuid4().hex, 'nbf': now, 'iat': now,
               'exp': now + 300}
    signing_input = b64(json.dumps(header, separators=(',', ':')).encode()) + '.' + b64(json.dumps(payload, separators=(',', ':')).encode())
    with tempfile.TemporaryDirectory(prefix='mentra-assertion-') as temp:
        path = Path(temp) / 'key.pem'
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'w') as stream:
            stream.write(key.group(0))
        signed = subprocess.run(['openssl', 'dgst', '-sha256', '-sign', str(path)], input=signing_input.encode(),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if signed.returncode:
        raise SetupError('OpenSSL could not sign with the saved certificate credential.')
    return signing_input + '.' + b64(signed.stdout)


def check_certificate(config, client_id, bundle, attempts=6):
    """Signs in to Microsoft as the app with its certificate, before the certificate replaces anything. A certificate
    added minutes ago can take a moment before Microsoft accepts it."""
    import time
    url = f"https://login.microsoftonline.com/{config['tenantId']}/oauth2/v2.0/token"
    for attempt in range(attempts):
        body = urllib.parse.urlencode({
            'client_id': client_id, 'grant_type': 'client_credentials', 'scope': 'https://graph.microsoft.com/.default',
            'client_assertion_type': 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            'client_assertion': client_assertion(client_id, url, bundle)}).encode()
        request = urllib.request.Request(url, data=body, method='POST',
                                         headers={'Content-Type': 'application/x-www-form-urlencoded'})
        try:
            with urllib.request.urlopen(request, timeout=30):
                return
        except urllib.error.HTTPError as error:
            try:
                codes = json.loads(error.read() or b'{}').get('error_codes') or []
            except ValueError:
                codes = []
            # 700027: unknown or invalid certificate, 700016: unknown app; both also occur while new credentials
            # propagate.
            if not set(codes) & {700027, 700016}:
                break
        except (OSError, http.client.HTTPException):
            if attempt + 1 == attempts:
                raise SetupError('Could not reach Microsoft sign-in to check the certificate. Run setup again.') from None
        time.sleep(RETRY_SECONDS)
    raise SetupError(f'Microsoft sign-in rejected the certificate for app {client_id}. '
                     'Check that it is uploaded to that app and has not expired.')


def ensure_database(args, config):
    # Core's database is a MongoDB 8.0 replica set the company provides (MongoDB
    # Atlas on Azure is recommended, see customer-setup.md). Its connection string
    # goes straight to Key Vault, where only Core reads it; a saved one is kept.
    ensure_vault(config)
    given = ''
    if getattr(args, 'mongo_url_stdin', False):
        given = sys.stdin.readline().strip()
    elif not vault_get(config, MONGO_SECRET):
        register = atlas_registration(config)
        if not (sys.stdin.isatty() and not getattr(args, 'yes', False)):
            raise SetupError(register + f"Key Vault {config['keyVaultName']} has no {MONGO_SECRET}, the connection string of "
                             "Core's MongoDB database. Provide it with --mongo-url-stdin (see \"The database\" in "
                             'customer-setup.md).')
        print('  Core keeps its data in your MongoDB 8.0 replica set: MongoDB Atlas on Azure is recommended '
              '(see "The database" in customer-setup.md).')
        if register:
            print('  ' + register.replace('\n', '\n  '))
        given = ask('Its connection string, naming the database (mongodb+srv://USER:PASSWORD@HOST/DATABASE?...; hidden)',
                    '', True, secret=True).strip()
    if given:
        save_connection_string(config, MONGO_SECRET, given)
    if config.get('fleet'):
        ensure_fleet_database(args, config)


def save_connection_string(config, name, given):
    if not MONGO_URL.fullmatch(given):
        # The value is never echoed: it holds a password.
        raise SetupError('That is not a MongoDB connection string naming a database: it must start with mongodb:// or '
                         'mongodb+srv:// and name the database after the host, for example .../mentra-private?retryWrites=true.')
    vault_set(config, name, given)
    print(f"  Saved the connection string in Key Vault {config['keyVaultName']} as {name}.")


def ensure_fleet_database(args, config):
    # MFM's own database on the same replica set (or another one), with its own user: Fleet's data stays in the
    # company's database and MFM never reads Core's. A saved connection string is kept.
    given = ''
    if getattr(args, 'fleet_mongo_url_stdin', False):
        given = sys.stdin.readline().strip()
    elif not vault_get(config, FLEET_MONGO_SECRET):
        if not (sys.stdin.isatty() and not getattr(args, 'yes', False)):
            raise SetupError(f"Fleet is on, and Key Vault {config['keyVaultName']} has no {FLEET_MONGO_SECRET}, the connection "
                             "string of MFM's own MongoDB database. Provide it with --fleet-mongo-url-stdin (see \"Fleet\" "
                             'in customer-setup.md).')
        print('  Fleet keeps its data in a database of its own, with a database user that can read and write only it '
              '(see "Fleet" in customer-setup.md).')
        given = ask("MFM's connection string, naming its database (mongodb+srv://USER:PASSWORD@HOST/DATABASE?...; hidden)",
                    '', True, secret=True).strip()
    if given:
        save_connection_string(config, FLEET_MONGO_SECRET, given)


def update_fleet(args, directory, config, state):
    """Turns Fleet on for --fleet; True when the setting changed. Fleet is not turned off by setup."""
    if not getattr(args, 'fleet', False) or config.get('fleet') is True:
        return False
    fleet_settings(dict(config, fleet=True), check_release())
    if state['phase'] == 'infrastructure_verified':
        # The next install rolls Mentra Portal and MFM out.
        checkpoint(directory, state, 'deploying')
    update_configuration(directory, config, state, fleet=True)
    return True


def atlas_registration(config):
    """What to register with Atlas for the deployment's private endpoint, or nothing without one."""
    service = config.get('atlasPrivateLinkServiceId')
    if not service:
        return ''
    name = f"{config['virtualNetworkName']}-atlas"
    show = ('network', 'private-endpoint', 'show', '--name', name, '--resource-group', config['resourceGroup'])
    try:
        endpoint = azure(config, *show)
    except SetupError:
        # deploy.sh creates the network with the ownership resources.
        grant_vault_access(config)
        endpoint = azure(config, *show)
    address = azure(config, 'network', 'nic', 'show', '--ids', endpoint['networkInterfaces'][0]['id'],
                    '--query', 'ipConfigurations[0].privateIPAddress')
    # Atlas names the service pls_<its endpoint service ID>.
    service_id = service.rsplit('/', 1)[-1].removeprefix('pls_')
    return ("Register this deployment's private endpoint with Atlas, then use the cluster's private endpoint "
            "connection string:\n"
            f"  atlas privateEndpoints azure interfaces create {service_id} --projectId ATLAS_PROJECT_ID "
            f"--privateEndpointId {endpoint['id']} --privateEndpointIpAddress {address}\n")


def ensure_portal_certificate(directory, config, state):
    # Core reads the Core API app's certificate credential for admin portal sign-in
    # from Key Vault, so it must be there before Core is granted it and deployed
    # with sign-in on (adminPortalSignIn). A deployment from before certificates
    # gets one here on its upgrade; its client secret is removed once the upgrade
    # is verified (retire_client_secrets).
    ensure_vault(config)
    if not vault_get(config, PORTAL_CERTIFICATE):
        print('  Creating the certificate for admin portal sign-in; its private key goes straight to Key Vault...')
        try:
            expires = add_client_certificate(config, core_app(config, 'id')['id'], PORTAL_CERTIFICATE, PORTAL_CERTIFICATE_LABEL)
        except GraphError as error:
            if error.code not in (401, 403):
                raise
            raise SetupError(
                f"Your account cannot add a certificate to the Core app {config['coreApiClientId']} for admin portal "
                'sign-in. An Application Administrator or Cloud Application Administrator makes you one of its owners, '
                f"in Cloud Shell signed in to tenant {config['tenantId']}:\n"
                f"    az ad app owner add --id {config['coreApiClientId']} "
                f"--owner-object-id {operator_object_id(config) or 'YOUR_OBJECT_ID'}\n"
                'Then run setup again.') from None
        checkpoint(directory, state, state['phase'], adminPortal=dict(state.get('adminPortal') or {}, certificateExpires=expires))
    if config.get('adminPortalSignIn') is not True:
        update_configuration(directory, config, state, adminPortalSignIn=True)


def meetings_app(config, client_id):
    found = graph(config, 'GET', graph_filter('applications', f"appId eq {odata(client_id)}", 'id,appId'))['value']
    if not found:
        raise SetupError(f'The Graph app {client_id} is not an app registration in tenant {config["tenantId"]}.')
    return found[0]


def ensure_teams_certificate(directory, config, state, client_id, renew=False):
    """Makes sure Key Vault holds a certificate the Graph app accepts; returns its expiry when it made one.

    A new certificate is added to the app first, then stored; without rights on the app, setup says who can add
    it (an app owner, or an Application Administrator), and changes nothing."""
    name = teams_certificate(client_id)
    saved = None if renew else vault_get(config, name)
    if saved:
        print('  Checking the saved certificate with Microsoft sign-in...')
        try:
            check_certificate(config, client_id, saved.get('value', ''))
        except SetupError:
            raise SetupError(f'The saved certificate for Graph app {client_id} no longer signs in. Renew it with '
                             f'{setup_command()} renew-certificates.') from None
        return None
    print('  Creating the certificate for Graph app %s; its private key goes straight to Key Vault...' % client_id)
    try:
        expires = add_client_certificate(config, meetings_app(config, client_id)['id'], name, MEETINGS_CERTIFICATE_LABEL)
    except GraphError as error:
        if error.code not in (401, 403):
            raise
        raise SetupError(
            f'Your account cannot add a certificate to the Graph app {client_id}. An Application Administrator or Cloud '
            'Application Administrator makes you one of its owners, in Cloud Shell signed in to tenant '
            f"{config['tenantId']}:\n    az ad app owner add --id {client_id} "
            f"--owner-object-id {operator_object_id(config) or 'YOUR_OBJECT_ID'}\nThen run setup again.") from None
    print('  Checking the certificate with Microsoft sign-in...')
    check_certificate(config, client_id, vault_get(config, name).get('value', ''))
    return expires


def retire_client_secrets(config):
    """Once a deployment runs on certificates, removes the client secrets it used before them: from its Key Vault, and
    from its apps in Entra. Best effort; returns what is left to do.

    Deployments can share an app, and setup never put the deployment in a secret's name. So a secret goes only when it
    is the one this deployment's Key Vault holds (Entra shows a secret's first characters as its hint) and has the name
    setup gave it: its label and 8 hex digits. Any other secret stays, because something else may sign in with it."""
    left = []
    apps = []
    if config.get('adminPortalSignIn') is True and vault_get(config, PORTAL_CERTIFICATE):
        apps.append((config['coreApiClientId'], PORTAL_CERTIFICATE_LABEL, LEGACY_PORTAL_SECRET))
    if config.get('teamsGraphClientId') and vault_get(config, teams_certificate(config['teamsGraphClientId'])):
        apps.append((config['teamsGraphClientId'], MEETINGS_CERTIFICATE_LABEL, LEGACY_TEAMS_SECRET_PREFIX + config['teamsGraphClientId']))
    for client_id, label, legacy in apps:
        saved = vault_get(config, legacy)
        if not saved:
            continue
        try:
            found = graph(config, 'GET', graph_filter('applications', f"appId eq {odata(client_id)}", 'id,passwordCredentials'))['value']
            own = [c for c in (found[0].get('passwordCredentials') or [] if found else [])
                   if re.fullmatch(re.escape(label) + ' [0-9a-f]{8}', c.get('displayName') or '')
                   and c.get('hint') and (saved.get('value') or '').startswith(c['hint'])]
            if len(own) == 1:
                graph(config, 'POST', f"applications/{found[0]['id']}/removePassword", {'keyId': own[0]['keyId']})
                print(f'  Removed the client secret "{own[0]["displayName"]}" from app {client_id}; it signs in with a certificate now.')
        except GraphError:
            # Key Vault keeps the secret, which tells the next run which one to remove.
            left.append(f'remove the client secret this deployment used on app {client_id} (Certificates & secrets in Entra)')
            continue
        try:
            vault_az(config, 'delete', '--name', legacy)
            print(f'  Deleted {legacy} from Key Vault (recoverable for 90 days).')
        except SetupError:
            left.append(f'delete {legacy} from Key Vault {config["keyVaultName"]}')
    return left


# --- Plan: Azure's own what-if preview, summarized -------------------------

FRIENDLY_TYPES = {
    'Microsoft.App/containerApps': 'Container App', 'Microsoft.App/managedEnvironments': 'Container Apps environment',
    'Microsoft.App/managedEnvironments/managedCertificates': 'TLS certificate',
    'Microsoft.App/managedEnvironments/storages': 'Report storage mount',
    'Microsoft.Storage/storageAccounts': 'Storage account',
    'Microsoft.Storage/storageAccounts/fileServices': 'File service',
    'Microsoft.Storage/storageAccounts/fileServices/shares': 'Report file share',
    'Microsoft.Communication/communicationServices': 'Azure Communication Services',
    'Microsoft.ContainerRegistry/registries': 'Container registry', 'Microsoft.KeyVault/vaults': 'Key Vault',
    'Microsoft.ManagedIdentity/userAssignedIdentities': 'Managed identity',
    'Microsoft.Network/virtualNetworks': 'Private network', 'Microsoft.Network/privateEndpoints': 'Database private endpoint',
    'Microsoft.Authorization/roleAssignments': 'Role assignment'}


ROLE_PURPOSES = {'7f951dda-4ed3-4680-a7ca-43fe172d538d': 'apps can pull the image',
                 '4633458b-17de-408a-b874-0445c86b69e6': 'an app can read one of its own secrets',
                 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7': 'you can manage Key Vault secrets'}


def _resource(change):
    tail = change['resourceId'].split('/providers/')[-1].split('/')
    kind = '/'.join(tail[:2] + tail[3::2]) if len(tail) > 2 else '/'.join(tail[:2])
    name = tail[-1]
    if kind == 'Microsoft.Authorization/roleAssignments':
        role = str(((change.get('after') or change.get('before') or {}).get('properties') or {}).get('roleDefinitionId', ''))
        name = next((purpose for role_id, purpose in ROLE_PURPOSES.items() if role.endswith(role_id)), name)
    return FRIENDLY_TYPES.get(kind, kind), name


def _meaningful(deltas, prefix=''):
    # what-if lists server-managed defaults as deletions and unresolved
    # references as edits; only real configuration differences remain.
    found = []
    for delta in deltas or []:
        path = prefix + delta.get('path', '')
        if delta.get('children'):
            found += _meaningful(delta['children'], path + '.')
        elif delta.get('propertyChangeType') in ('Create', 'Modify', 'Array'):
            after = delta.get('after')
            if not (isinstance(after, str) and after.startswith('[')):
                found.append(path)
    return found


def _describe(paths):
    labels = []
    for path, label in (('.image', 'new software image'), ('.env', 'settings'), ('secrets', 'secrets'),
                        ('customDomains', 'custom web address'), ('probes', 'health checks'),
                        ('registries', 'image registry'), ('scale', 'scaling')):
        if any(label not in labels and (path in p) for p in paths):
            labels.append(label)
    return labels or ['settings']


def summarize_preview(preview):
    created, changed, unchanged = [], [], 0
    for template in ('bootstrap', 'network', 'access', 'main'):
        for change in (preview.get(template) or {}).get('changes', []):
            kind, name = _resource(change)
            if change['changeType'] == 'Create':
                created.append(f'{kind} {name}')
            elif change['changeType'] == 'Modify' and _meaningful(change.get('delta')):
                changed.append(f'{kind} {name}: ' + ', '.join(_describe(_meaningful(change.get('delta')))))
            elif change['changeType'] == 'Delete':
                changed.append(f'{kind} {name}: removed')
            else:
                unchanged += 1
    def counted(items):
        return sorted(f'{item} (x{items.count(item)})' if items.count(item) > 1 else item for item in set(items))
    return {'create': counted(created), 'change': counted(changed), 'unchanged': unchanged}


def preview(directory, config, state):
    # A first install with a custom address deploys on Azure's address first.
    hosts = {} if (state.get('dns') or state.get('domainVerified')) else {'workspaceHostname': '', 'portalHostname': ''}
    write_json(directory / 'effective.config.json', script_config(config, **hosts))
    output = run(['bash', str(ROOT / 'scripts/deploy.sh'), '--what-if', str(directory / 'effective.config.json')],
                 env=environment(config), explain=True)
    return summarize_preview(json.loads(output))


def print_preview(summary, config):
    print(f"Azure preview for resource group {config['resourceGroup']} ({config['location']}):")
    if summary['create']:
        print(f"  Create {len(summary['create'])}:")
        for item in summary['create']:
            print('    + ' + item)
    if summary['change']:
        print(f"  Change {len(summary['change'])}:")
        for item in summary['change']:
            print('    ~ ' + item)
    print(f"  Unchanged: {summary['unchanged']}")
    if not summary['create'] and not summary['change']:
        print('  Nothing to change.')


def plan(args, directory, config, state):
    checks = ensure_group(config, state)
    summary = preview(directory, config, state)
    return {'deployment': config['deploymentId'], 'subscription': config['subscriptionId'], 'tenant': config['tenantId'],
            'region': config['location'], 'group': config['resourceGroup'], 'image': config['sourceImage'],
            'resourceGroup': 'created empty for the preview' if checks['resourceGroup'] == 'new' else 'existing',
            'preview': summary,
            'billing': 'These resources incur Azure charges. Review Azure Pricing Calculator and company budget before install.',
            'network': 'Authenticated public HTTPS ingress and Key Vault endpoint; this profile does not provision private endpoints. '
                       'The MongoDB database is yours, reached through the connection string in Key Vault.'}


# --- Prompts ---------------------------------------------------------------

def section(title):
    print(f'\n== {title}')


def ask(prompt, default='', interactive=True, secret=False):
    if not interactive:
        return default
    label = prompt + (f' [{default}]' if default and not secret else '') + ': '
    value = getpass.getpass(label) if secret else input(label)
    return value.strip() or default


def confirm(prompt, default=True, interactive=True):
    if not interactive:
        return default
    hint = 'Y/n' if default else 'y/N'
    while True:
        value = input(f'{prompt} [{hint}] ').strip().lower()
        if not value:
            return default
        if value in ('y', 'yes'):
            return True
        if value in ('n', 'no'):
            return False


# --- Azure and Entra readiness ---------------------------------------------

def missing_providers(config):
    return [p for p in PROVIDERS
            if azure(config, 'provider', 'show', '--namespace', p)['registrationState'] != 'Registered']


def ensure_providers(config, interactive):
    missing = missing_providers(config)
    if not missing:
        return
    print('This subscription has not enabled: ' + ', '.join(missing) + '.')
    if not confirm('Register them now? (needs permission to register resource providers)', True, interactive):
        raise SetupError('Register these resource providers, then run setup again: ' + ', '.join(missing))
    for namespace in missing:
        print(f'  Registering {namespace} (this can take a few minutes)...')
        run(['az', 'provider', 'register', '--namespace', namespace, '--wait', '--subscription', config['subscriptionId'],
             '--output', 'none'])


def grant_admin_consent(config):
    run(['bash', str(ROOT / 'scripts/configure-entra.sh'), '--consent-only', '--mobile-client-id', config['mobileClientId'],
         '--core-client-id', config['coreApiClientId']], env=environment(config), explain=True)


def consented_scopes(config, sp_id):
    grants = graph(config, 'GET', f'servicePrincipals/{sp_id}/oauth2PermissionGrants')['value']
    return ' '.join(g.get('scope', '') for g in grants if g.get('consentType') == 'AllPrincipals').split()


CONSENT_STEP = 'Admin consent'


def can_approve_sign_in(config):
    """Whether the signed-in operator holds a built-in role that can grant the sign-in apps' consent; None if unknown."""
    try:
        # An OData cast is an advanced query: Graph requires $count and eventual consistency for it.
        roles = graph(config, 'GET', 'me/transitiveMemberOf/microsoft.graph.directoryRole?$count=true&$select=roleTemplateId',
                      headers={'ConsistencyLevel': 'eventual'})['value']
    except (GraphError, KeyError, TypeError):
        # A service principal has no "me"; the grant itself is then the test.
        return None
    return any(role.get('roleTemplateId') in CONSENT_ROLES for role in roles)


def consent_handoff(config):
    # A message the operator forwards as is. Consent takes effect at once: nothing is redeployed.
    return {'step': CONSENT_STEP, 'action': (
        f'employees cannot sign in until an Entra {CONSENT_APPROVERS} approves Mentra. Send them this:\n'
        f"    Please approve the Mentra sign-in apps for {config['displayName']}, so employees can sign in to the "
        'Mentra App with their work account and join Teams meetings from their glasses. On each of these two pages, '
        'select "Grant admin consent" and confirm:\n'
        f"      {permissions_page(config['mobileClientId'])}\n"
        f"      {permissions_page(config['coreApiClientId'])}\n"
        '  Employees can sign in as soon as both are approved.')}


def ensure_admin_consent(config, consented, interactive):
    """Grants tenant-wide consent for the sign-in apps when it is missing; returns the step left, if any."""
    if consented:
        return []
    # Always tried: a custom Entra role can also grant consent, and Entra refuses everyone else at once.
    if confirm('Grant tenant-wide consent for the Mentra sign-in apps now? (needs an Entra admin role)', True, interactive):
        print('  Approving the sign-in apps for your organization...', flush=True)
        try:
            # Success means consent was granted; Graph can take a while to list it.
            grant_admin_consent(config)
            return []
        except SetupError:
            print('  Your account could not approve them.')
    handoff = consent_handoff(config)
    print(f"  Still to do - {handoff['step']}: {handoff['action']}")
    return [handoff]


def refresh_consent_handoff(directory, config):
    """Rechecks a pending admin consent step against Entra; returns True while it is still needed."""
    state = read_json(directory / 'state.json')
    if not any(h.get('step') == CONSENT_STEP for h in state.get('handoffs') or []):
        return False
    try:
        if not mobile_access(config)['consent']:
            return True
    except GraphError:
        return True
    checkpoint(directory, state, state['phase'], handoffs=other_handoffs(state, CONSENT_STEP))
    return False


def wait_for_consent(directory, config):
    """Waits after the summary until an administrator grants the pending consent; Ctrl+C stops waiting."""
    import time
    print(f'\nWaiting for the approval. Setup checks every {CONSENT_POLL_SECONDS} seconds; press Ctrl+C to stop waiting.',
          flush=True)
    try:
        while refresh_consent_handoff(directory, config):
            time.sleep(CONSENT_POLL_SECONDS)
    except KeyboardInterrupt:
        print(f'\nStopped waiting. Employees can sign in as soon as it is approved; run {setup_command()} to check.')
        return False
    print('Approved. Employees can sign in now.')
    return True


def mobile_access(config):
    sp = service_principal(config, config['mobileClientId'], 'id,appRoleAssignmentRequired')
    if not sp:
        return {'servicePrincipalId': None, 'consent': False, 'assigned': False}
    scopes = consented_scopes(config, sp['id'])
    assigned = graph(config, 'GET', f"servicePrincipals/{sp['id']}/appRoleAssignedTo?$top=1")['value']
    # The admin portal signs in through the Core app, which needs the OpenID sign-in scopes.
    core = service_principal(config, config['coreApiClientId'], 'id')
    core_scopes = consented_scopes(config, core['id']) if core else []
    return {'servicePrincipalId': sp['id'], 'assigned': bool(assigned),
            'consent': all(s in scopes for s in ('mentra.session', 'Teams.ManageCalls', 'Teams.ManageChats'))
            and all(s in core_scopes for s in SIGN_IN_SCOPES)}


def resolve_principal(config, entry):
    if '@' in entry:
        user = graph(config, 'GET', 'users/' + urllib.parse.quote(entry) + '?$select=id,displayName', missing_ok=True)
        if not user:
            found = graph(config, 'GET', graph_filter('users', f"mail eq {odata(entry)}", 'id,displayName'))['value']
            if len(found) > 1:
                return {'ambiguous': True}
            user = found[0] if found else None
        return dict(user, collection='users') if user else None
    found = graph(config, 'GET', graph_filter('groups', f"displayName eq {odata(entry)}", 'id,displayName'))['value']
    if len(found) > 1:
        return {'ambiguous': True}
    return dict(found[0], collection='groups') if found else None


def assign_employees(config, sp_id, entries):
    """Returns names assigned, and the entries that need attention with the reason."""
    assigned, problems = [], []
    for entry in filter(None, (e.strip() for e in entries)):
        try:
            principal = resolve_principal(config, entry)
            if not principal:
                problems.append((entry, 'not found in Entra'))
                continue
            if principal.get('ambiguous'):
                problems.append((entry, 'matches more than one user or group; use an email address or a unique group name'))
                continue
            name = principal.get('displayName') or entry
            try:
                graph(config, 'POST', f'servicePrincipals/{sp_id}/appRoleAssignedTo',
                      {'principalId': principal['id'], 'resourceId': sp_id, 'appRoleId': DEFAULT_ACCESS_ROLE})
            except GraphError as error:
                if error.code not in (400, 409):
                    raise
                # Graph answers 400 both for an existing assignment, the desired end
                # state, and for a principal it cannot assign, such as a mail-only group.
                existing = graph(config, 'GET', graph_filter(f"{principal['collection']}/{principal['id']}/appRoleAssignments",
                                                             f'resourceId eq {sp_id}', 'id'))['value']
                if not existing:
                    problems.append((name, 'cannot be assigned: use a user or a security group '
                                           '(assigning groups needs Microsoft Entra ID P1 or P2)'))
                    continue
            assigned.append(name)
            if principal['collection'] == 'groups' and graph(
                    config, 'GET', f"groups/{principal['id']}/members/microsoft.graph.group?$top=1&$select=id")['value']:
                problems.append((name, 'assigned, but members of groups inside it are not included; assign those groups too'))
        except GraphError as error:
            problems.append((entry, f'could not be assigned (Microsoft Graph HTTP {error.code}); check your Entra role'))
    return assigned, problems


def entra_handoff(config, state, operator=''):
    # For an Entra administrator; setup itself only needs the two IDs it prints.
    # Owning Core lets the operator add its admin portal client secret and redirect.
    owner = f' --core-owner {operator}' if operator else ''
    return {'step': 'Sign-in apps', 'action': (
        'A Global Administrator, Application Administrator or Cloud Application Administrator runs this in Cloud Shell, '
        f"signed in to tenant {config['tenantId']}:\n"
        f'    ~/mentra-install/mentra-private-cloud/scripts/configure-entra.sh --core-name {shlex.quote(app_name(config, "Core"))} '
        f'--mobile-name {shlex.quote(app_name(config, "Mobile"))} --installer-owner {state["owner"]}{owner} --grant-admin-consent\n'
        '  If that is you, run it here. Anyone else first downloads the installer with the guide\'s install command, '
        'ending in "&& MENTRA_START=0 bash mentra-install.sh".\n'
        f'  It prints coreApiClientId and mobileClientId. Then run: {setup_command()} configure-entra '
        '--core-client-id CORE_ID --mobile-client-id MOBILE_ID')}


def entra_handoffs(args, config, interactive):
    """Consent and employee access; returns any remaining administrator steps."""
    handoffs = []
    import time
    try:
        access = mobile_access(config)
        for attempt in range(ENTRA_ATTEMPTS):
            # A service principal created moments ago can take a while to appear.
            if access['servicePrincipalId']:
                break
            time.sleep(ENTRA_RETRY_SECONDS)
            access = mobile_access(config)
    except GraphError:
        return [{'step': 'Employee sign-in', 'action': 'Setup could not read the Entra applications. An Entra administrator should grant admin consent and assign employees to the Mobile application.'}]
    handoffs.extend(ensure_admin_consent(config, access['consent'], interactive))
    sp_id = access['servicePrincipalId']
    portal = (f'https://entra.microsoft.com/#view/Microsoft_AAD_IAM/ManagedAppMenuBlade/~/Users/objectId/{sp_id}'
              f"/appId/{config['mobileClientId']}" if sp_id else
              'https://entra.microsoft.com/#view/Microsoft_AAD_IAM/StartboardApplicationsMenuBlade/~/AppAppsPreview '
              f"(search for {config['mobileClientId']})")
    entries = [e for e in (getattr(args, 'employees', '') or '').split(',') if e.strip()]
    if not access['assigned'] and not entries and interactive:
        entries = ask('Who can sign in? Employee emails or group names, comma-separated (Enter to do this later)',
                      '', interactive).split(',')
    if sp_id and any(e.strip() for e in entries):
        assigned, problems = assign_employees(config, sp_id, entries)
        if assigned:
            print('  Allowed to sign in: ' + ', '.join(assigned))
            access['assigned'] = True
        for entry, reason in problems:
            print(f'  {entry}: {reason}')
    if not access['assigned']:
        handoffs.append({'step': 'Employee access', 'action': 'Add employees or groups under Users and groups: ' + portal})
    return handoffs


# --- Admin portal sign-in ---------------------------------------------------

def portal_configured(app, graph_sp, redirect):
    if not app or not graph_sp:
        return False
    sign_in = {s.get('id') for s in graph_sp.get('oauth2PermissionScopes') or [] if s.get('value') in SIGN_IN_SCOPES}
    declared = {a.get('id') for r in app.get('requiredResourceAccess') or [] if r.get('resourceAppId') == GRAPH_APP_ID
                for a in r.get('resourceAccess') or []}
    return (redirect in ((app.get('web') or {}).get('redirectUris') or [])
            and any(c.get('name') == 'email' for c in (app.get('optionalClaims') or {}).get('idToken') or [])
            and len(sign_in) == len(SIGN_IN_SCOPES) and sign_in <= declared)


def portal_handoff(config, core):
    return {'step': PORTAL_STEP, 'action': (
        'An Application Administrator or Cloud Application Administrator runs this in Cloud Shell, '
        f"signed in to tenant {config['tenantId']}, then you run setup again:\n"
        f"    ~/mentra-install/mentra-private-cloud/scripts/configure-entra.sh --admin-portal-only "
        f"--core-client-id {config['coreApiClientId']} --admin-portal-url {core} --grant-admin-consent")}


def admin_portal(directory, config, state):
    """Registers admin portal sign-in on the Core app once Core's address exists; returns any step left."""
    core = state.get('outputs', {}).get('coreOrigin')
    if not core or config.get('adminPortalSignIn') is not True:
        return []
    try:
        app = core_app(config, 'id,web,optionalClaims,requiredResourceAccess')
        graph_sp = service_principal(config, GRAPH_APP_ID, 'id,oauth2PermissionScopes')
    except SetupError:
        app = graph_sp = None
    if not portal_configured(app, graph_sp, core + PORTAL_CALLBACK):
        try:
            run(['bash', str(ROOT / 'scripts/configure-entra.sh'), '--admin-portal-only', '--core-client-id',
                 config['coreApiClientId'], '--admin-portal-url', core], env=environment(config), explain=True)
        except SetupError as error:
            print(f'  Setup could not configure it with your account: {error}')
            return [portal_handoff(config, core)]
    portal = dict(state.get('adminPortal') or {}, url=core + '/')
    expires = certificate_expiry(config, app['id'], PORTAL_CERTIFICATE_LABEL) if app else ''
    if expires:
        portal['certificateExpires'] = expires
    portal.pop('secretExpires', None)
    checkpoint(directory, state, state['phase'], adminPortal=portal)
    return []


def other_handoffs(state, step):
    return [h for h in state.get('handoffs') or [] if h.get('step') != step]


def update_email_domains(args, directory, config, state, interactive):
    """Applies --email-domains, or asks a deployment that has none. True when the domains changed."""
    if getattr(args, 'email_domains', None):
        domains = email_domains(args.email_domains)
    elif 'verifiedEmailDomains' not in config and interactive:
        section(PORTAL_STEP)
        print('Organization Admins sign in to the admin portal with their work account. Core trusts their email only '
              'in your own domains.')
        domains = ask_email_domains(suggested_email_domain(signed_in_account()))
    else:
        return False
    if domains == config.get('verifiedEmailDomains'):
        return False
    if state['phase'] == 'infrastructure_verified':
        # The next install rolls the new domains out to Core.
        checkpoint(directory, state, 'deploying')
    update_configuration(directory, config, state, verifiedEmailDomains=domains)
    return True


# --- DNS --------------------------------------------------------------------

def find_azure_dns_zone(config, host):
    try:
        zones = azure(config, 'network', 'dns', 'zone', 'list')
    except SetupError:
        return None
    matches = [z for z in zones if host.endswith('.' + z['name'].lower().rstrip('.'))]
    return max(matches, key=lambda z: len(z['name'])) if matches else None


def wait_for_dns(config, state, attempts=40):
    import time
    for attempt in range(attempts):
        try:
            check_dns(config, state)
            return True
        except SetupError:
            if attempt + 1 < attempts:
                time.sleep(RETRY_SECONDS + 5)
    return False


def handle_dns(args, directory, config, state, interactive):
    # Returns True once the records resolve; otherwise prints the handoff.
    try:
        check_dns(config, state)
        return True
    except SetupError:
        pass
    hosts = [host for host, _ in custom_hostnames(config)]
    zone = find_azure_dns_zone(config, hosts[0])
    if zone and not all(host.endswith('.' + zone['name'].lower().rstrip('.')) for host in hosts):
        zone = None
    if zone and confirm(f"The DNS zone {zone['name']} is in this Azure subscription. Add the records now?", True, interactive):
        dns_args = argparse.Namespace(**dict(vars(args), dns_zone=zone['name'], dns_resource_group=zone['resourceGroup'],
                                             dns_subscription=None))
        try:
            configure_azure_dns(dns_args, directory, config, state)
        except SetupError as error:
            print(f'  Setup could not add the records itself: {error}')
        else:
            print('  Records added. Waiting for them to resolve...')
            if wait_for_dns(config, state):
                return True
            print(f"  They don't resolve yet. If {zone['name']} is not delegated to Azure DNS at your domain registrar "
                  '(check its NS records), add the records where your DNS is actually hosted.')
    print(f"Your DNS administrator needs to add these records for {' and '.join(hosts)} (DNS only, no proxy; leave mail "
          'records alone):')
    for record in state['dns']:
        print(f"  {record['type']:5} {record['name']}  ->  {record['value']}")
    print(f'They are also saved in {directory / "dns-records.json"}. When the records are in place, run setup again.')
    return False


# --- Teams meeting creation -------------------------------------------------

def create_meetings_app(directory, config, state):
    # Creates the Graph app that schedules meetings, or on a rerun reuses the one
    # setup recorded. Its certificate's private key goes to Key Vault the moment it exists.
    import time
    name = app_name(config, 'Meetings')
    graph_sp = service_principal(config, GRAPH_APP_ID)
    role = next(r for r in graph_sp['appRoles'] if r.get('value') == MEETINGS_PERMISSION)
    tag = 'mentraInstallerOwner:' + state['owner']
    if state.get('meetingsAppId'):
        found = graph(config, 'GET', graph_filter('applications', f"appId eq {odata(state['meetingsAppId'])}", 'id,appId'))['value']
        if not found:
            raise SetupError(f"The meetings app {state['meetingsAppId']} that setup created is no longer in Entra. "
                             'Pass --teams-client-id to use another app.')
        app = found[0]
    else:
        # Only an app setup created (tagged when created) is reused. Adopting another
        # app would extend the meetings permission to credentials its owners hold.
        found = graph(config, 'GET', graph_filter('applications', f"displayName eq {odata(name)}", 'id,appId,tags'))['value']
        mine = [a for a in found if tag in (a.get('tags') or [])]
        if len(mine) == 1:
            app = mine[0]
        elif found:
            raise SetupError(f'Entra already has an app named "{name}" that setup did not create. '
                             'Pass --teams-client-id to use it, or rename it and run setup again.')
        else:
            app = graph(config, 'POST', 'applications', {
                'displayName': name, 'signInAudience': 'AzureADMyOrg', 'tags': [tag],
                'requiredResourceAccess': [{'resourceAppId': GRAPH_APP_ID, 'resourceAccess': [{'id': role['id'], 'type': 'Role'}]}]})
        checkpoint(directory, state, state['phase'], meetingsAppId=app['appId'])
    sp = None
    for attempt in range(12):
        # A new registration takes a moment to become visible.
        sp = service_principal(config, app['appId'], 'id')
        if sp:
            break
        try:
            sp = graph(config, 'POST', 'servicePrincipals', {'appId': app['appId']})
            break
        except GraphError:
            time.sleep(5)
    if not sp:
        raise SetupError('The meetings application was created but its service principal is not available yet. Run setup again.')
    consent = None
    for attempt in range(ENTRA_ATTEMPTS):
        try:
            graph(config, 'POST', f"servicePrincipals/{graph_sp['id']}/appRoleAssignedTo",
                  {'principalId': sp['id'], 'resourceId': graph_sp['id'], 'appRoleId': role['id']})
            consent = True
            break
        except GraphError as error:
            # An existing grant also fails, and a new service principal can lag; 403 means no permission.
            consent = meetings_consent(config, app['appId'])
            if consent or error.code == 403:
                break
            time.sleep(ENTRA_RETRY_SECONDS)
    expires = None
    if not vault_get(config, teams_certificate(app['appId'])):
        expires = add_client_certificate(config, app['id'], teams_certificate(app['appId']), MEETINGS_CERTIFICATE_LABEL)
    return app['appId'], consent, expires


def meetings_consent(config, client_id):
    # True when the app holds the Graph application permission; None if unknown.
    try:
        graph_sp = service_principal(config, GRAPH_APP_ID)
        role = next(r for r in graph_sp['appRoles'] if r.get('value') == MEETINGS_PERMISSION)
        app_sp = service_principal(config, client_id, 'id')
        if not app_sp:
            return False
        granted = graph(config, 'GET', f"servicePrincipals/{app_sp['id']}/appRoleAssignments")['value']
        return any(a.get('appRoleId') == role['id'] and a.get('resourceId') == graph_sp['id'] for a in granted)
    except (GraphError, StopIteration, TypeError, KeyError):
        return None


TEAMS_ADMIN_API = '48ac35b8-9aa8-4d74-927d-1f4a14a0b239'  # Skype and Teams Tenant Admin API


def teams_policy_commands(client_id, organizer_id, tenant_id, previous_client_id=''):
    """A Teams administrator's PowerShell for meeting creation, safe to run more than once.

    Setup runs it with the signed-in account's tokens; anyone else runs it in
    Cloud Shell's PowerShell and signs in with a device code.
    """
    add = f"Set-CsApplicationAccessPolicy -Identity MentraMeetings -AppIds @{{Add='{client_id}'}}"
    commands = ['# Lets the Mentra meetings app create Teams meetings for your employees. Run it once as a Teams administrator.',
                'if (-not (Get-Module -ListAvailable MicrosoftTeams)) { Install-Module MicrosoftTeams -Scope CurrentUser -Force }',
                '# Loading the module can report that PowerShell remoting is unavailable; that is harmless here.',
                'Import-Module MicrosoftTeams -ErrorAction SilentlyContinue',
                "$ErrorActionPreference = 'Stop'",
                '# Setup passes tokens outside Cloud Shell; Cloud Shell signs in as you; elsewhere, a device code.',
                'if ($env:MENTRA_GRAPH_TOKEN) { Connect-MicrosoftTeams -AccessTokens @($env:MENTRA_GRAPH_TOKEN, $env:MENTRA_TEAMS_TOKEN) | Out-Null }',
                'elseif ($env:ACC_CLOUD) { Connect-MicrosoftTeams -Identity | Out-Null }',
                f'else {{ Connect-MicrosoftTeams -TenantId {tenant_id} -UseDeviceAuthentication | Out-Null }}',
                f"$app = '{client_id}'",
                '# Teams reports a missing policy as an error.',
                '$existing = try { Get-CsApplicationAccessPolicy -Identity MentraMeetings } catch { $null }',
                '# Granting to everyone copies MentraMeetings into Global, so Mentra\'s own apps never count as another policy.',
                f"$mentra = @($app, '{previous_client_id}') + @($existing.AppIds)",
                '# The policy is granted to everyone, so never take the place of another app\'s policy.',
                "$others = @(Get-CsApplicationAccessPolicy | Where-Object { $_.Identity -ne 'Tag:MentraMeetings' -and @($_.AppIds | Where-Object { $_ -notin $mentra }).Count })",
                'if ($others) {',
                '  Write-Output "MENTRA_TEAMS_POLICY_CONFLICT This tenant already has Teams application access policies: $(($others.Identity) -join \', \')."',
                '  Write-Output "Add the meetings app to the one your employees use: Set-CsApplicationAccessPolicy -Identity <policy> -AppIds @{Add=\'$app\'}"',
                '  exit 3',
                '}',
                '# Teams refuses to add an app that is already there, so re-runs only add what is missing.',
                f"if (-not $existing) {{ New-CsApplicationAccessPolicy -Identity MentraMeetings -AppIds {client_id} }} "
                f"elseif ($existing.AppIds -notcontains $app) {{ {add} }}"]
    if previous_client_id and previous_client_id != client_id:
        commands.append(f"if ($existing.AppIds -contains '{previous_client_id}') "
                        f"{{ Set-CsApplicationAccessPolicy -Identity MentraMeetings -AppIds @{{Remove='{previous_client_id}'}} }}"
                        '   # the Graph app it replaces')
    commands.append('Grant-CsApplicationAccessPolicy -PolicyName MentraMeetings -Global')
    if organizer_id:
        commands.append(f'Grant-CsApplicationAccessPolicy -PolicyName MentraMeetings -Identity {organizer_id}')
    commands.append("Write-Output 'MENTRA_TEAMS_POLICY_APPLIED Teams can take up to 30 minutes to apply it.'")
    return commands


def apply_teams_policy(config, script):
    """Run the Teams script as the signed-in account. Returns (applied, reason it wasn't)."""
    pwsh = shutil.which('pwsh')
    if not pwsh:
        return False, 'PowerShell is not installed here'
    tokens = {}
    # Cloud Shell signs Teams PowerShell in as the user (-Identity). Its Graph tokens carry an
    # audience Teams PowerShell rejects, so tokens are only passed elsewhere.
    for name, resource in () if os.environ.get('ACC_CLOUD') else (('MENTRA_GRAPH_TOKEN', 'https://graph.microsoft.com'),
                                                                  ('MENTRA_TEAMS_TOKEN', TEAMS_ADMIN_API)):
        try:
            tokens[name] = json.loads(run(['az', 'account', 'get-access-token', '--tenant', config['tenantId'],
                                           '--resource', resource, '--output', 'json']))['accessToken']
        except (SetupError, ValueError, KeyError):
            return False, 'your account could not get a Teams administrator sign-in'
    try:
        result = subprocess.run([pwsh, '-NoProfile', '-NonInteractive', '-File', str(script)], env=dict(os.environ, **tokens),
                                text=True, capture_output=True, timeout=900)
    except subprocess.TimeoutExpired:
        return False, 'Teams PowerShell did not finish within 15 minutes'
    output = re.sub(r'\x1b\[[0-9;]*m', '', (result.stdout or '') + '\n' + (result.stderr or ''))
    if result.returncode == 0 and 'MENTRA_TEAMS_POLICY_APPLIED' in output:
        return True, ''
    conflict = next((line for line in output.splitlines() if 'MENTRA_TEAMS_POLICY_CONFLICT' in line), '')
    if conflict:
        return False, conflict.split('MENTRA_TEAMS_POLICY_CONFLICT', 1)[1].strip()
    if re.search(r'(?i)access denied|forbidden|unauthori[sz]ed|not have (the )?permission|AADSTS', output):
        return False, 'your account is not a Teams administrator here (guest accounts are refused)'
    return False, 'Teams PowerShell failed: ' + (next((l.strip() for l in reversed(output.splitlines()) if l.strip()), '') or
                                                 f'exit {result.returncode}')[:300]


def permissions_page(app_id):
    # The app's API permissions page, where an administrator selects "Grant admin consent".
    return f'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationMenuBlade/~/CallAnAPI/appId/{app_id}'


def teams_certificate(client_id):
    return 'teams-graph-certificate-' + client_id


def configure_teams(args, directory, config, state, interactive=None):
    interactive = sys.stdin.isatty() and not getattr(args, 'yes', False) if interactive is None else interactive
    if not state.get('outputs', {}).get('keyVaultName') and state['phase'] not in ('deployed', 'infrastructure_verified'):
        raise SetupError('Finish installation first; meeting creation is added afterwards.')
    previous = config.get('teamsGraphClientId') or ''
    client_id = (getattr(args, 'teams_client_id', None) or previous).strip().lower()
    consent, expires, created = None, None, False
    if not client_id:
        if confirm('Create the Microsoft Graph app that schedules meetings now? (needs an Entra admin role)', True, interactive):
            client_id, consent, expires = create_meetings_app(directory, config, state)
            created = True
            print(f'  Created app {client_id}; its certificate\'s private key went straight to Key Vault.')
        else:
            client_id = ask('Client ID of your existing Graph app with OnlineMeetings.ReadWrite.All', '', interactive)
    if not GUID.fullmatch(client_id or ''):
        raise SetupError('A Graph application client ID is required for meeting creation.')
    # Each Graph app has its own certificate, so a new app's certificate leaves the
    # running deployment untouched until the rollout switches ID and certificate together.
    if not created:
        expires = ensure_teams_certificate(directory, config, state, client_id)
    organizer = getattr(args, 'teams_organizer', None) or (config.get('teamsGraphOrganizerId') or '')
    if not organizer and interactive:
        organizer = ask('Licensed account that hosts meetings for guests (email; Enter to skip)', '', interactive)
    if organizer and not GUID.fullmatch(organizer):
        user = resolve_principal(config, organizer)
        if not user or user.get('ambiguous') or user.get('collection') != 'users':
            raise SetupError(f'{organizer} is not a single Entra user; give the organizer\'s email address.')
        organizer = user['id']
    # Until the rollout below completes, the deployment counts as unfinished, so
    # running setup again retries it rather than reporting a finished install.
    checkpoint(directory, state, 'deploying')
    changes = {k: v for k, v in (('teamsGraphTenantId', config['tenantId']), ('teamsGraphClientId', client_id),
                                 ('teamsGraphOrganizerId', organizer)) if config.get(k, '') != v}
    if changes:
        update_configuration(directory, config, state, **changes)
    if consent is None:
        consent = meetings_consent(config, client_id)
    policy = teams_policy_commands(client_id, organizer, config['tenantId'], previous)
    # Kept with the setup files, for the Teams administrator who runs it.
    (directory / 'teams-policy.ps1').write_text('\n'.join(policy) + '\n')
    rollout = install(argparse.Namespace(**dict(vars(args), dns_ready=bool(state.get('domainVerified')))), directory, config, state)
    # The script takes Teams access away from the app it replaces, so it runs only once the
    # deployment uses the new app. It only ever adds this app, so a failed re-run leaves an
    # earlier success in place.
    earlier = state.get('teamsPolicyApplied') == client_id
    if rollout['status'] == 'infrastructure_verified':
        print('  Applying the Teams policy as your account...', flush=True)
        applied, reason = apply_teams_policy(config, directory / 'teams-policy.ps1')
    else:
        applied, reason = False, 'the deployment has not switched to this app yet'
    if applied:
        print('  Applied. Teams can take up to 30 minutes to apply it.')
    elif earlier:
        print(f'  Not applied again ({reason}); the policy applied earlier still covers this app.')
    else:
        print(f'  Not applied: {reason}.')
    applied = applied or earlier
    checkpoint(directory, state, state['phase'], teamsPolicyApplied=client_id if applied else '')
    result = {'status': 'meeting_creation_configured' if rollout['status'] == 'infrastructure_verified' else rollout['status'],
              'graphClientId': client_id, 'adminConsent': {True: 'granted', False: 'needed'}.get(consent, 'unknown'),
              'teamsPolicy': policy, 'teamsPolicyFile': str(directory / 'teams-policy.ps1'),
              'teamsPolicyApplied': applied, 'teamsPolicyReason': reason}
    if not consent:
        result['consentLink'] = permissions_page(client_id)
    if expires:
        result['certificateExpires'] = expires
    return result


def renew_certificates(args, directory, config, state):
    """Gives the Core app (admin portal sign-in) and the Graph meetings app a new certificate each, before the old
    ones expire. Entra gets each new certificate before Key Vault offers it, and the ones the running apps may hold stay
    valid, also when a renewal that failed halfway is run again, so they sign in throughout; Container Apps reads the new version at the next restart or within about 30
    minutes."""
    if state['phase'] not in ('deployed', 'infrastructure_verified'):
        raise SetupError('Finish installation first.')
    renewed = {}
    if config.get('adminPortalSignIn') is True:
        app = core_app(config, 'id')
        renewed['adminPortal'] = add_client_certificate(config, app['id'], PORTAL_CERTIFICATE, PORTAL_CERTIFICATE_LABEL)
        print('  Checking the new admin portal certificate with Microsoft sign-in...')
        check_certificate(config, config['coreApiClientId'], vault_get(config, PORTAL_CERTIFICATE).get('value', ''))
        checkpoint(directory, state, state['phase'], adminPortal=dict(state.get('adminPortal') or {}, certificateExpires=renewed['adminPortal']))
    if config.get('teamsGraphClientId'):
        renewed['teams'] = ensure_teams_certificate(directory, config, state, config['teamsGraphClientId'], renew=True)
    if not renewed:
        return {'status': 'nothing_to_renew'}
    return {'status': 'certificates_renewed', 'expires': renewed,
            'next': 'The running apps keep their previous certificate, which stays valid, until Container Apps reads the '
                    'new one at their next restart or within about 30 minutes.'}


# --- Upgrade -----------------------------------------------------------------

def find_previous_package(state):
    home = install_home()
    candidates = []
    if home:
        candidates += sorted((home / 'packages').glob('*/mentra-private-cloud'))
        candidates.append(home / 'mentra-private-cloud')
    for candidate in candidates:
        try:
            if candidate.resolve() != ROOT and digest(candidate / 'release.json') == state['releaseHash']:
                return candidate.resolve()
        except OSError:
            continue
    return None


def relink():
    home = install_home()
    link = home / 'mentra-private-cloud' if home else None
    if link is None or not link.is_symlink():
        return
    target = f'packages/{ROOT.parent.name}/mentra-private-cloud'
    if os.readlink(link) != target:
        temporary = home / '.mentra-private-cloud.link'
        temporary.unlink(missing_ok=True)
        temporary.symlink_to(target)
        temporary.replace(link)


def report_storage_account(config):
    # The account behind Core's report mount, even when the group holds others.
    if not config.get('environmentName'):
        return 'STORAGE_ACCOUNT'
    try:
        return azure(config, 'containerapp', 'env', 'storage', 'show', '--name', config['environmentName'],
                     '--resource-group', config['resourceGroup'], '--storage-name', 'core-attachments',
                     '--query', 'properties.azureFile.accountName') or 'STORAGE_ACCOUNT'
    except SetupError:
        return 'STORAGE_ACCOUNT'


def upgrade_command(args, directory, interactive=None):
    interactive = sys.stdin.isatty() and not getattr(args, 'yes', False) if interactive is None else interactive
    state = read_json(directory / 'state.json')
    pending = read_json(directory / 'upgrade.pending.json') if (directory / 'upgrade.pending.json').exists() else {}
    target_hash = digest(ROOT / 'release.json')
    if target_hash not in (state['releaseHash'], pending.get('targetReleaseHash')):
        previous = Path(args.previous_package).resolve() if getattr(args, 'previous_package', None) else find_previous_package(state)
        if not previous:
            raise SetupError('Cannot find the package this deployment runs. Pass --previous-package PATH to it.')
        old = read_json(previous / 'release.json')
        target = check_release()
        if release_version(target) < release_version(old):
            raise SetupError(f"This package ({target['releaseTag']}) is older than the deployment's ({old['releaseTag']}). "
                             f'Run {previous / "setup.sh"} instead.')
        section(f"Upgrade from {old['releaseTag']} to {target['releaseTag']}")
        if not upgradable_phase(config_for_phase(directory), state):
            raise SetupError(f"The current deployment has not finished setup ({state['phase']}). "
                             f'Finish it with {previous / "setup.sh"} first, then upgrade.')
        config = read_json(directory / 'deployment.config.json')
        check_upgradable(config)
        upcoming = dict(config, **{k: target[k] for k in ('sourceImage', 'releaseTag', 'managedMiniapps', 'clientMinVersion')},
                        clientRecommendedVersion=target['clientMinVersion'])
        # An upgrade is only confirmed against Azure's own preview of it.
        print_preview(preview(directory, upcoming, state), upcoming)
        print('Signing keys are safe in Key Vault. Back up your MongoDB database first: on MongoDB Atlas, take an\n'
              'on-demand snapshot (Backup > Take Snapshot Now); on a replica set you run, use your own backup.\n'
              'Snapshot the report files:\n'
              f"  az storage share-rm snapshot --resource-group {config['resourceGroup']} --name core-attachments "
              f"--storage-account {report_storage_account(config)}\n"
              'A software image can be rolled back, but database changes cannot.')
        confirmed = getattr(args, 'backup_confirmed', False) or confirm(
            'Have you backed up the database and report files, and are you ready to upgrade?', False, interactive)
        if not confirmed:
            raise SetupError('Upgrade not started. Run it again after backing up, or pass --backup-confirmed.')
        select_upgrade(argparse.Namespace(**dict(vars(args), previous_package=str(previous), backup_confirmed=True)), directory)
    config, state, release = load(directory)
    result = install(argparse.Namespace(**dict(vars(args), dns_ready=bool(state.get('domainVerified')))), directory, config, state)
    if result['status'] == 'infrastructure_verified':
        config, state, release = load(directory)
        portal_steps = admin_portal(directory, config, state)
        # Admin portal sign-in adds the Core app's Graph sign-in scopes, which a tenant
        # that blocks user consent must consent to before Organization Admins can sign in.
        checked = config.get('adminPortalSignIn') is True and not portal_steps
        consent_steps = []
        if checked:
            try:
                consented = mobile_access(config)['consent']
            except GraphError:
                consented = False
            consent_steps = ensure_admin_consent(config, consented, interactive)
        # Once checked, the consent step reflects the tenant now, not an earlier run.
        kept = [h for h in other_handoffs(state, PORTAL_STEP) if not (checked and h.get('step') == CONSENT_STEP)]
        checkpoint(directory, state, state['phase'], handoffs=kept + portal_steps + consent_steps)
        relink()
        result = dict(result, status='upgraded', release=release['releaseTag'])
    return result


# --- The guided command -----------------------------------------------------

def guided(args, directory):
    interactive = sys.stdin.isatty() and not getattr(args, 'yes', False)
    release = check_release()
    print(f"Mentra Private Cloud {release['releaseTag']} setup. Run this same command again at any time to continue.")
    if not (directory / 'state.json').exists():
        section('Your company and Azure subscription')
        init(args, directory)
    state = read_json(directory / 'state.json')
    pending = read_json(directory / 'upgrade.pending.json') if (directory / 'upgrade.pending.json').exists() else {}
    if digest(ROOT / 'release.json') not in (state['releaseHash'], pending.get('targetReleaseHash')):
        result = upgrade_command(args, directory, interactive)
        return finish(directory, result)
    config, state, release = load(directory)
    relink()
    if update_email_domains(args, directory, config, state, interactive):
        config, state, release = load(directory)
    if update_fleet(args, directory, config, state):
        config, state, release = load(directory)
    section('Checking the Azure subscription')
    ensure_providers(config, interactive)
    checks = preflight(config)
    if checks['resourceGroup'] == 'new' and state.get('outputs'):
        raise SetupError(f"Resource group {config['resourceGroup']} no longer exists, so this deployment was deleted. "
                         'To install again, follow "Start over" in the guide: remove the setup folder '
                         '~/mentra-install/mentra-state and the Entra apps, then run the install command.')
    entra_missing = not (config.get('coreApiClientId') and config.get('mobileClientId'))
    if state['phase'] in ('initialized', 'identity_configured'):
        section('Preview')
        checks = ensure_group(config, state)
        # Nothing in Entra changes before the confirmation; the preview uses
        # stand-in IDs for sign-in apps that don't exist yet.
        planned = dict(config, coreApiClientId=config.get('coreApiClientId') or PLANNED_APP_ID,
                       mobileClientId=config.get('mobileClientId') or PLANNED_APP_ID)
        print_preview(preview(directory, planned, state), config)
        if entra_missing:
            print(f"Setup also creates two Microsoft Entra app registrations for employee sign-in: "
                  f"\"{app_name(config, 'Core')}\" and \"{app_name(config, 'Mobile')}\".")
            if can_approve_sign_in(config) is False:
                print(f'Approving them for your organization usually takes an Entra {CONSENT_APPROVERS}, '
                      'and your account is none of these. If approval fails, setup prints a message to send to one '
                      'right after creating them; the install continues meanwhile.')
        print('These resources incur Azure charges; Key Vault and report storage use authenticated public endpoints.')
        if not confirm('Create these resources now? This takes about 20 minutes.', True, interactive):
            if checks['resourceGroup'] == 'new':
                # The group was created only for the preview and is still empty.
                print('  Removing the empty resource group created for the preview...')
                run(['az', 'group', 'delete', '--name', config['resourceGroup'], '--yes',
                     '--subscription', config['subscriptionId']])
            done = 'Nothing was created.' if entra_missing else 'No Azure resources were created.'
            return finish(directory, {'status': 'stopped', 'next': done + ' Run setup again when you are ready.'})
    if entra_missing:
        section('Creating the Microsoft sign-in apps')
        try:
            configure_entra(argparse.Namespace(**dict(vars(args), grant_admin_consent=False, core_client_id=None,
                                                      mobile_client_id=None)), directory, config, state)
        except SetupError as error:
            if 'did not create' in str(error):
                # The names are taken by apps another team owns; recreating them elsewhere would fail the same way.
                raise
            print(f'  Setup could not create them with your account: {error}')
            checkpoint(directory, state, state['phase'], handoffs=[entra_handoff(config, state, operator_object_id(config))])
            return finish(directory, {'status': 'awaiting_entra', 'next': (
                f'After the Entra administrator has run the command above, record the two IDs with '
                f'{setup_command()} configure-entra --core-client-id CORE_ID --mobile-client-id MOBILE_ID, '
                'then run setup again.')})
        config, state, release = load(directory)
    section('Employee sign-in')
    handoffs = entra_handoffs(args, config, interactive)
    checkpoint(directory, state, state['phase'], handoffs=handoffs)
    result = {'status': state['phase']}
    if state['phase'] == 'infrastructure_verified' and (getattr(args, 'mongo_url_stdin', False)
                                                         or getattr(args, 'fleet_mongo_url_stdin', False)):
        # A new connection string for a running deployment: Core and MFM read them from Key Vault, no rollout needed.
        section('The database')
        ensure_database(args, config)
    if state['phase'] != 'infrastructure_verified':
        section('Installing')
        dns_ready = False
        if state['phase'] == 'awaiting_dns':
            dns_ready = handle_dns(args, directory, config, state, interactive)
            if not dns_ready:
                return finish(directory, {'status': 'awaiting_dns', 'next': 'Run setup again once the DNS records are in place.'})
        result = install(argparse.Namespace(**dict(vars(args), dns_ready=dns_ready)), directory, config, state)
        if result['status'] == 'awaiting_dns':
            section('Your web address')
            if not handle_dns(args, directory, config, state, interactive):
                return finish(directory, {'status': 'awaiting_dns', 'next': 'Run setup again once the DNS records are in place.'})
            result = install(argparse.Namespace(**dict(vars(args), dns_ready=True)), directory, config, state)
        config, state, release = load(directory)
    section(PORTAL_STEP)
    checkpoint(directory, state, state['phase'], handoffs=handoffs + admin_portal(directory, config, state))
    section('Administrator key')
    admin = bootstrap_admin(args, directory, config, state)
    config, state, release = load(directory)
    if not config.get('teamsGraphClientId') and not state.get('teamsOffered') and interactive:
        section('Teams meeting creation (optional)')
        print('Employees can already join Teams meetings. Creating new meetings needs a Graph app and a Teams admin.')
        checkpoint(directory, state, state['phase'], teamsOffered=True)
        if confirm('Set up meeting creation now?', False, interactive):
            try:
                result['teams'] = configure_teams(args, directory, config, state, interactive)
            except SetupError as error:
                # Optional: the installation itself is done and still gets its summary.
                print(f'  Meeting creation was not set up: {error}')
                print(f'  Set it up later with: {setup_command()} configure-teams')
            config, state, release = load(directory)
    # An administrator may have approved sign-in during the install.
    consent_pending = refresh_consent_handoff(directory, config)
    result = finish(directory, dict(result, admin=admin))
    if consent_pending and interactive and result['phase'] == 'infrastructure_verified':
        wait_for_consent(directory, config)
    return result


def print_teams(teams):
    print(f"Meeting creation uses Graph app {teams['graphClientId']}; its certificate is in Key Vault.")
    if teams.get('certificateExpires'):
        print(f"Its certificate expires {teams['certificateExpires'][:10]}; renew it before then with {setup_command()} renew-certificates.")
    if teams.get('consentLink'):
        print('A Global Administrator or Privileged Role Administrator grants its Microsoft Graph permission here '
              '(select "Grant admin consent"): ' + teams['consentLink'])
    if teams.get('teamsPolicyApplied'):
        print('The Teams policy is applied; meeting creation works within about 30 minutes.')
        return
    path = teams.get('teamsPolicyFile', 'teams-policy.ps1')
    print(f'Still to do - Teams policy: a Teams administrator runs {path} once, in Cloud Shell after choosing '
          f'Switch to PowerShell: & {path}  (send them the file if they use their own Cloud Shell).')


def miniapp_backend_environments(config, core=''):
    """The environment each customer variant's backend needs: the same pair its bundle is stamped with, and the
    Core it trusts tokens from (MENTRA_CORE_URL), without which Mentra's backends refuse to start."""
    environments = {}
    for source, variant in sorted((config.get('miniappVariants') or {}).items()):
        name = (variant.get('packageName') or '').strip() or source
        url = (variant.get('backendUrl') or '').strip().rstrip('/')
        environments[name] = dict(PACKAGE_NAME=name, **({'PUBLIC_BASE_URL': url} if url else {}),
                                  **({'MENTRA_CORE_URL': core} if core else {}))
    return environments


def finish(directory, result):
    state = read_json(directory / 'state.json')
    config = read_json(directory / 'deployment.config.json')
    origin = state.get('outputs', {}).get('workspaceOrigin', '')
    section('Done' if state['phase'] == 'infrastructure_verified' else 'Status')
    if state['phase'] == 'infrastructure_verified':
        print(f'Mentra Private Cloud is running at {origin}')
        sign_in = f'install the Mentra App, tap Sign in to your organization, and enter {origin.removeprefix("https://")}.'
        if any(h.get('step') == CONSENT_STEP for h in state.get('handoffs') or []):
            print('Employees cannot sign in yet: an Entra administrator must approve Mentra first (see "Still to do - '
                  f'{CONSENT_STEP}" below). Then employees {sign_in}')
        else:
            print(f'Employees: {sign_in}')
        core = state.get('outputs', {}).get('coreOrigin')
        if core and config.get('adminPortalSignIn') is True:
            print(f'Admin portal: {core}/ (Organization Admins sign in with their work account)')
        expires = (state.get('adminPortal') or {}).get('certificateExpires')
        if expires:
            print(f'Its certificate expires {expires[:10]}; renew it before then with {setup_command()} renew-certificates.')
        portal = state.get('outputs', {}).get('portalOrigin')
        if portal and config.get('fleet'):
            print(f'Mentra Portal: {portal}/ (workspaces and Fleet Management; Organization Admins also see the '
                  'organization view)')
        print(f'Administrator key: {admin_key_command(config)}')
        if core:
            print(f'Feedback reports: curl -H "Authorization: Bearer $({admin_key_command(config)})" {core}/api/admin/reports')
        teams = result.get('teams')
        if teams:
            print_teams(teams)
        elif not config.get('teamsGraphClientId'):
            print(f'Teams meeting creation is off. Turn it on later with: {setup_command()} configure-teams')
        else:
            # Follow-ups another administrator may still owe, until they are done.
            if meetings_consent(config, config['teamsGraphClientId']) is False:
                print('Still to do - Graph permission for meeting creation (Global Administrator or Privileged Role '
                      'Administrator, select "Grant admin consent"): ' + permissions_page(config['teamsGraphClientId']))
            if (directory / 'teams-policy.ps1').exists() and state.get('teamsPolicyApplied') != config['teamsGraphClientId']:
                print(f"Still to do - Teams policy: a Teams administrator runs {directory / 'teams-policy.ps1'} once "
                      '(Cloud Shell, Switch to PowerShell), or run configure-teams again as one.')
    for name, environment in miniapp_backend_environments(config, state.get('outputs', {}).get('coreOrigin', '')).items():
        settings = ' '.join(f'{key}={value}' for key, value in environment.items())
        print(f'Backend of {name}: run Mentra\'s backend image for it with {settings}')
    for handoff in state.get('handoffs') or []:
        print(f"Still to do - {handoff['step']}: {handoff['action']}")
    if not config.get('verifiedEmailDomains'):
        print(f'Still to do - {PORTAL_STEP}: give the email domains your Entra directory issues, so Organization Admins '
              f'can sign in: {setup_command()} --email-domains DOMAIN[,DOMAIN]')
    print(f'To check status or continue later, run: {setup_command()}')
    print('To upgrade later, run the install command from the documentation again.')
    return dict(result, phase=state['phase'], workspace=origin)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog='Run without a command for guided setup: it installs and continues an interrupted install. '
               'To upgrade, run the install command again; it downloads the new release and starts its setup.')
    parser.add_argument('command', nargs='?', default='guided',
                        choices=('guided', 'init', 'preflight', 'plan', 'configure-entra', 'configure-mirror', 'configure-azure-dns',
                                 'configure-teams', 'check-teams', 'install', 'resume', 'status', 'verify', 'bootstrap-admin',
                                 'upgrade', 'diagnostics', 'renew-certificates'))
    parser.add_argument('--directory', help='Setup state folder (default: mentra-state next to the installed package)')
    parser.add_argument('--config', help='JSON answers for init; otherwise edit deployment.config.json')
    parser.add_argument('--yes', action='store_true', help='Accept defaults without prompting (for automation)')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--dns-ready', action='store_true')
    parser.add_argument('--grant-admin-consent', action='store_true')
    parser.add_argument('--core-client-id', help='configure-entra: Core app an Entra administrator created')
    parser.add_argument('--mobile-client-id', help='configure-entra: Mobile app an Entra administrator created')
    parser.add_argument('--employees', help='Comma-separated employee emails or group names allowed to sign in')
    parser.add_argument('--email-domains', help='Comma-separated email domains your Entra directory issues; Core treats '
                        'an email as verified only in these (Organization Admins need one)')
    parser.add_argument('--mirror', help='Approved Azure registry/repository for configure-mirror; release digest stays pinned')
    parser.add_argument('--dns-zone', help='Existing Azure DNS zone for configure-azure-dns')
    parser.add_argument('--dns-resource-group', help='Resource group containing the Azure DNS zone')
    parser.add_argument('--dns-subscription', help='DNS subscription, if different; must belong to the same Entra tenant')
    parser.add_argument('--teams-user', help='Employee object ID or UPN for check-teams; no license assignment is performed')
    parser.add_argument('--teams-client-id', help='Existing Graph app for configure-teams (default: create one)')
    parser.add_argument('--teams-organizer', help='Licensed account (email or object ID) that hosts meetings for guests')
    parser.add_argument('--mongo-url-stdin', action='store_true',
                        help="Read Core's MongoDB connection string from standard input and store it in Key Vault")
    parser.add_argument('--fleet', action='store_true',
                        help='Install Fleet: Mentra Portal and MFM, with Fleet Management and the organization view')
    parser.add_argument('--fleet-mongo-url-stdin', action='store_true',
                        help="Read MFM's own MongoDB connection string from standard input and store it in Key Vault")
    parser.add_argument('--backup-confirmed', action='store_true', help='Confirm the database and report files are backed up before upgrade')
    parser.add_argument('--previous-package', help='Package the deployment currently runs (default: found automatically)')
    args = parser.parse_args()
    directory = Path(args.directory).resolve() if args.directory else default_directory().resolve()
    try:
        if directory.is_relative_to(ROOT):
            raise SetupError('Keep setup state outside the installer package; from ~/mentra-install use --directory ./mentra-state.')
        with locked(directory):
            if args.command == 'guided':
                result = guided(args, directory)
                if result.get('status') in ('stopped', 'awaiting_dns', 'awaiting_entra'):
                    print(result['next'])
                return
            if args.command == 'init':
                emit(args, init(args, directory))
                return
            if args.command == 'upgrade':
                result = upgrade_command(args, directory)
                emit(args, result) if args.json else finish(directory, result)
                return
            config, state, release = load(directory)
            relink()
            commands = {
                'preflight': lambda: preflight(config),
                'plan': lambda: plan(args, directory, config, state),
                'configure-entra': lambda: configure_entra(args, directory, config, state),
                'configure-mirror': lambda: configure_mirror(args, directory, config, state),
                'configure-azure-dns': lambda: configure_azure_dns(args, directory, config, state),
                'configure-teams': lambda: configure_teams(args, directory, config, state),
                'check-teams': lambda: check_teams(args, directory, config, state),
                'install': lambda: install(args, directory, config, state),
                'resume': lambda: install(args, directory, config, state),
                'verify': lambda: verify(args, directory, config, state),
                'bootstrap-admin': lambda: bootstrap_admin(args, directory, config, state),
                'status': lambda: state,
                'diagnostics': lambda: diagnostics(directory, state, release),
                'renew-certificates': lambda: renew_certificates(args, directory, config, state),
            }
            result = commands[args.command]()
            if args.command == 'configure-teams' and not args.json:
                print_teams(result)
            else:
                emit(args, result)
    except (SetupError, KeyError, TypeError, ValueError, OSError) as exc:
        print(f'Setup stopped: {exc}', file=sys.stderr)
        sys.exit(1)
    except (KeyboardInterrupt, EOFError):
        print('\nSetup paused. Run the same command again to continue.', file=sys.stderr)
        sys.exit(130)


def diagnostics(directory, state, release):
    # No Azure logs, environment dump, config secrets, reports,
    # account tokens, or customer employee identifiers are exported.
    value = {k: state.get(k) for k in ('schemaVersion', 'deploymentId', 'phase', 'updatedAt', 'verifiedAt')}
    value['release'] = release['releaseTag']
    value['checks'] = state.get('checks', {})
    write_json(directory / 'diagnostics.json', value)
    return {'file': str(directory / 'diagnostics.json'), 'next': 'Review before sharing. No automatic upload.'}


if __name__ == '__main__':
    main()
