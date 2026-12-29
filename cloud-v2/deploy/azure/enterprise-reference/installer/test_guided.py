"""Guided setup, Key Vault, preview and one-command upgrade; no Azure resources are created."""
import argparse
import base64
import contextlib
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import unquote as urllib_unquote

SPEC = importlib.util.spec_from_file_location('mentra_setup_guided', Path(__file__).with_name('setup.py'))
setup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(setup)
SUB = '11111111-1111-1111-1111-111111111111'
TENANT = '22222222-2222-2222-2222-222222222222'
RELEASE = dict(sourceImage='ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64, releaseTag='3.3.0-dev.2',
               clientMinVersion='3.3.0', managedMiniapps=[])


def change(kind, name, change_type, delta=None):
    return {'resourceId': f'/subscriptions/{SUB}/resourceGroups/rg/providers/{kind}/{name}', 'changeType': change_type,
            'delta': delta or []}


class GuidedTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # Tests never reach Azure: an az call that a test forgot to replace fails here.
        guard = Path(self.temp.name) / 'no-azure'
        guard.mkdir()
        (guard / 'az').write_text('#!/bin/sh\necho "Tests never call Azure: az $*" >&2\nexit 97\n')
        (guard / 'az').chmod(0o755)
        no_azure = patch.dict(os.environ, {'PATH': f"{guard}:{os.environ['PATH']}"})
        no_azure.start()
        self.addCleanup(no_azure.stop)
        for name in ('ENTRA_RETRY_SECONDS', 'RETRY_SECONDS'):
            fast = patch.object(setup, name, 0)
            fast.start()
            self.addCleanup(fast.stop)
        self.home = Path(self.temp.name) / 'mentra-install'
        self.directory = self.home / 'mentra-state'
        self.directory.mkdir(parents=True, mode=0o700)
        self.args = argparse.Namespace(json=False, config=None, dns_ready=False, grant_admin_consent=False, yes=True,
                                       employees='', previous_package=None, backup_confirmed=False,
                                       teams_client_id=None, teams_organizer=None)
        self.config = dict(subscriptionId=SUB, tenantId=TENANT, resourceGroup='rg-test', location='westus2',
                           workspaceHostname='', coreApiClientId=SUB, mobileClientId=TENANT, deploymentId='acme-mentra',
                           displayName='ACME', keyVaultName='kvacmementra12345678', coreName='ca-acme-core',
                           coreIdentityName='id-acme-core', runtimeIdentityName='id-acme-runtime',
                           resourceTags={'mentraInstallerOwner': 'owner'}, **RELEASE)

    group = 'owned'

    def certificates(self, object_id, existing=()):
        """A stand-in for one app registration's certificate credentials, as setup reads and replaces them."""
        store = {'credentials': [dict(c) for c in existing], 'patches': []}
        def handle(method, path, body):
            if method == 'GET' and path == f'applications/{object_id}?$select=keyCredentials':
                return {'keyCredentials': [dict(c) for c in store['credentials']]}
            if method == 'PATCH' and path == f'applications/{object_id}' and 'keyCredentials' in (body or {}):
                store['patches'].append(body['keyCredentials'])
                store['credentials'] = [dict(c, keyId=c.get('keyId') or f"key-{len(store['patches'])}-{i}",
                                             startDateTime=c.get('startDateTime') or setup.now(),
                                             endDateTime=c.get('endDateTime') or '2028-12-21T00:00:00Z')
                                        for i, c in enumerate(body['keyCredentials'])]
                return {}
            return None
        return store, handle

    def write_state(self, phase, release_hash='this-release', **extra):
        setup.write_json(self.directory / 'deployment.config.json', self.config)
        state = dict(dict(schemaVersion=1, deploymentId='acme-mentra', releaseHash=release_hash, owner='owner',
                          binding={k: self.config.get(k) for k in setup.BINDING_KEYS}, phase=phase, outputs={}), **extra)
        setup.write_json(self.directory / 'state.json', state)
        return state

    @contextlib.contextmanager
    def steps(self, phase_after_install='infrastructure_verified'):
        """Replace every Azure-facing step; record the order guided setup calls them."""
        calls = []
        def record(name, result=None, effect=None):
            def step(*args, **kwargs):
                calls.append(name)
                if effect:
                    effect()
                return result
            return step
        def installed():
            state = setup.read_json(self.directory / 'state.json')
            state.update(phase=phase_after_install, outputs={'workspaceOrigin': 'https://acme.example', 'coreOrigin': 'https://core.example'})
            setup.write_json(self.directory / 'state.json', state)
        with patch.object(setup, 'check_release', return_value=RELEASE), \
             patch.object(setup, 'digest', side_effect=lambda p: 'this-release' if Path(p).name == 'release.json' else 'config-hash'), \
             patch.object(setup, 'ensure_providers', record('providers')), \
             patch.object(setup, 'preflight', record('preflight', {'resourceGroup': 'owned'})), \
             patch.object(setup, 'configure_entra', record('entra')), \
             patch.object(setup, 'entra_handoffs', record('handoffs', [])), \
             patch.object(setup, 'ensure_group', record('group', {'resourceGroup': self.group})), \
             patch.object(setup, 'preview', record('preview', {'create': ['Key Vault kv'], 'change': [], 'unchanged': 0})), \
             patch.object(setup, 'run', record('run', '')), \
             patch.object(setup, 'install', record('install', {'status': phase_after_install}, installed)), \
             patch.object(setup, 'admin_portal', record('portal', [])), \
             patch.object(setup, 'bootstrap_admin', record('admin', {'status': 'admin_key_ready'})), \
             patch.object(setup, 'upgrade_command', record('upgrade', {'status': 'upgraded'})):
            yield calls

    def test_fresh_install_runs_each_step_once_in_order(self):
        self.write_state('identity_configured')
        with self.steps() as calls:
            result = setup.guided(self.args, self.directory)
        self.assertEqual(calls, ['providers', 'preflight', 'group', 'preview', 'handoffs', 'install', 'portal', 'admin'])
        self.assertEqual(result['workspace'], 'https://acme.example')

    def test_rerun_after_install_only_checks_and_reports(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'})
        with self.steps() as calls:
            setup.guided(self.args, self.directory)
        self.assertNotIn('install', calls)
        self.assertNotIn('preview', calls)

    def test_a_new_connection_string_reaches_a_running_deployment_without_a_rollout(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'})
        self.args.mongo_url_stdin = True
        with self.steps() as calls, patch.object(setup, 'ensure_database') as database, \
             contextlib.redirect_stdout(io.StringIO()):
            setup.guided(self.args, self.directory)
        database.assert_called_once_with(self.args, setup.read_json(self.directory / 'deployment.config.json'))
        self.assertNotIn('install', calls)

    def test_new_package_hands_over_to_upgrade(self):
        self.write_state('infrastructure_verified', release_hash='older-release')
        with self.steps() as calls:
            setup.guided(self.args, self.directory)
        self.assertEqual(calls, ['upgrade'])

    def test_dns_pause_continues_when_records_resolve(self):
        self.config['workspaceHostname'] = 'mentra.acme.example'
        self.write_state('awaiting_dns', dns=[{'type': 'CNAME', 'name': 'mentra.acme.example', 'value': 'app.azure'}])
        with self.steps() as calls, patch.object(setup, 'handle_dns', return_value=False):
            result = setup.guided(self.args, self.directory)
        self.assertEqual(result['status'], 'awaiting_dns')
        self.assertNotIn('install', calls)
        with self.steps() as calls, patch.object(setup, 'handle_dns', return_value=True) as dns:
            setup.guided(self.args, self.directory)
        self.assertIn('install', calls)
        dns.assert_called_once()

    def test_declining_the_preview_creates_nothing(self):
        # A first run: no sign-in apps yet, and the preview's resource group is new.
        self.config.update(coreApiClientId='', mobileClientId='')
        self.write_state('initialized')
        self.group = 'new'
        with self.steps() as calls, patch.object(setup, 'confirm', return_value=False):
            result = setup.guided(self.args, self.directory)
        self.assertEqual(result['status'], 'stopped')
        for step in ('entra', 'handoffs', 'install'):
            self.assertNotIn(step, calls)
        # The empty group made for the preview is removed again.
        self.assertEqual(calls[-1], 'run')

    def test_without_entra_rights_setup_hands_off_and_then_records_the_apps(self):
        self.config.update(coreApiClientId='', mobileClientId='')
        self.write_state('initialized')
        with self.steps() as calls, patch.object(setup, 'configure_entra', side_effect=setup.SetupError('Insufficient privileges')), \
             patch.object(setup, 'finish', side_effect=lambda d, r: r):
            result = setup.guided(self.args, self.directory)
        self.assertEqual(result['status'], 'awaiting_entra')
        handoff = setup.read_json(self.directory / 'state.json')['handoffs'][0]['action']
        self.assertIn('--installer-owner owner', handoff)
        self.assertIn('configure-entra --core-client-id CORE_ID --mobile-client-id MOBILE_ID', handoff)
        # The administrator's apps are recorded after a read-only check.
        state = setup.read_json(self.directory / 'state.json')
        args = argparse.Namespace(core_client_id=SUB.upper(), mobile_client_id=TENANT)
        with patch.object(setup, 'preflight'), \
             patch.object(setup, 'graph', return_value={'value': [{'signInAudience': 'AzureADMyOrg'}]}) as graph, \
             patch.object(setup, 'digest', return_value='config-hash'):
            setup.configure_entra(args, self.directory, self.config, state)
        self.assertTrue(all(call.args[1] == 'GET' for call in graph.call_args_list))
        config = setup.read_json(self.directory / 'deployment.config.json')
        self.assertEqual((config['coreApiClientId'], config['mobileClientId']), (SUB, TENANT))

    def test_a_deleted_deployment_says_how_to_start_over(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'})
        with self.steps() as calls, patch.object(setup, 'preflight', return_value={'resourceGroup': 'new'}):
            with self.assertRaisesRegex(setup.SetupError, 'no longer exists.*Start over'):
                setup.guided(self.args, self.directory)
        self.assertNotIn('install', calls)

    def test_the_entra_handoff_quotes_company_names_for_the_shell(self):
        handoff = setup.entra_handoff(dict(self.config, displayName='ACME "$(rm -rf ~)"'), {'owner': 'owner'})['action']
        self.assertIn("--core-name 'ACME \"$(rm -rf ~)\" Mentra Core (acme-mentra)'", handoff)
        self.assertNotIn('--core-owner', handoff)

    def test_the_entra_handoff_makes_the_operator_an_owner_of_core(self):
        # So the operator can later add Core's admin portal client secret without an Entra role.
        handoff = setup.entra_handoff(self.config, {'owner': 'owner'}, operator=TENANT)['action']
        self.assertIn(f'--installer-owner owner --core-owner {TENANT} --grant-admin-consent', handoff)

    def test_an_upgrade_without_a_preview_does_not_continue(self):
        old, new, hashes = self.upgrade_packages('3.3.0-dev.1', '3.3.0-dev.2')
        self.write_state('infrastructure_verified', release_hash='old-release')
        self.args.backup_confirmed = True
        with patch.object(setup, 'ROOT', new), patch.object(setup, 'digest', side_effect=lambda p: hashes.get(str(p), 'x')), \
             patch.object(setup, 'check_release', return_value=RELEASE), \
             patch.object(setup, 'preview', side_effect=setup.SetupError('deploy.sh failed (exit 1): AuthorizationFailed')), \
             patch.object(setup, 'select_upgrade') as select:
            with self.assertRaisesRegex(setup.SetupError, 'AuthorizationFailed'):
                setup.upgrade_command(self.args, self.directory, interactive=False)
        select.assert_not_called()

    def test_app_names_name_the_deployment(self):
        self.assertEqual(setup.app_name(self.config, 'Mobile'), 'ACME Mentra Mobile (acme-mentra)')

    def test_sign_in_apps_are_created_only_after_confirmation(self):
        self.config.update(coreApiClientId='', mobileClientId='')
        self.write_state('initialized')
        previews = []
        with self.steps() as calls, patch.object(setup, 'preview', side_effect=lambda d, c, s: previews.append(c) or
                                                 {'create': [], 'change': [], 'unchanged': 0}):
            setup.guided(self.args, self.directory)
        self.assertLess(calls.index('group'), calls.index('entra'))
        self.assertEqual(previews[0]['mobileClientId'], setup.PLANNED_APP_ID)

    def test_preview_summary_ignores_server_defaults_and_unresolved_references(self):
        preview = {'bootstrap': {'changes': [change('Microsoft.KeyVault/vaults', 'kvacme', 'Create')]},
                   'main': {'changes': [
                       change('Microsoft.App/containerApps', 'ca-acme-core', 'Modify', [
                           {'path': 'properties.runningStatus', 'propertyChangeType': 'Delete'},
                           {'path': 'properties.template.containers', 'propertyChangeType': 'Modify', 'children': [
                               {'path': '0.image', 'propertyChangeType': 'Modify', 'after': 'reg.azurecr.io/x@sha256:b'}]}]),
                       change('Microsoft.App/managedEnvironments', 'cae-acme', 'Modify', [
                           {'path': 'properties.peerAuthentication', 'propertyChangeType': 'Delete'}]),
                       change('Microsoft.Authorization/roleAssignments', 'guid', 'Modify', [
                           {'path': 'properties.principalId', 'propertyChangeType': 'Modify', 'after': "[reference('x')]"}]),
                       change('Microsoft.App/managedEnvironments/cae-acme/storages', 'core-attachments', 'NoChange')]}}
        preview['bootstrap']['changes'].append(dict(change('Microsoft.Authorization/roleAssignments', 'a1de', 'Create'), after={
            'properties': {'roleDefinitionId': '/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6'}}))
        summary = setup.summarize_preview(preview)
        self.assertEqual(summary['create'], ['Key Vault kvacme', 'Role assignment an app can read one of its own secrets'])
        self.assertEqual(summary['change'], ['Container App ca-acme-core: new software image'])
        self.assertEqual(summary['unchanged'], 3)

    def test_vault_writes_pass_values_by_private_file_and_wait_for_access(self):
        seen = []
        def run(argv, **kwargs):
            path = Path(argv[argv.index('--file') + 1])
            seen.append((argv, path.read_text(), path.stat().st_mode & 0o777))
            stderr = 'ERROR: (Forbidden) Caller is not authorized' if len(seen) < 3 else ''
            return setup.subprocess.CompletedProcess(argv, 1 if stderr else 0, '"id"', stderr)
        with patch.object(setup.subprocess, 'run', side_effect=run), patch.object(setup, 'RETRY_SECONDS', 0), \
             patch.object(setup, 'grant_vault_access') as grant:
            setup.vault_set(self.config, 'teams-graph-client-secret', 'private-value', keyId='abc')
        self.assertEqual(len(seen), 3)
        # An administrator without access yet (say, resuming someone else's install) is given it once.
        grant.assert_called_once_with(self.config)
        argv, value, mode = seen[-1]
        self.assertEqual((value, mode), ('private-value', 0o600))
        self.assertNotIn('private-value', argv)
        self.assertEqual(argv[argv.index('--tags') + 1], 'keyId=abc')
        self.assertEqual(argv[argv.index('--vault-name') + 1], 'kvacmementra12345678')

    def test_vault_access_is_granted_by_the_ownership_template(self):
        with patch.object(setup, 'run') as run:
            setup.grant_vault_access(self.config)
        argv = run.call_args[0][0]
        self.assertEqual(argv[2:3], ['--bootstrap-only'])
        self.assertTrue(argv[1].endswith('scripts/deploy.sh'))
        self.assertFalse(Path(argv[3]).exists())

    def test_vault_errors_other_than_access_propagation_are_shown_at_once(self):
        result = setup.subprocess.CompletedProcess([], 1, '', 'ERROR: (Forbidden) Client address is not authorized\nInner error: {"code":"ForbiddenByFirewall"}')
        with patch.object(setup.subprocess, 'run', return_value=result) as run, patch.object(setup, 'grant_vault_access') as grant:
            with self.assertRaisesRegex(setup.SetupError, 'Client address is not authorized'):
                setup.vault_get(self.config, 'x')
        self.assertEqual(run.call_count, 1)
        grant.assert_not_called()

    def test_preview_counts_repeated_changes(self):
        grant = {'changeType': 'Create', 'resourceId': '/subscriptions/s/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv/secrets/a/providers/Microsoft.Authorization/roleAssignments/g',
                 'after': {'properties': {'roleDefinitionId': '/x/4633458b-17de-408a-b874-0445c86b69e6'}}}
        summary = setup.summarize_preview({'access': {'changes': [dict(grant, resourceId=grant['resourceId'] + str(i)) for i in range(5)]}})
        self.assertEqual(summary['create'], ['Role assignment an app can read one of its own secrets (x5)'])

    def test_graph_repeats_only_requests_that_are_safe_to_repeat(self):
        def http_error(code):
            return setup.urllib.error.HTTPError('url', code, 'x', {'Retry-After': '0'}, None)
        for method, code, calls in (('GET', 503, setup.GRAPH_ATTEMPTS), ('POST', 503, 1), ('POST', 429, setup.GRAPH_ATTEMPTS)):
            with self.subTest(method=method, code=code), patch.object(setup, 'graph_token', return_value='t'), \
                 patch.object(setup, 'GRAPH_RETRY_SECONDS', 0), \
                 patch.object(setup.urllib.request, 'urlopen', side_effect=http_error(code)) as urlopen:
                with self.assertRaises(setup.GraphError):
                    setup.graph(self.config, method, 'applications', {} if method == 'POST' else None)
                self.assertEqual(urlopen.call_count, calls)

    def test_vault_reports_missing_secret_without_retrying(self):
        result = setup.subprocess.CompletedProcess([], 1, '', 'ERROR: (SecretNotFound) A secret with (name/id) x was not found')
        with patch.object(setup.subprocess, 'run', return_value=result) as run:
            self.assertIsNone(setup.vault_get(self.config, 'x'))
        self.assertEqual(run.call_count, 1)

    def test_pre_key_vault_deployments_are_refused_before_anything_changes(self):
        packages = self.home / 'packages'
        old = packages / '3.3.0-dev.1/mentra-private-cloud'
        new = packages / '3.3.0-dev.2/mentra-private-cloud'
        for package, tag in ((old, '3.3.0-dev.1'), (new, '3.3.0-dev.2')):
            package.mkdir(parents=True)
            (package / 'release.json').write_text(json.dumps({'releaseTag': tag}))
        (self.home / 'mentra-private-cloud').symlink_to('packages/3.3.0-dev.1/mentra-private-cloud')
        legacy = {k: v for k, v in self.config.items() if k not in ('keyVaultName', 'coreIdentityName', 'runtimeIdentityName')}
        self.config = dict(legacy, pullIdentityName='id-acme-pull')
        self.write_state('infrastructure_verified', release_hash='old-release')
        hashes = {str(old / 'release.json'): 'old-release', str(new / 'release.json'): 'new-release'}
        before = (self.directory / 'state.json').read_bytes()
        with patch.object(setup, 'ROOT', new), patch.object(setup, 'digest', side_effect=lambda p: hashes.get(str(p), 'config-hash')), \
             patch.object(setup, 'check_release', return_value=RELEASE), patch.object(setup, 'preview') as preview, \
             patch.object(setup, 'select_upgrade') as select:
            with self.assertRaisesRegex(setup.SetupError, 'pre-release installer'):
                setup.upgrade_command(self.args, self.directory, interactive=False)
        preview.assert_not_called()
        select.assert_not_called()
        self.assertEqual((self.directory / 'state.json').read_bytes(), before)
        self.assertFalse((self.directory / 'upgrade.pending.json').exists())

    def upgrade_packages(self, old_tag, new_tag):
        packages = self.home / 'packages'
        old = packages / f'{old_tag}/mentra-private-cloud'
        new = packages / f'{new_tag}/mentra-private-cloud'
        for package, tag in ((old, old_tag), (new, new_tag)):
            package.mkdir(parents=True)
            (package / 'release.json').write_text(json.dumps({'releaseTag': tag}))
        (self.home / 'mentra-private-cloud').symlink_to(f'packages/{old_tag}/mentra-private-cloud')
        hashes = {str(old / 'release.json'): 'old-release', str(new / 'release.json'): 'new-release'}
        return old, new, hashes

    def test_an_older_package_is_refused_before_the_preview(self):
        old, new, hashes = self.upgrade_packages('3.3.0-dev.5', '3.3.0-dev.2')
        self.write_state('infrastructure_verified', release_hash='old-release')
        with patch.object(setup, 'ROOT', new), patch.object(setup, 'digest', side_effect=lambda p: hashes.get(str(p), 'x')), \
             patch.object(setup, 'check_release', return_value=RELEASE), patch.object(setup, 'preview') as preview:
            with self.assertRaisesRegex(setup.SetupError, f'older than the deployment.*{old}'):
                setup.upgrade_command(self.args, self.directory, interactive=False)
        preview.assert_not_called()

    def test_a_deployment_failing_verification_can_still_be_upgraded(self):
        self.assertTrue(setup.upgradable_phase(self.config, {'phase': 'deployed'}))
        self.assertFalse(setup.upgradable_phase(dict(self.config, workspaceHostname='mentra.acme.example'), {'phase': 'deployed'}))
        self.assertFalse(setup.upgradable_phase(self.config, {'phase': 'deploying'}))

    def test_dns_that_setup_cannot_write_is_handed_off(self):
        state = self.write_state('awaiting_dns', dns=[{'type': 'CNAME', 'name': 'mentra.acme.example', 'value': 'app'},
                                                      {'type': 'TXT', 'name': 'asuid.mentra.acme.example', 'value': 'id'}])
        self.config['workspaceHostname'] = 'mentra.acme.example'
        with patch.object(setup, 'check_dns', side_effect=setup.SetupError('not yet')), \
             patch.object(setup, 'find_azure_dns_zone', return_value={'name': 'acme.example', 'resourceGroup': 'rg-dns'}), \
             patch.object(setup, 'configure_azure_dns', side_effect=setup.SetupError('AuthorizationFailed')), \
             patch.object(setup, 'confirm', return_value=True), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(setup.handle_dns(self.args, self.directory, self.config, state, interactive=False))
        self.assertIn('could not add the records itself', out.getvalue())
        self.assertIn('CNAME mentra.acme.example', out.getvalue())

    def test_upgrade_finds_the_running_package_confirms_backups_and_relinks(self):
        packages = self.home / 'packages'
        old = packages / '3.3.0-dev.1/mentra-private-cloud'
        new = packages / '3.3.0-dev.2/mentra-private-cloud'
        for package, tag in ((old, '3.3.0-dev.1'), (new, '3.3.0-dev.2')):
            package.mkdir(parents=True)
            (package / 'release.json').write_text(json.dumps({'releaseTag': tag}))
        (self.home / 'mentra-private-cloud').symlink_to('packages/3.3.0-dev.1/mentra-private-cloud')
        self.write_state('infrastructure_verified', release_hash='old-release')
        hashes = {str(old / 'release.json'): 'old-release', str(new / 'release.json'): 'new-release'}
        selected = []
        def select(args, directory):
            selected.append(Path(args.previous_package))
            state = setup.read_json(directory / 'state.json')
            state.update(releaseHash='new-release', phase='upgrade_ready')
            setup.write_json(directory / 'state.json', state)
        with patch.object(setup, 'ROOT', new), patch.object(setup, 'digest', side_effect=lambda p: hashes.get(str(p), 'config-hash')), \
             patch.object(setup, 'check_release', return_value=RELEASE), \
             patch.object(setup, 'preview', return_value={'create': [], 'change': ['Container App ca: new software image'], 'unchanged': 9}), \
             patch.object(setup, 'select_upgrade', side_effect=select), \
             patch.object(setup, 'load', side_effect=lambda d: (self.config, setup.read_json(d / 'state.json'), RELEASE)), \
             patch.object(setup, 'admin_portal', return_value=[]) as portal, \
             patch.object(setup, 'install', return_value={'status': 'infrastructure_verified'}) as install:
            with self.assertRaisesRegex(setup.SetupError, 'after backing up'):
                setup.upgrade_command(self.args, self.directory, interactive=False)
            self.assertEqual(selected, [])
            self.args.backup_confirmed = True
            result = setup.upgrade_command(self.args, self.directory, interactive=False)
        self.assertEqual(selected, [old.resolve()])
        install.assert_called_once()
        portal.assert_called_once()
        self.assertEqual(result['status'], 'upgraded')
        self.assertEqual(setup.os.readlink(self.home / 'mentra-private-cloud'), 'packages/3.3.0-dev.2/mentra-private-cloud')

    def upgrade_with_admin_portal(self, consented, grant):
        self.write_state('infrastructure_verified', release_hash='same-release')
        state = setup.read_json(self.directory / 'state.json')
        state['handoffs'] = [{'step': 'Admin consent', 'action': 'from an earlier run'}, {'step': 'Employee access', 'action': 'kept'}]
        setup.write_json(self.directory / 'state.json', state)
        config = dict(self.config, adminPortalSignIn=True)
        with patch.object(setup, 'digest', return_value='same-release'), patch.object(setup, 'relink'), \
             patch.object(setup, 'load', side_effect=lambda d: (config, setup.read_json(d / 'state.json'), RELEASE)), \
             patch.object(setup, 'install', return_value={'status': 'infrastructure_verified'}), \
             patch.object(setup, 'admin_portal', return_value=[]), \
             patch.object(setup, 'mobile_access', return_value={'consent': consented}), \
             patch.object(setup, 'grant_admin_consent', side_effect=grant) as granted, contextlib.redirect_stdout(io.StringIO()):
            result = setup.upgrade_command(self.args, self.directory, interactive=False)
        self.assertEqual(result['status'], 'upgraded')
        return [h['step'] for h in setup.read_json(self.directory / 'state.json')['handoffs']], granted

    def test_an_upgrade_that_turns_on_admin_portal_sign_in_grants_admin_consent(self):
        steps, granted = self.upgrade_with_admin_portal(consented=False, grant=None)
        granted.assert_called_once()
        self.assertEqual(steps, ['Employee access'])

    def test_an_upgrade_that_cannot_grant_admin_consent_hands_it_off(self):
        steps, granted = self.upgrade_with_admin_portal(consented=False, grant=setup.SetupError('needs a Global Administrator'))
        granted.assert_called_once()
        self.assertEqual(steps, ['Employee access', 'Admin consent'])

    def test_an_upgrade_with_consent_already_granted_asks_nothing(self):
        steps, granted = self.upgrade_with_admin_portal(consented=True, grant=None)
        granted.assert_not_called()
        self.assertEqual(steps, ['Employee access'])

    def test_upgrade_refuses_an_unfinished_deployment(self):
        packages = self.home / 'packages'
        old = packages / '3.3.0-dev.1/mentra-private-cloud'
        new = packages / '3.3.0-dev.2/mentra-private-cloud'
        for package in (old, new):
            package.mkdir(parents=True)
            (package / 'release.json').write_text('{"releaseTag": "3.3.0-dev.1"}')
        self.write_state('deploying', release_hash='old-release')
        with patch.object(setup, 'ROOT', new), patch.object(setup, 'check_release', return_value=RELEASE), \
             patch.object(setup, 'digest', side_effect=lambda p: 'old-release' if Path(p) == old / 'release.json' else 'new'), \
             patch.object(setup, 'select_upgrade') as select:
            with self.assertRaisesRegex(setup.SetupError, 'not finished setup'):
                setup.upgrade_command(self.args, self.directory, interactive=False)
        select.assert_not_called()

    def test_teams_setup_creates_the_app_and_rolls_out(self):
        state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'})
        with patch.object(setup, 'create_meetings_app', return_value=(SUB, True, '2028-10-08T00:00:00Z')), \
             patch.object(setup, 'confirm', return_value=True), patch.object(setup, 'vault_set') as vault_set, \
             patch.object(setup, 'vault_get', return_value={'value': 'stored-by-create'}), \
             patch.object(setup, 'resolve_principal', return_value={'id': TENANT, 'collection': 'users'}), \
             patch.object(setup, 'update_configuration') as update, \
             patch.object(setup, 'install', side_effect=lambda *a: order.append('rollout') or {'status': 'infrastructure_verified'}) as install, \
             patch.object(setup, 'apply_teams_policy', side_effect=lambda *a: order.append('policy') or (True, '')) as apply:
            order = []
            self.args.teams_organizer = 'organizer@acme.example'
            result = setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
        # Setup applies the Teams policy itself, from the saved script, once the deployment uses
        # the new app: the script takes Teams access away from the app it replaces.
        self.assertEqual(apply.call_args.args[1], self.directory / 'teams-policy.ps1')
        self.assertEqual(order, ['rollout', 'policy'])
        self.assertTrue(result['teamsPolicyApplied'])
        self.assertEqual(setup.read_json(self.directory / 'state.json')['teamsPolicyApplied'], SUB)
        # create_meetings_app stored the certificate itself.
        vault_set.assert_not_called()
        self.assertEqual(update.call_args.kwargs, {'teamsGraphTenantId': TENANT, 'teamsGraphClientId': SUB,
                                                   'teamsGraphOrganizerId': TENANT})
        install.assert_called_once()
        policy = next(line for line in result['teamsPolicy'] if 'CsApplicationAccessPolicy -Identity MentraMeetings -AppIds' in line)
        # Works the first time and after switching apps, when the policy already exists.
        self.assertIn(f"Set-CsApplicationAccessPolicy -Identity MentraMeetings -AppIds @{{Add='{SUB}'}}", policy)
        self.assertIn(f'New-CsApplicationAccessPolicy -Identity MentraMeetings -AppIds {SUB}', policy)
        self.assertEqual(result['adminConsent'], 'granted')

    def test_a_failed_re_run_keeps_an_applied_teams_policy(self):
        self.args.teams_client_id = SUB
        not_admin = (False, 'your account is not a Teams administrator here (guest accounts are refused)')
        with patch.object(setup, 'vault_get', return_value={'value': 'saved'}), patch.object(setup, 'check_certificate'), \
             patch.object(setup, 'update_configuration'), patch.object(setup, 'meetings_consent', return_value=True), \
             patch.object(setup, 'install', return_value={'status': 'infrastructure_verified'}), \
             patch.object(setup, 'apply_teams_policy', return_value=not_admin):
            # Rerunning from an account that isn't a Teams administrator changes nothing in Teams.
            state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'},
                                     teamsPolicyApplied=SUB)
            result = setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
            self.assertTrue(result['teamsPolicyApplied'])
            self.assertEqual(setup.read_json(self.directory / 'state.json')['teamsPolicyApplied'], SUB)
            # A different app still needs its own policy.
            state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'},
                                     teamsPolicyApplied=TENANT)
            result = setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
            self.assertFalse(result['teamsPolicyApplied'])
            self.assertEqual(setup.read_json(self.directory / 'state.json')['teamsPolicyApplied'], '')

    def meetings_graph(self, existing_names=(), recorded_app=None, certificates=()):
        calls = []
        role = {'value': 'OnlineMeetings.ReadWrite.All', 'id': 'role-id'}
        store, keys = self.certificates('app-object', certificates)
        def graph(config, method, path, body=None, missing_ok=False):
            path = urllib_unquote(path)
            calls.append((method, path.split('?')[0]))
            handled = keys(method, path, body)
            if handled is not None:
                return handled
            if method == 'GET' and "appId eq '00000003" in path:
                return {'value': [{'id': 'graph-sp', 'appRoles': [role]}]}
            if method == 'GET' and path.startswith('applications?') and 'displayName' in path:
                return {'value': [{'id': 'someone-else'}] if existing_names else []}
            if method == 'GET' and path.startswith('applications?'):
                return {'value': [{'id': 'app-object', 'appId': recorded_app}] if recorded_app else []}
            if method == 'POST' and path == 'applications':
                return {'id': 'app-object', 'appId': SUB}
            if method == 'GET' and path.startswith('servicePrincipals?'):
                return {'value': [{'id': 'app-sp'}]}
            if method == 'POST' and path.endswith('Password'):
                self.fail('setup no longer makes client secrets')
            return {}
        graph.store = store
        return graph, calls

    def test_meetings_app_is_never_adopted_by_name(self):
        state = self.write_state('infrastructure_verified')
        graph, calls = self.meetings_graph(existing_names=True)
        with patch.object(setup, 'graph', side_effect=graph):
            with self.assertRaisesRegex(setup.SetupError, 'that setup did not create'):
                setup.create_meetings_app(self.directory, self.config, state)
        self.assertNotIn(('POST', 'applications'), calls)
        self.assertFalse(any(path.endswith('/appRoleAssignedTo') for method, path in calls if method == 'POST'))

    def test_new_meetings_app_is_recorded_granted_first_and_its_certificate_stored_at_once(self):
        state = self.write_state('infrastructure_verified')
        graph, calls = self.meetings_graph(certificates=[{'keyId': 'theirs', 'displayName': 'someone else', 'key': 'AAAA',
                                                          'type': 'AsymmetricX509Cert', 'usage': 'Verify'}])
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'vault_set') as vault_set:
            client_id, consent, expires = setup.create_meetings_app(self.directory, self.config, state)
        self.assertEqual((client_id, consent), (SUB, True))
        self.assertRegex(expires, r'^\d{4}-\d\d-\d\dT')
        self.assertEqual(json.loads((self.directory / 'state.json').read_text())['meetingsAppId'], SUB)
        posts = [path for method, path in calls if method in ('POST', 'PATCH')]
        self.assertLess(posts.index('servicePrincipals/graph-sp/appRoleAssignedTo'), posts.index('applications/app-object'))
        # Entra gets the certificate (never the key); Key Vault gets the key and certificate together.
        uploaded = graph.store['credentials']
        self.assertEqual([c['keyId'] for c in uploaded][0], 'theirs')
        mine = uploaded[1]
        self.assertTrue(mine['displayName'].startswith('Mentra Private Cloud (acme-mentra) '))
        self.assertEqual((mine['type'], mine['usage']), ('AsymmetricX509Cert', 'Verify'))
        name, bundle = vault_set.call_args.args[1:]
        self.assertEqual(name, 'teams-graph-certificate-' + SUB)
        self.assertIn('-----BEGIN PRIVATE KEY-----', bundle)
        self.assertIn('-----BEGIN CERTIFICATE-----', bundle)
        self.assertNotIn('PRIVATE KEY', json.dumps(graph.store['patches']))
        self.assertEqual(''.join(bundle.split('-----BEGIN CERTIFICATE-----')[1].split('-----END')[0].split()), mine['key'])

    def test_a_certificate_that_cannot_be_stored_is_removed(self):
        state = self.write_state('infrastructure_verified')
        graph, calls = self.meetings_graph(certificates=[{'keyId': 'theirs', 'displayName': 'someone else', 'key': 'AAAA'}])
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'vault_set', side_effect=setup.SetupError('Key Vault refused')):
            with self.assertRaisesRegex(setup.SetupError, 'Key Vault refused'):
                setup.create_meetings_app(self.directory, self.config, state)
        # Nobody holds its key, so the certificate is taken off the app again; the app's other ones stay.
        self.assertEqual(len(graph.store['patches']), 2)
        self.assertEqual([c['keyId'] for c in graph.store['credentials']], ['theirs'])

    def test_new_certificates_retire_only_replaced_ones_of_this_deployment(self):
        label = 'Mentra Private Cloud (acme-mentra) '
        existing = [{'keyId': 'oldest', 'displayName': label + 'AAAAAAAA', 'startDateTime': '2023-01-01T00:00:00Z', 'key': 'A'},
                    {'keyId': 'in-use', 'displayName': label + 'BBBBBBBB', 'startDateTime': '2025-01-01T00:00:00Z', 'key': 'B'},
                    {'keyId': 'other-stack', 'displayName': 'Mentra Private Cloud (acme-demo) CCCCCCCC',
                     'startDateTime': '2022-01-01T00:00:00Z', 'key': 'C'},
                    {'keyId': 'theirs', 'displayName': 'someone else', 'startDateTime': '2021-01-01T00:00:00Z', 'key': 'D'}]
        graph, calls = self.meetings_graph(certificates=existing)
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_set'), \
             patch.object(setup, 'vault_get', return_value=None):
            setup.add_client_certificate(self.config, 'app-object', 'teams-graph-certificate-' + SUB, setup.MEETINGS_CERTIFICATE_LABEL)
        # The certificate the running app holds (the newest) stays valid until it reads the new one.
        self.assertEqual([c['keyId'] for c in graph.store['credentials']][:3], ['in-use', 'other-stack', 'theirs'])
        self.assertEqual(len(graph.store['credentials']), 4)

    def test_a_certificate_lost_to_another_deployment_sharing_the_app_fails_loudly(self):
        theirs = {'keyId': 'theirs', 'displayName': 'Mentra admin portal (acme-test) CCCCCCCC', 'startDateTime': '2026-01-01T00:00:00Z'}
        store, keys = self.certificates('app-object')
        def graph(config, method, path, body=None, **kwargs):
            answer = keys(method, path, body)
            if method == 'PATCH':
                # The other deployment read the list before this write, so its own write drops this certificate.
                store['credentials'] = [dict(theirs)]
            return answer
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'vault_set') as vault_set:
            with self.assertRaisesRegex(setup.SetupError, r"not settled .* doesn't show Mentra admin portal \(acme-mentra\) [0-9A-F]{8}\. .*renew-certificates.*take turns"):
                setup.add_client_certificate(self.config, 'app-object', 'entra-core-certificate', 'Mentra admin portal')
        # Key Vault never gets a key whose certificate the app doesn't hold, and the other deployment's stays.
        vault_set.assert_not_called()
        self.assertEqual(store['credentials'], [theirs])

    def test_the_certificate_dates_are_sent_and_the_expiry_is_the_one_entra_shows(self):
        for shown in (None, '2027-12-22T00:00:00Z'):
            store, keys = self.certificates('app-object')
            def graph(config, method, path, body=None, **kwargs):
                answer = keys(method, path, body)
                if shown and method == 'PATCH':
                    store['credentials'][0]['endDateTime'] = shown
                return answer
            with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
                 patch.object(setup, 'vault_set') as vault_set:
                expires = setup.add_client_certificate(self.config, 'app-object', 'entra-core-certificate', 'Mentra admin portal')
            sent = store['patches'][0][0]
            dates = setup.subprocess.run(['openssl', 'x509', '-noout', '-startdate', '-enddate', '-dateopt', 'iso_8601'], text=True,
                                         input=vault_set.call_args.args[2], capture_output=True, check=True).stdout.splitlines()
            self.assertEqual([sent['startDateTime'], sent['endDateTime']], [d.split('=')[1].replace(' ', 'T', 1) for d in dates])
            self.assertEqual(expires, shown or sent['endDateTime'])

    def test_a_renewal_run_again_keeps_the_certificate_in_use(self):
        # The Core app's renewal succeeds and the meetings app's fails, twice; the running Core still holds its first one.
        self.config.update(adminPortalSignIn=True, teamsGraphClientId=TENANT)
        state = self.write_state('infrastructure_verified')
        with contextlib.redirect_stdout(io.StringIO()):
            made = setup.make_certificate('Mentra admin portal (acme-mentra)')
        store, keys = self.certificates('core-object', [
            {'keyId': 'older', 'displayName': 'Mentra admin portal (acme-mentra) AAAAAAAA', 'startDateTime': '2023-01-01T00:00:00Z'},
            {'keyId': 'in-use', 'displayName': 'Mentra admin portal (acme-mentra) ' + made['thumbprint'][:8], 'startDateTime': '2025-01-01T00:00:00Z'},
            # Uploaded by a run that ended before it could store the key: nobody holds it.
            {'keyId': 'lost', 'displayName': 'Mentra admin portal (acme-mentra) BBBBBBBB', 'startDateTime': '2025-06-01T00:00:00Z'}])
        vault = {setup.PORTAL_CERTIFICATE: made['bundle']}
        with patch.object(setup, 'graph', side_effect=lambda c, method, path, body=None, **k: keys(method, path, body)), \
             patch.object(setup, 'core_app', return_value={'id': 'core-object'}), \
             patch.object(setup, 'vault_get', side_effect=lambda c, n: {'value': vault[n]} if n in vault else None), \
             patch.object(setup, 'vault_set', side_effect=lambda c, n, v: vault.__setitem__(n, v)), \
             patch.object(setup, 'check_certificate'), \
             patch.object(setup, 'ensure_teams_certificate', side_effect=setup.SetupError('Graph failed')), \
             contextlib.redirect_stdout(io.StringIO()):
            for added in (1, 2, 3):
                with self.assertRaisesRegex(setup.SetupError, 'Graph failed'):
                    setup.renew_certificates(self.args, self.directory, self.config, state)
                self.assertEqual([c['keyId'] for c in store['credentials']][:2], ['in-use', 'lost'])
                self.assertEqual(len(store['credentials']), 2 + added)
            # A day later the replaced ones go; the newest, which the running Core holds by now, stays.
            for certificate in store['credentials']:
                certificate['startDateTime'] = certificate['startDateTime'].replace(certificate['startDateTime'][:4], '2025')
            store['credentials'][-1].update(keyId='newest', startDateTime='2025-12-31T00:00:00Z')
            with self.assertRaisesRegex(setup.SetupError, 'Graph failed'):
                setup.renew_certificates(self.args, self.directory, self.config, state)
        self.assertEqual([c['keyId'] for c in store['credentials']][0], 'newest')
        self.assertEqual(len(store['credentials']), 2)

    def test_certificates_are_read_until_graph_settles(self):
        reads = iter([[{'displayName': 'a'}], [{'displayName': 'a'}, {'displayName': 'b'}], [{'displayName': 'a'}],
                      [{'displayName': 'a'}, {'displayName': 'b'}], [{'displayName': 'a'}, {'displayName': 'b'}],
                      [{'displayName': 'a'}, {'displayName': 'b'}]])
        with patch.object(setup, 'app_certificates', side_effect=lambda c, o: next(reads)):
            self.assertEqual(len(setup.settled_certificates(self.config, 'app-object')), 2)
        with patch.object(setup, 'app_certificates', return_value=[{'displayName': 'a'}]):
            with self.assertRaisesRegex(setup.SetupError, 'not settled'):
                setup.settled_certificates(self.config, 'app-object', expected=['a', 'b'])

    def test_rerun_reuses_the_recorded_app_and_its_saved_certificate(self):
        state = self.write_state('infrastructure_verified', meetingsAppId=SUB)
        graph, calls = self.meetings_graph(recorded_app=SUB)
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value={'value': 'saved'}), \
             patch.object(setup, 'vault_set') as vault_set:
            self.assertEqual(setup.create_meetings_app(self.directory, self.config, state)[0], SUB)
        self.assertNotIn(('POST', 'applications'), calls)
        self.assertEqual(graph.store['patches'], [])
        vault_set.assert_not_called()

    def test_a_saved_certificate_that_no_longer_signs_in_is_not_reactivated(self):
        state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'})
        self.args.teams_client_id = SUB
        with patch.object(setup, 'vault_get', return_value={'value': 'expired'}), \
             patch.object(setup, 'check_certificate', side_effect=setup.SetupError('rejected')), \
             patch.object(setup, 'update_configuration') as update, patch.object(setup, 'install') as install:
            with self.assertRaisesRegex(setup.SetupError, 'no longer signs in.*renew-certificates'):
                setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
        update.assert_not_called()
        install.assert_not_called()

    def test_meeting_settings_wait_for_configure_teams(self):
        with self.assertRaisesRegex(setup.SetupError, 'configure-teams'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                teamsGraphClientId=SUB))

    def test_an_existing_app_gets_a_certificate_checked_with_microsoft(self):
        state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'})
        self.args.teams_client_id = SUB
        graph, calls = self.meetings_graph(recorded_app=SUB)
        stored = {}
        error = setup.urllib.error.HTTPError('url', 401, 'Unauthorized', {}, None)
        error.read = lambda: json.dumps({'error': 'invalid_client', 'error_codes': [700027]}).encode()
        with patch.object(setup, 'graph', side_effect=graph), \
             patch.object(setup, 'vault_get', side_effect=lambda c, n: {'value': stored[n]} if n in stored else None), \
             patch.object(setup, 'vault_set', side_effect=lambda c, n, v: stored.__setitem__(n, v)), \
             patch.object(setup.urllib.request, 'urlopen', side_effect=error) as urlopen, \
             patch.object(setup, 'update_configuration') as update, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(setup.SetupError, f'rejected the certificate for app {SUB}'):
                setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
        # Microsoft is asked with a private_key_jwt assertion, never a client secret, while the certificate propagates.
        self.assertEqual(urlopen.call_count, 6)
        form = setup.urllib.parse.parse_qs(urlopen.call_args.args[0].data.decode())
        self.assertNotIn('client_secret', form)
        self.assertEqual(form['client_assertion_type'], ['urn:ietf:params:oauth:client-assertion-type:jwt-bearer'])
        header = json.loads(base64.urlsafe_b64decode(form['client_assertion'][0].split('.')[0] + '=='))
        self.assertEqual(header['alg'], 'RS256')
        self.assertIn('x5t', header)
        update.assert_not_called()

    def test_existing_meetings_app_consent_is_checked_not_assumed(self):
        role = 'b8bb2037-6e08-44ac-a4ea-4674e010e2a4'
        def graph(config, method, path, body=None, missing_ok=False):
            if "appId eq '00000003" in urllib_unquote(path):
                return {'value': [{'id': 'graph-sp', 'appRoles': [{'value': 'OnlineMeetings.ReadWrite.All', 'id': role}]}]}
            if 'servicePrincipals?' in path:
                return {'value': [{'id': 'app-sp'}]}
            return {'value': [{'appRoleId': role, 'resourceId': 'graph-sp'}] if self.granted else []}
        for self.granted in (True, False):
            with patch.object(setup, 'graph', side_effect=graph):
                self.assertIs(setup.meetings_consent(self.config, SUB), self.granted)
        with patch.object(setup, 'graph', side_effect=setup.GraphError(403)):
            self.assertIsNone(setup.meetings_consent(self.config, SUB))

    def test_switching_graph_apps_gives_that_app_its_own_certificate(self):
        state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'})
        self.config['teamsGraphClientId'] = SUB
        self.args.teams_client_id = TENANT
        saved = lambda config, name: {'value': 'old-certificate'} if name == 'teams-graph-certificate-' + SUB else None
        # Without rights on the new app, setup says who can add its certificate and changes nothing.
        with patch.object(setup, 'vault_get', side_effect=saved), patch.object(setup, 'install') as install, \
             patch.object(setup, 'meetings_app', return_value={'id': 'new-object'}), \
             patch.object(setup, 'graph', side_effect=setup.GraphError(403)), \
             patch.object(setup, 'operator_object_id', return_value=SUB), \
             patch.object(setup, 'update_configuration') as update, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(setup.SetupError, f'az ad app owner add --id {TENANT}'):
                setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
        install.assert_not_called()
        update.assert_not_called()
        # The same app keeps its saved certificate.
        self.args.teams_client_id = SUB
        with patch.object(setup, 'vault_get', side_effect=saved), patch.object(setup, 'meetings_consent', return_value=True), \
             patch.object(setup, 'check_certificate'), \
             patch.object(setup, 'install', return_value={'status': 'infrastructure_verified'}), patch.object(setup, 'update_configuration'), \
             patch.object(setup, 'apply_teams_policy', return_value=(True, '')):
            self.assertEqual(setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)['adminConsent'], 'granted')

    def test_a_failed_teams_rollout_stays_pending_for_the_next_run(self):
        state = self.write_state('infrastructure_verified', outputs={'keyVaultName': 'kvacmementra12345678'})
        self.args.teams_client_id = SUB
        with patch.object(setup, 'vault_get', return_value={'value': 'saved'}), patch.object(setup, 'check_certificate'), \
             patch.object(setup, 'update_configuration'), \
             patch.object(setup, 'meetings_consent', return_value=True), \
             patch.object(setup, 'apply_teams_policy', return_value=(True, '')) as apply, \
             patch.object(setup, 'install', side_effect=setup.SetupError('preflight failed')):
            with self.assertRaises(setup.SetupError):
                setup.configure_teams(self.args, self.directory, self.config, state, interactive=False)
        # The running deployment still uses the old app, so it keeps its Teams access.
        apply.assert_not_called()
        # Guided setup reruns install() for any phase but infrastructure_verified.
        self.assertEqual(json.loads((self.directory / 'state.json').read_text())['phase'], 'deploying')

    def test_teams_settings_email_domains_and_portal_sign_in_are_the_only_post_install_changes(self):
        self.assertEqual(setup.UPDATABLE_KEYS, {'sourceRegistryMirror', 'coreAdminEmails', 'teamsGraphTenantId',
                                                'teamsGraphClientId', 'teamsGraphOrganizerId', 'verifiedEmailDomains',
                                                'adminPortalSignIn', 'fleet', 'fleetArchive', 'coreAdminEmailDomains'})
        self.assertTrue(setup.UPDATABLE_KEYS.isdisjoint(setup.BINDING_KEYS))

    def test_entra_handoffs_link_consent_and_assignment_when_not_admin(self):
        with patch.object(setup, 'mobile_access', return_value={'servicePrincipalId': 'sp-id', 'consent': False, 'assigned': False}), \
             patch.object(setup, 'grant_admin_consent', side_effect=setup.SetupError('not an admin')):
            handoffs = setup.entra_handoffs(self.args, self.config, interactive=False)
        self.assertEqual([h['step'] for h in handoffs], ['Admin consent', 'Employee access'])
        self.assertIn(setup.permissions_page(TENANT), handoffs[0]['action'])
        self.assertIn('ManagedAppMenuBlade/~/Users/objectId/sp-id', handoffs[1]['action'])

    def test_granted_consent_is_trusted_before_graph_lists_it(self):
        with patch.object(setup, 'mobile_access', return_value={'servicePrincipalId': 'sp-id', 'consent': False, 'assigned': True}), \
             patch.object(setup, 'grant_admin_consent') as grant:
            self.assertEqual(setup.entra_handoffs(self.args, self.config, interactive=False), [])
        grant.assert_called_once()

    def test_approving_roles_are_read_from_the_operators_directory_roles(self):
        cloud_app_admin, user_admin = '158c047a-c907-4556-b7ef-446551a6b5f7', 'fe930be7-5e62-47db-91af-98c3a49a38b1'
        for roles, expected in (([{'roleTemplateId': user_admin}, {'roleTemplateId': cloud_app_admin}], True),
                                ([{'roleTemplateId': user_admin}], False), ([], False)):
            with patch.object(setup, 'graph', return_value={'value': roles}):
                self.assertIs(setup.can_approve_sign_in(self.config), expected)
        # A service principal has no "me"; setup then simply tries.
        with patch.object(setup, 'graph', side_effect=setup.GraphError(400)):
            self.assertIsNone(setup.can_approve_sign_in(self.config))

    def test_the_role_query_is_sent_as_an_advanced_query(self):
        reply = unittest.mock.MagicMock()
        reply.__enter__.return_value.read.return_value = b'{"value": []}'
        with patch.object(setup, 'graph_token', return_value='t'), \
             patch.object(setup.urllib.request, 'urlopen', return_value=reply) as urlopen:
            self.assertIs(setup.can_approve_sign_in(self.config), False)
        request = urlopen.call_args.args[0]
        # Graph documents $count and ConsistencyLevel as required for an OData cast.
        self.assertIn('/me/transitiveMemberOf/microsoft.graph.directoryRole?$count=true', request.full_url)
        self.assertEqual(request.get_header('Consistencylevel'), 'eventual')
        self.assertEqual(request.get_header('Authorization'), 'Bearer t')

    def test_an_operator_without_a_built_in_role_is_still_tried(self):
        # A custom role can grant consent too; only Entra's answer decides.
        with patch.object(setup, 'mobile_access', return_value={'servicePrincipalId': 'sp-id', 'consent': False, 'assigned': True}), \
             patch.object(setup, 'can_approve_sign_in', return_value=False), \
             patch.object(setup, 'grant_admin_consent') as grant, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(setup.entra_handoffs(self.args, self.config, interactive=False), [])
        grant.assert_called_once()
        self.assertNotIn('Still to do', out.getvalue())

    def test_a_refused_grant_is_reported_with_the_message_to_send(self):
        with patch.object(setup, 'mobile_access', return_value={'servicePrincipalId': 'sp-id', 'consent': False, 'assigned': True}), \
             patch.object(setup, 'grant_admin_consent', side_effect=setup.SetupError('Authorization_RequestDenied')), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            handoffs = setup.entra_handoffs(self.args, self.config, interactive=False)
        self.assertEqual(handoffs, [setup.consent_handoff(self.config)])
        self.assertIn('Your account could not approve them.\n  Still to do - Admin consent', out.getvalue())
        printed = out.getvalue()
        self.assertIn('Still to do - Admin consent: employees cannot sign in until', printed)
        self.assertIn('Application Administrator', printed)
        for app_id in (TENANT, SUB):
            self.assertIn(setup.permissions_page(app_id), printed)

    def test_the_preview_warns_an_operator_who_cannot_approve_sign_in(self):
        self.config.update(coreApiClientId='', mobileClientId='')
        self.write_state('initialized')
        with self.steps(), patch.object(setup, 'can_approve_sign_in', return_value=False), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            setup.guided(self.args, self.directory)
        self.assertIn('your account is none of these. If approval fails', out.getvalue())

    def test_an_approval_during_the_install_clears_the_step_before_the_summary(self):
        self.write_state('identity_configured')
        with self.steps(), patch.object(setup, 'entra_handoffs', return_value=[setup.consent_handoff(self.config)]), \
             patch.object(setup, 'mobile_access', return_value={'consent': True}), \
             patch.object(setup, 'wait_for_consent') as wait, contextlib.redirect_stdout(io.StringIO()) as out:
            setup.guided(self.args, self.directory)
        wait.assert_not_called()
        self.assertNotIn('Still to do - Admin consent', out.getvalue())
        self.assertIn('Employees: install the Mentra App', out.getvalue())

    def test_an_interactive_run_waits_for_a_pending_approval_after_the_summary(self):
        self.config['verifiedEmailDomains'] = ['acme.example']
        self.write_state('infrastructure_verified', teamsOffered=True, outputs={'workspaceOrigin': 'https://acme.example'})
        self.args.yes = False
        order = []
        with self.steps(), patch.object(setup, 'entra_handoffs', return_value=[setup.consent_handoff(self.config)]), \
             patch.object(setup, 'mobile_access', return_value={'consent': False}), \
             patch.object(setup.sys, 'stdin', unittest.mock.Mock(isatty=lambda: True)), \
             patch.object(setup, 'finish', side_effect=lambda d, r: order.append('summary') or dict(r, phase='infrastructure_verified')), \
             patch.object(setup, 'wait_for_consent', side_effect=lambda d, c: order.append('wait')):
            setup.guided(self.args, self.directory)
        # The summary, with the web address and the message to send, comes first.
        self.assertEqual(order, ['summary', 'wait'])

    def test_the_summary_holds_employees_back_until_approval(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'},
                         handoffs=[setup.consent_handoff(self.config)])
        with contextlib.redirect_stdout(io.StringIO()) as out, patch.object(setup, 'meetings_consent', return_value=True):
            setup.finish(self.directory, {})
        self.assertIn('Employees cannot sign in yet', out.getvalue())
        self.assertNotIn('Employees: install', out.getvalue())
        self.assertIn('Still to do - Admin consent', out.getvalue())

    def test_waiting_ends_when_the_approval_appears_and_clears_the_step(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'},
                         handoffs=[setup.consent_handoff(self.config), {'step': 'Employee access', 'action': 'kept'}])
        with patch.object(setup, 'mobile_access', side_effect=[{'consent': False}, {'consent': True}]), \
             patch('time.sleep') as sleep, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertTrue(setup.wait_for_consent(self.directory, self.config))
        sleep.assert_called_once_with(setup.CONSENT_POLL_SECONDS)
        self.assertEqual([h['step'] for h in setup.read_json(self.directory / 'state.json')['handoffs']], ['Employee access'])
        self.assertIn('Approved. Employees can sign in now.', out.getvalue())

    def test_ctrl_c_stops_waiting_and_keeps_the_step(self):
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example'},
                         handoffs=[setup.consent_handoff(self.config)])
        with patch.object(setup, 'mobile_access', side_effect=KeyboardInterrupt), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(setup.wait_for_consent(self.directory, self.config))
        self.assertIn('Stopped waiting', out.getvalue())
        self.assertEqual([h['step'] for h in setup.read_json(self.directory / 'state.json')['handoffs']], ['Admin consent'])

    def test_employees_are_assigned_once_and_problems_reported_per_entry(self):
        posted = []
        def graph(config, method, path, body=None, missing_ok=False):
            if method == 'POST':
                posted.append(body['principalId'])
                if body['principalId'] in ('existing', 'mail-only'):
                    # Graph answers 400 for a duplicate and for an unassignable group alike.
                    raise setup.GraphError(400)
                if body['principalId'] == 'flaky':
                    raise setup.GraphError(503)
                return {}
            if '/members/microsoft.graph.group' in path:
                return {'value': [{'id': 'child'}] if path.startswith('groups/existing/') else []}
            if '/appRoleAssignments' in path:
                return {'value': [{'id': 'assignment'}] if path.startswith('groups/existing/') else []}
            if path.startswith('users/alice'):
                return {'id': 'alice-id', 'displayName': 'Alice'}
            if path.startswith('users/'):
                return None
            if 'mail eq' in urllib_unquote(path) and 'shared' in path:
                return {'value': [{'id': 'one'}, {'id': 'two'}]}
            if 'groups' in path and 'Field' in path:
                return {'value': [{'id': 'existing', 'displayName': 'Field Techs'}]}
            if 'groups' in path and 'Newsletter' in path:
                return {'value': [{'id': 'mail-only', 'displayName': 'Newsletter'}]}
            if 'groups' in path and 'Night' in path:
                return {'value': [{'id': 'flaky', 'displayName': 'Night Shift'}]}
            return {'value': []}
        with patch.object(setup, 'graph', side_effect=graph):
            assigned, problems = setup.assign_employees(
                self.config, 'sp', ['alice@acme.example', 'Field Techs', 'ghost@acme.example', 'Newsletter',
                                    'shared@acme.example', 'Night Shift'])
        self.assertEqual(assigned, ['Alice', 'Field Techs'])
        reasons = dict(problems)
        self.assertIn('not found', reasons['ghost@acme.example'])
        self.assertIn('Entra ID P1', reasons['Newsletter'])
        self.assertIn('more than one', reasons['shared@acme.example'])
        self.assertIn('groups inside it', reasons['Field Techs'])
        # One failing entry doesn't stop the others.
        self.assertIn('HTTP 503', reasons['Night Shift'])
        self.assertEqual(posted, ['alice-id', 'existing', 'mail-only', 'flaky'])

    def portal_graph(self, refuse=None):
        calls = []
        store, keys = self.certificates('core-object')
        def graph(config, method, path, body=None, missing_ok=False):
            path = urllib_unquote(path)
            calls.append((method, path.split('?')[0]))
            if refuse and method == refuse:
                raise setup.GraphError(403)
            handled = keys(method, path, body)
            if handled is not None:
                return handled
            if method == 'GET' and path.startswith('applications?') and f"appId eq '{SUB}'" in path:
                return {'value': [{'id': 'core-object'}]}
            if method == 'POST' and path.endswith('Password'):
                self.fail('setup no longer makes client secrets')
            return {'value': []}
        graph.store = store
        return graph, calls

    def test_the_admin_portal_certificate_goes_to_key_vault_before_core_is_deployed(self):
        state = self.write_state('identity_configured')
        graph, calls = self.portal_graph()
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        real_update = setup.update_configuration
        def update(directory, config, state, **changes):
            with patch.object(setup, 'run'):
                return real_update(directory, config, state, **changes)
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'ensure_vault') as vault, patch.object(setup, 'update_configuration', wraps=update), \
             patch.object(setup, 'vault_set') as vault_set, contextlib.redirect_stdout(io.StringIO()) as out:
            setup.ensure_portal_certificate(self.directory, self.config, state)
        vault.assert_called_once_with(self.config)
        # The Core API app (client ID SUB here) gets the certificate; Key Vault gets its private key at once.
        self.assertIn(('PATCH', 'applications/core-object'), calls)
        self.assertTrue(graph.store['credentials'][0]['displayName'].startswith('Mentra admin portal (acme-mentra) '))
        name, bundle = vault_set.call_args.args[1:]
        self.assertEqual(name, 'entra-core-certificate')
        self.assertIn('-----BEGIN PRIVATE KEY-----', bundle)
        saved = (self.directory / 'state.json').read_text()
        self.assertNotIn('PRIVATE KEY', saved + out.getvalue())
        self.assertRegex(json.loads(saved)['adminPortal']['certificateExpires'], r'^\d{4}-\d\d-\d\dT')
        # With its certificate stored, Core is deployed with admin portal sign-in on.
        self.assertIs(setup.read_json(self.directory / 'deployment.config.json')['adminPortalSignIn'], True)
        self.assertIs(self.config['adminPortalSignIn'], True)

    def test_a_stored_admin_portal_certificate_is_kept(self):
        state = self.write_state('infrastructure_verified')
        graph, calls = self.portal_graph()
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value={'value': 'stored'}), \
             patch.object(setup.subprocess, 'run', return_value=found), patch.object(setup, 'vault_set') as vault_set:
            setup.ensure_portal_certificate(self.directory, self.config, state)
        self.assertEqual(calls, [])
        vault_set.assert_not_called()
        # A certificate stored earlier also turns sign-in on, once.
        self.assertIs(setup.read_json(self.directory / 'deployment.config.json')['adminPortalSignIn'], True)
        with patch.object(setup.subprocess, 'run', return_value=found), patch.object(setup, 'vault_get', return_value={'value': 'stored'}), \
             patch.object(setup, 'update_configuration') as update:
            setup.ensure_portal_certificate(self.directory, self.config, state)
        update.assert_not_called()

    def test_a_first_install_creates_the_key_vault_before_the_portal_certificate(self):
        state = self.write_state('identity_configured')
        order = []
        missing = setup.subprocess.CompletedProcess([], 3, '', '')
        with patch.object(setup.subprocess, 'run', return_value=missing) as run, \
             patch.object(setup, 'grant_vault_access', side_effect=lambda c: order.append('vault')), \
             patch.object(setup, 'vault_get', side_effect=lambda c, n: order.append(n) or {'value': 'stored'}):
            setup.ensure_portal_certificate(self.directory, self.config, state)
        self.assertEqual(order, ['vault', 'entra-core-certificate'])
        self.assertEqual(run.call_args.args[0][:3], ['az', 'keyvault', 'show'])

    def test_an_operator_who_cannot_add_the_portal_certificate_is_told_who_can(self):
        state = self.write_state('identity_configured')
        graph, calls = self.portal_graph(refuse='PATCH')
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'ensure_vault'), patch.object(setup, 'vault_set') as vault_set, \
             patch.object(setup, 'operator_object_id', return_value=TENANT), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(setup.SetupError, f'az ad app owner add --id {SUB} --owner-object-id {TENANT}'):
                setup.ensure_portal_certificate(self.directory, self.config, state)
        vault_set.assert_not_called()
        self.assertNotIn('adminPortal', setup.read_json(self.directory / 'state.json'))
        self.assertNotIn('adminPortalSignIn', setup.read_json(self.directory / 'deployment.config.json'))

    def test_a_portal_certificate_that_cannot_be_stored_is_removed(self):
        state = self.write_state('identity_configured')
        graph, calls = self.portal_graph()
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_get', return_value=None), \
             patch.object(setup, 'ensure_vault'), contextlib.redirect_stdout(io.StringIO()), \
             patch.object(setup, 'vault_set', side_effect=setup.SetupError('Key Vault refused')):
            with self.assertRaisesRegex(setup.SetupError, 'Key Vault refused'):
                setup.ensure_portal_certificate(self.directory, self.config, state)
        self.assertEqual(len(graph.store['patches']), 2)
        self.assertEqual(graph.store['credentials'], [])

    def test_renewal_gives_each_app_a_new_checked_certificate(self):
        self.config.update(adminPortalSignIn=True, teamsGraphClientId=TENANT)
        state = self.write_state('infrastructure_verified')
        made, checked = [], []
        def add(config, object_id, name, label):
            made.append((object_id, name, label))
            return '2028-12-21T00:00:00Z'
        with patch.object(setup, 'core_app', return_value={'id': 'core-object'}), \
             patch.object(setup, 'meetings_app', return_value={'id': 'graph-object'}), \
             patch.object(setup, 'add_client_certificate', side_effect=add), \
             patch.object(setup, 'vault_get', side_effect=lambda c, n: {'value': 'bundle-' + n}), \
             patch.object(setup, 'check_certificate', side_effect=lambda c, client, bundle: checked.append((client, bundle))), \
             contextlib.redirect_stdout(io.StringIO()):
            result = setup.renew_certificates(self.args, self.directory, self.config, state)
        self.assertEqual(result['status'], 'certificates_renewed')
        self.assertEqual(made, [('core-object', 'entra-core-certificate', 'Mentra admin portal'),
                                ('graph-object', 'teams-graph-certificate-' + TENANT, 'Mentra Private Cloud')])
        self.assertEqual(checked, [(SUB, 'bundle-entra-core-certificate'), (TENANT, 'bundle-teams-graph-certificate-' + TENANT)])
        self.assertEqual(setup.read_json(self.directory / 'state.json')['adminPortal']['certificateExpires'], '2028-12-21T00:00:00Z')

    def test_old_client_secrets_are_retired_once_certificates_are_in_use(self):
        self.config.update(adminPortalSignIn=True, teamsGraphClientId=TENANT)
        removed, deleted, failing = [], [], set()
        portal, meetings = 'entra-browser-client-secret', 'teams-graph-client-secret-' + TENANT
        def secret(key, name, hint):
            return {'keyId': key, 'displayName': name, 'hint': hint}
        apps = {SUB: {'id': 'core-object', 'passwordCredentials': [
                    secret('portal-old', 'Mentra admin portal 1a2b3c4d', 'Por'),
                    # Another deployment, not upgraded yet, shares the app; setup gave its secret the same kind of name.
                    secret('other-deployment', 'Mentra admin portal 9f8e7d6c', 'Oth'),
                    secret('theirs', 'someone else', 'Por')]},
                TENANT: {'id': 'graph-object', 'passwordCredentials': [
                    secret('graph-old', 'Mentra Private Cloud 5e6f7a8b', 'Mee'),
                    # Mentra's demo stacks share this app, and this very secret, with Mentra Call's own backend.
                    secret('call', 'Mentra Call', 'Mee'),
                    secret('unnamed', None, 'Mee'),
                    secret('by-hand', 'Mentra Private Cloud', 'Mee'),
                    secret('other-use', 'Mentra Private Cloud reporting 5e6f7a8b', 'Mee'),
                    secret('no-hint', 'Mentra Private Cloud 5e6f7a8c', None)]}}
        def graph(config, method, path, body=None, missing_ok=False):
            path = urllib_unquote(path)
            if failing:
                raise setup.GraphError(403)
            if method == 'GET' and path.startswith('applications?'):
                return {'value': [next(app for client, app in apps.items() if client in path)]}
            if method == 'POST' and path.endswith('/removePassword'):
                removed.append(body['keyId'])
                return {}
            self.fail(f'Unexpected Graph request {method} {path}')
        vault = {'entra-core-certificate': 'x', 'teams-graph-certificate-' + TENANT: 'x', portal: 'Portal~secret', meetings: 'Meetings~secret'}
        def vault_az(config, *args, **kwargs):
            deleted.append(args[args.index('--name') + 1])
            del vault[deleted[-1]]
        def retire():
            with patch.object(setup, 'graph', side_effect=graph), patch.object(setup, 'vault_az', side_effect=vault_az), \
                 patch.object(setup, 'vault_get', side_effect=lambda c, n: {'value': vault[n]} if n in vault else None), \
                 contextlib.redirect_stdout(io.StringIO()):
                return setup.retire_client_secrets(self.config)
        # Without rights on the apps, setup says what is left and keeps the Key Vault entries that identify the secrets.
        failing.add('graph')
        left = retire()
        self.assertEqual(len(left), 2)
        self.assertIn(f'app {TENANT}', left[1])
        self.assertEqual((removed, deleted), ([], []))
        failing.clear()
        # Only this deployment's own secrets go; every other one on the apps stays, then and on later runs.
        for _ in range(2):
            self.assertEqual(retire(), [])
            self.assertEqual(removed, ['portal-old', 'graph-old'])
            self.assertEqual(deleted, [portal, meetings])
        # Without its certificate, an app keeps its secret.
        vault.update({portal: 'Portal~secret'})
        del vault['entra-core-certificate']
        self.assertEqual(retire(), [])
        self.assertEqual(removed, ['portal-old', 'graph-old'])
        # A Key Vault secret that is Mentra Call's removes nothing in Entra.
        vault.update({meetings: 'Meetings~secret'})
        apps[TENANT]['passwordCredentials'].pop(0)
        self.assertEqual(retire(), [])
        self.assertEqual(removed, ['portal-old', 'graph-old'])

    def ensure_database(self, saved, given=None, tty=True, **flags):
        args = argparse.Namespace(**flags)
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        with patch.object(setup.subprocess, 'run', return_value=found), \
             patch.object(setup, 'vault_get', return_value={'value': saved} if saved else None), \
             patch.object(setup.sys.stdin, 'isatty', return_value=tty), patch.object(setup, 'vault_set') as vault_set, \
             patch.object(setup.getpass, 'getpass', return_value=given or '') as prompt, \
             contextlib.redirect_stdout(io.StringIO()) as out:
            setup.ensure_database(args, self.config)
        return vault_set, prompt, out.getvalue()

    def test_the_database_connection_string_goes_to_key_vault_and_nowhere_else(self):
        url = 'mongodb+srv://mentra:s3cret@cluster0.abcde.mongodb.net/mentra-private?retryWrites=true&w=majority'
        vault_set, prompt, out = self.ensure_database(None, url)
        prompt.assert_called_once()
        vault_set.assert_called_once_with(self.config, 'mongo-url', url)
        self.assertNotIn('s3cret', out)
        # A saved one is kept, without asking.
        vault_set, prompt, _ = self.ensure_database('mongodb://saved/db')
        prompt.assert_not_called()
        vault_set.assert_not_called()

    def test_a_connection_string_without_a_database_is_refused_and_never_echoed(self):
        for url in ('mongodb+srv://mentra:s3cret@cluster0.abcde.mongodb.net/?retryWrites=true',
                    'https://mentra:s3cret@cluster0.abcde.mongodb.net/db', 'mongodb://mentra:s3cret@host'):
            with self.assertRaises(setup.SetupError) as raised:
                self.ensure_database(None, url)
            self.assertNotIn('s3cret', str(raised.exception))

    def test_without_a_terminal_the_connection_string_comes_from_standard_input(self):
        with self.assertRaisesRegex(setup.SetupError, '--mongo-url-stdin'):
            self.ensure_database(None, tty=False)
        url = 'mongodb://mentra:s3cret@mongo-0.example,mongo-1.example/mentra-private?replicaSet=rs0'
        with patch.object(setup.sys.stdin, 'readline', return_value=url + '\n'):
            vault_set, prompt, _ = self.ensure_database('mongodb://old/db', tty=False, mongo_url_stdin=True)
        prompt.assert_not_called()
        vault_set.assert_called_once_with(self.config, 'mongo-url', url)

    def test_fleet_keeps_its_own_database_connection_string_in_key_vault(self):
        self.config['fleet'] = True
        url = 'mongodb+srv://mfm:' + 's3cret' + '@cluster0.abcde.mongodb.net/mentra-fleet?retryWrites=true'  # not one literal, for secret scanners
        saved = {'mongo-url': 'mongodb://saved/core'}
        found = setup.subprocess.CompletedProcess([], 0, '', '')
        with patch.object(setup.subprocess, 'run', return_value=found), \
             patch.object(setup, 'vault_get', side_effect=lambda config, name: {'value': saved[name]} if name in saved else None), \
             patch.object(setup.sys.stdin, 'isatty', return_value=True), patch.object(setup, 'vault_set') as vault_set, \
             patch.object(setup.getpass, 'getpass', return_value=url) as prompt, contextlib.redirect_stdout(io.StringIO()) as out:
            setup.ensure_database(argparse.Namespace(), self.config)
        prompt.assert_called_once()
        vault_set.assert_called_once_with(self.config, 'fleet-mongo-url', url)
        self.assertNotIn('s3cret', out.getvalue())
        # Without a terminal it comes from standard input.
        def headless(**flags):
            with patch.object(setup.subprocess, 'run', return_value=found), \
                 patch.object(setup, 'vault_get', side_effect=lambda config, name: {'value': saved[name]} if name in saved else None), \
                 patch.object(setup.sys.stdin, 'isatty', return_value=False), patch.object(setup, 'vault_set') as vault_set, \
                 patch.object(setup.sys.stdin, 'readline', return_value=url + '\n'), contextlib.redirect_stdout(io.StringIO()):
                setup.ensure_database(argparse.Namespace(**flags), self.config)
            return vault_set
        with self.assertRaisesRegex(setup.SetupError, '--fleet-mongo-url-stdin'):
            headless()
        headless(fleet_mongo_url_stdin=True).assert_called_once_with(self.config, 'fleet-mongo-url', url)
        # Without Fleet nothing is asked for it.
        self.config['fleet'] = False
        vault_set, prompt, _ = self.ensure_database(None, 'mongodb://h/core')
        vault_set.assert_called_once_with(self.config, 'mongo-url', 'mongodb://h/core')

    def test_fleet_needs_a_release_with_the_portal_and_mfm_images(self):
        release = {'portalImage': 'ghcr.io/mentra-community/mentra-portal@sha256:' + 'b' * 64,
                   'fleetImage': 'ghcr.io/mentra-community/mentra-fleet@sha256:' + 'c' * 64}
        self.assertEqual(setup.fleet_settings(dict(self.config, fleet=False), release), {})
        with self.assertRaisesRegex(setup.SetupError, 'no Mentra Portal or MFM images'):
            setup.fleet_settings(dict(self.config, fleet=True), {})
        name = self.config['deploymentId']
        self.assertEqual(setup.fleet_settings(dict(self.config, fleet=True), release), dict(
            release, portalName=f'ca-{name}-portal', fleetName=f'ca-{name}-fleet', fleetWorkerName=f'ca-{name}-fleet-wk',
            portalIdentityName=f'id-{name}-portal', fleetIdentityName=f'id-{name}-fleet'))
        # --fleet turns it on for an installed deployment, and the next install rolls it out.
        state = self.write_state('infrastructure_verified')
        with patch.object(setup, 'check_release', return_value=release):
            self.assertFalse(setup.update_fleet(argparse.Namespace(fleet=False), self.directory, self.config, state))
            self.assertTrue(setup.update_fleet(argparse.Namespace(fleet=True), self.directory, self.config, state))
        self.assertIs(json.loads((self.directory / 'deployment.config.json').read_text())['fleet'], True)
        self.assertEqual(json.loads((self.directory / 'state.json').read_text())['phase'], 'deploying')

    def test_every_deploy_script_call_gets_the_fleet_settings(self):
        release = {'portalImage': 'ghcr.io/mentra-community/mentra-portal@sha256:' + 'b' * 64,
                   'fleetImage': 'ghcr.io/mentra-community/mentra-fleet@sha256:' + 'c' * 64}
        saved = dict(json.loads((setup.ROOT / 'deployment.config.example.json').read_text()), fleet=True,
                     tenantId=TENANT, coreApiClientId=SUB, mobileClientId=TENANT,
                     sourceImage='ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64)
        def validate(config):
            path = self.directory / 'check.json'
            setup.write_json(path, config)
            return subprocess.run(['bash', str(setup.ROOT / 'scripts/deploy.sh'), '--validate-only', str(path)],
                                  capture_output=True, text=True)
        # The saved configuration alone lacks the release's images, so deploy.sh refuses it.
        self.assertNotEqual(validate(saved).returncode, 0)
        with patch.object(setup, 'check_release', return_value=release):
            result = validate(setup.script_config(saved))
        self.assertEqual(result.returncode, 0, result.stderr)
        # deploy, preview, validation and the vault bootstrap all take it from script_config.
        source = (setup.ROOT / 'installer/setup.py').read_text()
        self.assertEqual(source.count("str(ROOT / 'scripts/deploy.sh')"), 4)
        self.assertEqual(source.count('script_config(config'), 5)  # the definition and its four calls

    def test_an_atlas_private_endpoint_is_registered_before_its_connection_string(self):
        # Atlas writes the resource ID in lower case.
        service = ('/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg_abc_def/providers/'
                   'Microsoft.Network/privateLinkServices/pls_6344ac8f51b94c6356527881')
        self.config.update(virtualNetworkName='vnet-acme', atlasPrivateLinkServiceId=service)
        endpoint = {'id': '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/privateEndpoints/vnet-acme-atlas',
                    'networkInterfaces': [{'id': 'nic-id'}]}
        calls = []
        def azure(config, *argv):
            calls.append(argv)
            if argv[:2] == ('network', 'private-endpoint'):
                if len(calls) == 1:
                    raise setup.SetupError('not found')
                return endpoint
            return '10.40.2.4'
        with patch.object(setup, 'azure', side_effect=azure), patch.object(setup, 'grant_vault_access') as network:
            with self.assertRaises(setup.SetupError) as raised:
                self.ensure_database(None, tty=False)
        # The network is created with the ownership resources when it is missing.
        network.assert_called_once_with(self.config)
        self.assertIn('atlas privateEndpoints azure interfaces create 6344ac8f51b94c6356527881 '
                      f"--projectId ATLAS_PROJECT_ID --privateEndpointId {endpoint['id']} --privateEndpointIpAddress 10.40.2.4",
                      str(raised.exception))
        self.assertIn('--mongo-url-stdin', str(raised.exception))
        # A saved connection string needs nothing from Azure.
        with patch.object(setup, 'azure') as untouched:
            self.ensure_database('mongodb://saved/db')
        untouched.assert_not_called()

    def core_registration(self, redirect=True, claim=True, scopes=('openid', 'email', 'profile')):
        ids = {'openid': 'id-openid', 'email': 'id-email', 'profile': 'id-profile', 'offline_access': 'id-offline'}
        app = {'id': 'core-object',
               'web': {'redirectUris': ['https://core.example/interaction/callback/workforce'] if redirect else []},
               'optionalClaims': {'idToken': [{'name': 'email'}] if claim else []},
               'requiredResourceAccess': [{'resourceAppId': setup.GRAPH_APP_ID,
                                           'resourceAccess': [{'id': ids[s], 'type': 'Scope'} for s in scopes]}],
               }
        certificates = [{'displayName': 'Mentra admin portal (acme-mentra) 1A2B3C4D', 'endDateTime': '2028-10-10T00:00:00Z'},
                        {'displayName': 'Mentra admin portal (acme-mentra) 5E6F7A8B', 'endDateTime': '2029-01-01T00:00:00Z'},
                        {'displayName': 'Mentra admin portal (acme-demo) 9C0D1E2F', 'endDateTime': '2029-06-01T00:00:00Z'},
                        {'displayName': 'someone else', 'endDateTime': '2030-01-01T00:00:00Z'}]
        graph_sp = {'id': 'graph-sp', 'oauth2PermissionScopes': [{'value': v, 'id': i} for v, i in ids.items()]}
        def graph(config, method, path, body=None, missing_ok=False):
            path = urllib_unquote(path)
            if path.startswith('applications?'):
                return {'value': [app]}
            if method == 'GET' and path == 'applications/core-object?$select=keyCredentials':
                return {'keyCredentials': certificates}
            if path.startswith('servicePrincipals?') and setup.GRAPH_APP_ID in path:
                return {'value': [graph_sp]}
            self.fail(f'Unexpected Graph request {method} {path}')
        return graph

    def test_admin_portal_waits_for_cores_address_and_sign_in(self):
        self.config['adminPortalSignIn'] = True
        for state in (self.write_state('awaiting_dns'),
                      dict(self.write_state('infrastructure_verified', outputs={'coreOrigin': 'https://core.example'}))):
            with self.subTest(phase=state['phase']):
                if state['phase'] == 'infrastructure_verified':
                    # Sign-in off: Core serves the portal without it, so nothing is registered.
                    self.config['adminPortalSignIn'] = False
                with patch.object(setup, 'graph') as graph, patch.object(setup, 'run') as run:
                    self.assertEqual(setup.admin_portal(self.directory, self.config, state), [])
                graph.assert_not_called()
                run.assert_not_called()

    def test_a_configured_admin_portal_is_only_read(self):
        self.config['adminPortalSignIn'] = True
        state = self.write_state('infrastructure_verified', outputs={'coreOrigin': 'https://core.example'})
        with patch.object(setup, 'graph', side_effect=self.core_registration()), patch.object(setup, 'run') as run:
            self.assertEqual(setup.admin_portal(self.directory, self.config, state), [])
        run.assert_not_called()
        # The latest of this deployment's certificates is the one to renew.
        self.assertEqual(setup.read_json(self.directory / 'state.json')['adminPortal'],
                         {'url': 'https://core.example/', 'certificateExpires': '2029-01-01T00:00:00Z'})

    def test_admin_portal_registers_cores_redirect_and_sign_in_settings(self):
        self.config['adminPortalSignIn'] = True
        for missing in (dict(redirect=False), dict(claim=False), dict(scopes=('openid', 'profile'))):
            with self.subTest(missing=missing):
                state = self.write_state('infrastructure_verified', outputs={'coreOrigin': 'https://core.example'})
                with patch.object(setup, 'graph', side_effect=self.core_registration(**missing)), \
                     patch.object(setup, 'run', return_value='{}') as run:
                    self.assertEqual(setup.admin_portal(self.directory, self.config, state), [])
                argv = run.call_args.args[0]
                self.assertTrue(argv[1].endswith('scripts/configure-entra.sh'))
                self.assertEqual(argv[2:], ['--admin-portal-only', '--core-client-id', SUB, '--admin-portal-url',
                                            'https://core.example'])

    def test_admin_portal_hands_off_when_the_operator_cannot_change_core(self):
        self.config['adminPortalSignIn'] = True
        state = self.write_state('infrastructure_verified', outputs={'coreOrigin': 'https://core.example'})
        with patch.object(setup, 'graph', side_effect=setup.GraphError(403)), \
             patch.object(setup, 'run', side_effect=setup.SetupError('Insufficient privileges')), \
             contextlib.redirect_stdout(io.StringIO()):
            handoffs = setup.admin_portal(self.directory, self.config, state)
        self.assertEqual(handoffs[0]['step'], 'Admin portal sign-in')
        self.assertIn(f'configure-entra.sh --admin-portal-only --core-client-id {SUB} '
                      '--admin-portal-url https://core.example --grant-admin-consent', handoffs[0]['action'])
        self.assertNotIn('adminPortal', setup.read_json(self.directory / 'state.json'))

    def test_admin_consent_covers_the_core_apps_sign_in_scopes(self):
        def graph_with(core_scope):
            def graph(config, method, path, body=None, missing_ok=False):
                path = urllib_unquote(path)
                if path.startswith('servicePrincipals?'):
                    return {'value': [{'id': 'mobile-sp' if f"'{TENANT}'" in path else 'core-sp'}]}
                if path == 'servicePrincipals/mobile-sp/oauth2PermissionGrants':
                    return {'value': [{'consentType': 'AllPrincipals', 'scope': 'mentra.session Teams.ManageCalls Teams.ManageChats'}]}
                if path == 'servicePrincipals/core-sp/oauth2PermissionGrants':
                    return {'value': [{'consentType': 'AllPrincipals', 'scope': core_scope}]}
                return {'value': [{'id': 'assignment'}]}
            return graph
        for core_scope, consent in (('openid email profile', True), ('openid profile', False), ('', False)):
            with self.subTest(core_scope=core_scope), patch.object(setup, 'graph', side_effect=graph_with(core_scope)):
                self.assertIs(setup.mobile_access(self.config)['consent'], consent)
        with patch.object(setup, 'run') as run:
            setup.grant_admin_consent(self.config)
        self.assertEqual(run.call_args.args[0][2:], ['--consent-only', '--mobile-client-id', TENANT, '--core-client-id', SUB])
        with patch.object(setup, 'mobile_access', return_value={'servicePrincipalId': 'sp-id', 'consent': False, 'assigned': True}), \
             patch.object(setup, 'grant_admin_consent', side_effect=setup.SetupError('not an admin')):
            handoffs = setup.entra_handoffs(self.args, self.config, interactive=False)
        self.assertIn(setup.permissions_page(SUB), handoffs[0]['action'])

    def test_new_email_domains_are_rolled_out_to_a_running_deployment(self):
        state = self.write_state('infrastructure_verified')
        state = dict(state, configHash=setup.digest(self.directory / 'deployment.config.json'))
        setup.write_json(self.directory / 'state.json', state)
        self.args.email_domains = 'acme.example, us.acme.example'
        self.assertTrue(setup.update_email_domains(self.args, self.directory, self.config, state, interactive=False))
        config = setup.read_json(self.directory / 'deployment.config.json')
        saved = setup.read_json(self.directory / 'state.json')
        self.assertEqual(config['verifiedEmailDomains'], ['acme.example', 'us.acme.example'])
        # Guided setup runs install for any phase but infrastructure_verified.
        self.assertEqual(saved['phase'], 'deploying')
        self.assertEqual(saved['configHash'], setup.digest(self.directory / 'deployment.config.json'))
        # The same domains again change nothing.
        self.assertFalse(setup.update_email_domains(self.args, self.directory, config, saved, interactive=False))
        self.args.email_domains = 'mentra.glass'
        with self.assertRaisesRegex(setup.SetupError, '"mentra.glass" is a Mentra domain'):
            setup.update_email_domains(self.args, self.directory, config, saved, interactive=False)

    def test_a_deployment_without_email_domains_is_asked_for_them(self):
        state = self.write_state('infrastructure_verified')
        self.args.email_domains = None
        self.assertFalse(setup.update_email_domains(self.args, self.directory, self.config, state, interactive=False))
        with patch.object(setup, 'signed_in_account', return_value={'user': {'name': 'it@acme.example'}}), \
             patch('builtins.input', side_effect=['Acme.example', '']) as ask, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertTrue(setup.update_email_domains(self.args, self.directory, self.config, state, interactive=True))
        # The refused answer is named, and the signed-in administrator's domain is the suggestion.
        self.assertIn('"Acme.example" must be lowercase', out.getvalue())
        self.assertIn('[acme.example]', ask.call_args.args[0])
        self.assertEqual(setup.read_json(self.directory / 'deployment.config.json')['verifiedEmailDomains'], ['acme.example'])

    def test_email_domain_suggestions_skip_guests_and_mentra(self):
        for name, expected in (('it@Acme.example', 'acme.example'), ('alex_gmail.com#EXT#@acme.onmicrosoft.com', ''),
                               ('alex@mentra.glass', ''), ('11111111-2222-3333-4444-555555555555', ''), ('', '')):
            with self.subTest(name=name):
                self.assertEqual(setup.suggested_email_domain({'user': {'name': name}}), expected)

    def test_the_summary_shows_the_admin_portal_and_missing_email_domains(self):
        # A deployment from before admin portal sign-in has no email domains.
        self.config['adminPortalSignIn'] = True
        self.write_state('infrastructure_verified', outputs={'workspaceOrigin': 'https://acme.example', 'coreOrigin': 'https://core.example'},
                         adminPortal={'url': 'https://core.example/', 'certificateExpires': '2028-10-10T00:00:00Z'})
        with contextlib.redirect_stdout(io.StringIO()) as out, patch.object(setup, 'meetings_consent', return_value=True):
            setup.finish(self.directory, {})
        self.assertIn('Admin portal: https://core.example/', out.getvalue())
        self.assertIn('certificate expires 2028-10-10', out.getvalue())
        self.assertIn('renew-certificates', out.getvalue())
        self.assertIn('Still to do - Admin portal sign-in', out.getvalue())
        self.assertIn('--email-domains', out.getvalue())
        self.config.update(verifiedEmailDomains=['acme.example'], adminPortalSignIn=False)
        setup.write_json(self.directory / 'deployment.config.json', self.config)
        with contextlib.redirect_stdout(io.StringIO()) as out, patch.object(setup, 'meetings_consent', return_value=True):
            setup.finish(self.directory, {})
        self.assertNotIn('--email-domains', out.getvalue())
        self.assertNotIn('Admin portal:', out.getvalue())

    def test_unattended_init_requires_email_domains(self):
        answers = dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra')
        path = self.directory / 'answers.json'
        setup.write_json(path, answers)
        args = argparse.Namespace(config=str(path), json=False, backup_confirmed=False)
        with patch.object(setup.sys.stdin, 'isatty', return_value=False), \
             patch.object(setup, 'check_release', return_value=RELEASE), patch.object(setup, 'digest', return_value='this-release'):
            with self.assertRaisesRegex(setup.SetupError, 'verifiedEmailDomains is required'):
                setup.init(args, self.directory / 'fresh')
        with self.assertRaisesRegex(setup.SetupError, '"Acme.example" must be lowercase'):
            self.init_with(dict(answers, verifiedEmailDomains=['Acme.example']), where='refused')
        config, _ = self.init_with(dict(answers, verifiedEmailDomains=['acme.example', 'us.acme.example']), where='given')
        self.assertEqual(config['verifiedEmailDomains'], ['acme.example', 'us.acme.example'])

    def fake_pwsh(self, stdout, returncode=0):
        tokens = iter([json.dumps({'accessToken': 'graph-token'}), json.dumps({'accessToken': 'teams-token'})])
        ran = []

        def subprocess_run(argv, **kwargs):
            ran.append((argv, kwargs['env']))
            return subprocess.CompletedProcess(argv, returncode, stdout, '')
        return (patch.object(setup.shutil, 'which', return_value='/usr/bin/pwsh'),
                patch.object(setup, 'run', side_effect=lambda argv, **kw: next(tokens)),
                patch.object(setup.subprocess, 'run', side_effect=subprocess_run), ran)

    def test_teams_policy_is_applied_with_the_signed_in_account(self):
        which, run, sub, ran = self.fake_pwsh('MENTRA_TEAMS_POLICY_APPLIED Teams can take up to 30 minutes to apply it.\n')
        with which, run, sub, patch.dict(setup.os.environ, {}, clear=False) as env:
            env.pop('ACC_CLOUD', None)
            applied, reason = setup.apply_teams_policy(self.config, self.directory / 'teams-policy.ps1')
        self.assertEqual((applied, reason), (True, ''))
        argv, env = ran[0]
        self.assertEqual(argv[-1], str(self.directory / 'teams-policy.ps1'))
        self.assertEqual((env['MENTRA_GRAPH_TOKEN'], env['MENTRA_TEAMS_TOKEN']), ('graph-token', 'teams-token'))

    def test_teams_policy_in_cloud_shell_signs_in_as_the_user(self):
        which, run, sub, ran = self.fake_pwsh('MENTRA_TEAMS_POLICY_APPLIED\n')
        with which, run as tokens, sub, patch.dict(setup.os.environ, {'ACC_CLOUD': 'PROD'}):
            self.assertEqual(setup.apply_teams_policy(self.config, self.directory / 'teams-policy.ps1'), (True, ''))
        tokens.assert_not_called()
        self.assertNotIn('MENTRA_GRAPH_TOKEN', ran[0][1])
        self.assertIn('elseif ($env:ACC_CLOUD) { Connect-MicrosoftTeams -Identity', '\n'.join(setup.teams_policy_commands(SUB, '', TENANT)))

    def test_teams_policy_stops_for_another_apps_policy_or_missing_powershell(self):
        which, run, sub, _ = self.fake_pwsh('MENTRA_TEAMS_POLICY_CONFLICT This tenant already has Teams application '
                                            'access policies: Tag:Other.\n', returncode=3)
        with which, run, sub, patch.dict(setup.os.environ, {'ACC_CLOUD': 'PROD'}):
            applied, reason = setup.apply_teams_policy(self.config, self.directory / 'teams-policy.ps1')
        self.assertFalse(applied)
        self.assertIn('Tag:Other', reason)
        with patch.object(setup.shutil, 'which', return_value=None):
            self.assertEqual(setup.apply_teams_policy(self.config, self.directory / 'teams-policy.ps1'),
                             (False, 'PowerShell is not installed here'))

    def test_teams_policy_script_never_replaces_another_apps_policy(self):
        text = '\n'.join(setup.teams_policy_commands(SUB, TENANT, TENANT))
        # The conflict check runs before anything is granted.
        self.assertLess(text.index('MENTRA_TEAMS_POLICY_CONFLICT'), text.index('-Global'))
        self.assertIn('Connect-MicrosoftTeams -AccessTokens', text)
        self.assertIn('Get-Module -ListAvailable MicrosoftTeams', text)

    def test_teams_policy_commands_target_the_tenant_and_keep_other_apps(self):
        commands = setup.teams_policy_commands(SUB, TENANT, TENANT, previous_client_id='99999999-9999-9999-9999-999999999999')
        text = '\n'.join(commands)
        self.assertIn(f'Connect-MicrosoftTeams -TenantId {TENANT}', text)
        self.assertIn(f"-AppIds @{{Add='{SUB}'}}", text)
        self.assertIn("-AppIds @{Remove='99999999-9999-9999-9999-999999999999'}", text)
        self.assertIn('30 minutes', text)
        self.assertNotIn('Remove', '\n'.join(setup.teams_policy_commands(SUB, '', TENANT)))

    def test_meetings_app_created_by_setup_is_recognized_by_its_tag(self):
        state = self.write_state('infrastructure_verified')
        graph, calls = self.meetings_graph()
        tagged = {'value': [{'id': 'app-object', 'appId': SUB, 'tags': ['mentraInstallerOwner:owner']}]}
        def lookup(config, method, path, body=None, missing_ok=False):
            if method == 'GET' and 'displayName' in urllib_unquote(path) and path.startswith('applications?'):
                return tagged
            return graph(config, method, path, body, missing_ok)
        with patch.object(setup, 'graph', side_effect=lookup), patch.object(setup, 'vault_get', return_value={'value': 'saved'}):
            self.assertEqual(setup.create_meetings_app(self.directory, self.config, state)[0], SUB)
        self.assertNotIn(('POST', 'applications'), calls)

    def test_a_failed_optional_teams_step_still_ends_with_the_summary(self):
        self.write_state('identity_configured')
        with self.steps() as calls, patch.object(setup.sys.stdin, 'isatty', return_value=True), \
             patch.object(setup, 'confirm', return_value=True), \
             patch.object(setup, 'configure_teams', side_effect=setup.SetupError('no Entra role')), \
             patch.object(setup, 'finish', side_effect=lambda d, r: dict(r, finished=True)) as finish:
            result = setup.guided(self.args, self.directory)
        self.assertTrue(result['finished'])
        self.assertNotIn('teams', result)

    def test_graph_lookups_quote_names_with_apostrophes(self):
        paths = []
        def graph(config, method, path, body=None, missing_ok=False):
            paths.append(path)
            return {'value': [{'id': 'group-id', 'displayName': "O'Reilly Field Techs"}]}
        with patch.object(setup, 'graph', side_effect=graph):
            self.assertEqual(setup.resolve_principal(self.config, "O'Reilly Field Techs")['id'], 'group-id')
        self.assertIn("displayName%20eq%20'O''Reilly%20Field%20Techs'", paths[0])

    def test_resume_after_a_finished_deployment_only_verifies(self):
        state = self.write_state('deployed', domainVerified=True)
        self.config['workspaceHostname'] = 'mentra.acme.example'
        with patch.object(setup, 'deploy') as deploy, patch.object(setup, 'preflight') as preflight, \
             patch.object(setup, 'verify', return_value={'status': 'infrastructure_verified'}) as verify:
            self.assertEqual(setup.install(self.args, self.directory, self.config, state)['status'], 'infrastructure_verified')
        deploy.assert_not_called()
        preflight.assert_not_called()
        verify.assert_called_once()

    def test_tenant_suggestion_follows_the_chosen_subscription(self):
        answers = iter(['33333333-3333-3333-3333-333333333333', '', 'ACME', '', '', '', '', 'acme.example'])
        prompts = []
        def ask(label):
            prompts.append(label)
            return next(answers)
        chosen = setup.subprocess.CompletedProcess([], 0, '44444444-4444-4444-4444-444444444444\n', '')
        args = argparse.Namespace(config=None, json=False)
        with patch.object(setup.sys.stdin, 'isatty', return_value=True), patch('builtins.input', side_effect=ask), \
             patch.object(setup, 'signed_in_account', return_value={'id': SUB, 'tenantId': TENANT, 'name': 'Default', 'user': {'name': 'it@acme'}}), \
             patch.object(setup.subprocess, 'run', return_value=chosen), patch.object(setup, 'check_release', return_value=RELEASE), \
             patch.object(setup, 'digest', return_value='this-release'), \
             patch.object(setup, 'subscription_visible', return_value=True), \
             patch.object(setup, 'existing_deployment', return_value=None):
            setup.init(args, self.directory / 'fresh')
        config = setup.read_json(self.directory / 'fresh/deployment.config.json')
        self.assertIn('[44444444-4444-4444-4444-444444444444]', prompts[1])
        self.assertEqual((config['subscriptionId'], config['tenantId']), ('33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444'))
        self.assertEqual(config['deploymentId'], 'acme-mentra')
        self.assertEqual(config['verifiedEmailDomains'], ['acme.example'])

    def init_with(self, answers, earlier=None, where='fresh'):
        path = self.directory / 'answers.json'
        setup.write_json(path, dict({'verifiedEmailDomains': ['acme.example']}, **answers))
        args = argparse.Namespace(config=str(path), json=False, backup_confirmed=False)
        with patch.object(setup.sys.stdin, 'isatty', return_value=False), \
             patch.object(setup, 'check_release', return_value=RELEASE), patch.object(setup, 'digest', return_value='this-release'), \
             patch.object(setup, 'subscription_visible', return_value=True), \
             patch.object(setup, 'existing_deployment', return_value=earlier), \
             patch.object(setup, 'dns_records', return_value=[{'value': 'app.azurecontainerapps.io'}, {'value': 'id'}]):
            setup.init(args, self.directory / where)
        return setup.read_json(self.directory / where / 'deployment.config.json'), setup.read_json(self.directory / where / 'state.json')

    def test_answers_are_cleaned_and_the_data_location_follows_the_region(self):
        config, _ = self.init_with(dict(subscriptionId=SUB.upper(), tenantId=TENANT.upper(), displayName='ACME',
                                        deploymentId='acme-mentra', location='West Europe',
                                        workspaceHostname='https://mentra.acme.example/'))
        self.assertEqual((config['subscriptionId'], config['tenantId']), (SUB, TENANT))
        self.assertEqual((config['location'], config['workspaceHostname']), ('westeurope', 'mentra.acme.example'))
        self.assertEqual(config['communicationDataLocation'], 'Europe')
        # A new deployment's environment is created in its own network.
        self.assertEqual((config['virtualNetworkName'], config['atlasPrivateLinkServiceId']), ('vnet-acme-mentra', ''))
        service = ('/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg_abc_def/providers/'
                   'Microsoft.Network/privateLinkServices/pls_6344ac8f51b94c6356527881')
        config, _ = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                        atlasPrivateLinkServiceId=service), where='atlas')
        self.assertEqual(config['atlasPrivateLinkServiceId'], service)
        with self.assertRaisesRegex(setup.SetupError, 'privateLinkServices'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                atlasPrivateLinkServiceId='pls_6344ac8f51b94c6356527881'), where='service')
        with self.assertRaisesRegex(setup.SetupError, 'subdomain'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                workspaceHostname='acme.example'), where='apex')

    def test_a_lost_setup_folder_keeps_a_live_portal_hostname_bound(self):
        earlier = {'owner': '22222222-2222-2222-2222-222222222222', 'release': RELEASE['releaseTag'], 'group': 'rg-acme-mentra',
                   'settings': {'displayName': 'ACME', 'coreApiClientId': SUB, 'mobileClientId': TENANT,
                                'fleet': True, 'portalHostname': 'portal.acme.example'}}
        _, state = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra'),
                                  earlier=earlier)
        # Its DNS step is done: the next rollout keeps the address, its certificate and the portal's callback.
        self.assertIs(state.get('domainVerified'), True)
        self.assertTrue(state.get('dns'))

    def test_placeholders_from_the_example_are_refused(self):
        with self.assertRaisesRegex(setup.SetupError, 'placeholders.*coreApiClientId'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                coreApiClientId='<core-api-client-id>'))

    def test_a_lost_setup_folder_continues_the_same_deployment(self):
        owner = '22222222-2222-2222-2222-222222222222'
        earlier = {'owner': owner, 'release': RELEASE['releaseTag'], 'group': 'rg-acme-mentra',
                   'settings': {'displayName': 'ACME Corp', 'coreApiClientId': SUB, 'mobileClientId': TENANT,
                                'workspaceHostname': 'mentra.acme.example', 'teamsGraphClientId': SUB,
                                'adminPortalSignIn': True}}
        config, state = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='Acme', deploymentId='acme-mentra',
                                            workspaceHostname='mentra.acme.example'), earlier)
        # Same owner, so the same derived names and the earlier Entra apps and resource group.
        self.assertEqual(state['owner'], owner)
        self.assertTrue(config['keyVaultName'].endswith('22222222'))
        self.assertEqual(config['resourceTags']['mentraInstallerOwner'], owner)
        # Settings come from Azure's record of the last deployment, not the retyped answers.
        self.assertEqual((config['displayName'], config['coreApiClientId'], config['teamsGraphClientId']), ('ACME Corp', SUB, SUB))
        self.assertIs(config['adminPortalSignIn'], True)
        # The live custom address stays bound through the next rollout.
        self.assertTrue(state['domainVerified'])

    def test_a_lost_folder_keeps_the_deployments_tags_and_deliberate_empty_settings(self):
        earlier = {'owner': '22222222-2222-2222-2222-222222222222', 'release': RELEASE['releaseTag'], 'group': 'rg-acme-mentra',
                   'settings': {'resourceTags': {'costCenter': '42', 'mentraInstallerOwner': '22222222-2222-2222-2222-222222222222'},
                                'managedMiniappDirectory': ''}}
        config, _ = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra'), earlier)
        self.assertEqual(config['resourceTags']['costCenter'], '42')
        self.assertEqual(config['managedMiniappDirectory'], '')
        # Made before the private network: its environment cannot be moved into one.
        self.assertEqual((config['virtualNetworkName'], config['atlasPrivateLinkServiceId']), ('', ''))
        # Asking for a network there is refused rather than dropped.
        with self.assertRaisesRegex(setup.SetupError, 'without a private network'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                virtualNetworkName='vnet-acme'), earlier, where='moved')

    def test_an_explicitly_empty_miniapp_allowlist_is_kept(self):
        config, _ = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra',
                                        approvedSystemMiniapps=[]))
        self.assertEqual(config['approvedSystemMiniapps'], [])
        earlier = {'owner': '22222222-2222-2222-2222-222222222222', 'release': RELEASE['releaseTag'], 'group': 'rg-acme-mentra',
                   'settings': {'approvedSystemMiniapps': []}}
        config, _ = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra'),
                                   earlier, where='recovered')
        self.assertEqual(config['approvedSystemMiniapps'], [])

    def test_a_lost_folder_never_downgrades_its_deployment(self):
        earlier = {'owner': '22222222-2222-2222-2222-222222222222', 'release': '9.9.9', 'group': 'rg-acme-mentra', 'settings': {}}
        with self.assertRaisesRegex(setup.SetupError, 'newer than this package'):
            self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra'), earlier)

    def test_an_interrupted_init_can_be_run_again(self):
        (self.directory / 'fresh').mkdir()
        setup.write_json(self.directory / 'fresh/deployment.config.json', {'left': 'over'})
        config, state = self.init_with(dict(subscriptionId=SUB, tenantId=TENANT, displayName='ACME', deploymentId='acme-mentra'))
        self.assertEqual(state['phase'], 'initialized')

    def test_suggested_deployment_names_are_valid(self):
        for name, expected in (('ACME Lumber & Supply', 'acme-lumber-mentra'), ('', 'company-mentra'),
                               ('42 Industries', 'industries-mentra')):
            self.assertEqual(setup.suggested_deployment_id(name), expected)


if __name__ == '__main__':
    unittest.main()
