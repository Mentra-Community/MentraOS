"""Exercise standalone helper compatibility with local provider fakes."""
import json
import re
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.env = dict(os.environ, PATH=str(self.path) + ':' + os.environ['PATH'])
        # Scripts never reach Azure: until a test installs its own stand-in, az fails.
        self.executable('az', 'import sys\nprint("Tests never call Azure: az", *sys.argv[1:], file=sys.stderr)\nsys.exit(97)\n')

    def executable(self, name, body):
        path = self.path / name
        path.write_text('#!/usr/bin/env python3\n' + body)
        path.chmod(0o755)

    def test_admin_key_lives_only_in_the_encrypted_journal(self):
        # The credential is never written to the report share or any other file.
        code = (ROOT / 'installer/admin-key.ts').read_text()
        self.assertNotIn('node:fs', code)
        self.assertNotIn('/mnt/', code)

    def test_mirror_import_keeps_credentials_out_of_arguments_and_checks_digest(self):
        self.env.update(SOURCE_REGISTRY_USERNAME='reader', SOURCE_REGISTRY_PASSWORD='private-value',
                        HELPER_TEST_DIRECTORY=str(self.path), TMPDIR=str(self.path))
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
assert 'private-value' not in a
if a[:2]==['acr','show']: print('/subscriptions/test/registries/test')
elif a[:1]==['rest']:
 d=json.loads(Path(a[a.index('--body')+1][1:]).read_text())
 assert d['source']['registryUri']=='mirror.example.com'
 assert d['source']['sourceImage']=='team/cloud@sha256:'+'a'*64
 assert d['source']['credentials']['password']=='private-value'
 assert d['mode']=='NoForce'
 (p/'imported').touch()
elif a[:3]==['acr','repository','show']:
 assert (p/'imported').exists();print('sha256:'+'a'*64)
else: sys.exit(9)
''')
        result = subprocess.run(['bash', str(ROOT / 'scripts/import-runtime-image.sh'), 'testregistry',
                                 'mirror.example.com/team/cloud@sha256:' + 'a' * 64, 'release-1'],
                                env=self.env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('private-value', result.stdout + result.stderr)
        self.assertFalse(list(self.path.glob('mentra-acr-import.*')))

    def smoke(self, with_call, call_package='com.mentra.call'):
        import hashlib
        bundle = self.path / 'bundle.zip'
        with zipfile.ZipFile(bundle, 'w') as archive:
            archive.writestr('miniapp.json', '{}')
        origin = 'https://workspace.example'
        managed = ([dict(packageName=call_package, version='1.0.0',
                         bundleUrl=origin + '/miniapps/custom-call-build.zip',
                         sha256=hashlib.sha256(bundle.read_bytes()).hexdigest().upper())] if with_call else [])
        manifest = dict(schemaVersion=1, services=dict(coreUrl=origin, runtimeUrl=origin),
                        auth=dict(mode='microsoft-entra', authorityUrl='https://login.microsoftonline.com/' +
                                  '22222222-2222-2222-2222-222222222222', sessionScopes=['api://core/mentra.session']),
                        features=dict(managedStreams=False, nativeMeetings=True), telemetry=False,
                        miniapps=dict(managed=managed), branding=dict(logoUrls=dict(light=origin+'/logo', dark=origin+'/logo')),
                        links=dict(privacyPolicyUrl=origin+'/privacy', termsOfServiceUrl=origin+'/terms'))
        (self.path / 'manifest.json').write_text(json.dumps(manifest))
        self.env['HELPER_TEST_DIRECTORY'] = str(self.path)
        self.executable('curl', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:];url=a[-1]
with (p/'requests').open('a') as f:f.write(url+'\\n')
if url.endswith('/ready') and not (p/'ready').exists(): (p/'ready').touch();sys.exit(22)
if url.endswith('/mentra-deployment.json'): print((p/'manifest.json').read_text())
elif url.endswith('/min-version'): print('{"data":{"required":"3.3.0","recommended":"3.3.0"}}')
elif url.endswith('/healthz'): print('{"package":"core"}')
elif url.endswith('/jwks.json'): print('{"keys":[{},{}]}')
elif url.endswith('/acs/token'): print('401',end='')
elif url.endswith('.zip'):
 assert url==json.loads((p/'manifest.json').read_text())['miniapps']['managed'][0]['bundleUrl']
 Path(a[a.index('--output')+1]).write_bytes((p/'bundle.zip').read_bytes())
''')
        self.executable('sleep', 'pass\n')
        result = subprocess.run(['bash', str(ROOT / 'scripts/smoke-test.sh'), origin],
                                env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.path / 'requests').read_text().splitlines()[:2], [origin+'/ready']*2)

    def test_standalone_smoke_accepts_empty_managed_apps_and_waits_for_ready(self):
        self.smoke(False)

    def test_smoke_accepts_custom_bundle_filename_and_uppercase_hash(self):
        self.env['MENTRA_REQUIRE_CALL'] = 'true'
        self.smoke(True)

    def test_smoke_requires_calls_variant_under_its_own_package_name(self):
        self.env['MENTRA_REQUIRE_CALL'] = 'true'
        self.env['MENTRA_REQUIRED_CALL_PACKAGE'] = 'com.acme.call'
        self.smoke(True, 'com.acme.call')
        with self.assertRaises(AssertionError):
            self.smoke(True)

    def test_zip_verification_bounds_actual_expansion(self):
        import hashlib
        source = (ROOT / 'scripts/smoke-test.sh').read_text()
        verifier = source.split("<<'PYVERIFY'\n", 1)[1].split('\nPYVERIFY', 1)[0]
        bundle = self.path / 'large.zip'
        with zipfile.ZipFile(bundle, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('too-large', bytes(33 * 1024 * 1024))
        result = subprocess.run(['python3', '-c', verifier, str(bundle),
                                 hashlib.sha256(bundle.read_bytes()).hexdigest()],
                                env=self.env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('expansion limit', result.stderr)

    def test_tenant_guard_accepts_uuid_casing_before_directory_writes(self):
        source = (ROOT / 'scripts/configure-entra.sh').read_text()
        guard = source[source.index('TENANT_ID='):source.index('find_or_create_app()')]
        tenant = 'abcdef12-1234-1234-1234-abcdef123456'
        result = subprocess.run(['bash', '-c', 'set -euo pipefail\naz() { printf "%s" "$TEST_TENANT"; }\n' + guard],
                                env=dict(self.env, TEST_TENANT=tenant, MENTRA_EXPECTED_TENANT_ID=tenant.upper()),
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_sign_in_apps_are_reused_by_name_only_when_this_installer_created_them(self):
        source = (ROOT / 'scripts/configure-entra.sh').read_text()
        block = source[source.index('if [[ -n "${INSTALLER_OWNER:-}"'):source.index('CORE_OBJECT_ID=')]
        owner = 'abcdef12-1234-1234-1234-abcdef123456'
        self.env['HELPER_TEST_DIRECTORY'] = str(self.path)
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
if a[:3]==['ad','app','list']:print((p/'apps.json').read_text())
elif a[:2]==['rest'] or a[:1]==['rest']:
 (p/'created.json').write_text(a[a.index('--body')+1]);print('new-object')
elif a[:3]==['ad','app','show']:print('AzureADMyOrg')
else:sys.exit(9)
''')
        tag = 'mentraInstallerOwner:' + owner
        cases = (([], 'new-object'),
                 ([dict(id='mine', displayName='ACME Core', tags=[tag])], 'mine'),
                 ([dict(id='theirs', displayName='ACME Core', tags=[]), dict(id='mine', displayName='ACME Core', tags=[tag])], 'mine'),
                 ([dict(id='theirs', displayName='ACME Core')], None))
        for apps, expected in cases:
            with self.subTest(apps=apps):
                (self.path / 'apps.json').write_text(json.dumps(apps))
                script = f'set -euo pipefail\nINSTALLER_OWNER={owner}\n' + block + '\nfind_or_create_app "" "ACME Core"'
                result = subprocess.run(['bash', '-c', script], env=self.env, text=True, capture_output=True)
                if expected is None:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('this setup did not create', result.stderr)
                else:
                    self.assertEqual((result.returncode, result.stdout), (0, expected), result.stderr)
        self.assertEqual(json.loads((self.path / 'created.json').read_text())['tags'], [tag])

    def test_entra_profile_binds_directory_without_changing_callers_default(self):
        source = (ROOT / 'scripts/configure-entra.sh').read_text()
        binding = source[source.index('if [[ -n "${MENTRA_SUBSCRIPTION_ID:-}"'):source.index('find_or_create_app()')]
        original = self.path / 'original-profile'
        original.mkdir()
        (original / 'azureProfile.json').write_text('{"default":"original"}')
        (original / 'msal_token_cache.json').write_text('private-token-fixture')
        self.env.update(AZURE_CONFIG_DIR=str(original), MENTRA_SUBSCRIPTION_ID='qa-subscription',
                        MENTRA_EXPECTED_TENANT_ID='abcdef12-1234-1234-1234-abcdef123456',
                        HELPER_TEST_DIRECTORY=str(self.path), TMPDIR=str(self.path))
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['AZURE_CONFIG_DIR']);a=sys.argv[1:]
assert '--subscription' not in a
if a[:2]==['account','set']:
 assert a==['account','set','--subscription','qa-subscription']
 assert p.name.startswith('mentra-entra-azure.')
 assert (p/'msal_token_cache.json').stat().st_mode&0o077==0
 (p/'azureProfile.json').write_text('{"default":"qa-subscription"}')
elif a[:2]==['account','show']:
 assert json.loads((p/'azureProfile.json').read_text())['default']=='qa-subscription'
 print('abcdef12-1234-1234-1234-abcdef123456')
elif a[:3]==['ad','app','list']: print('[]')
else:sys.exit(9)
'''.replace("assert '--subscription' not in a", "assert a[:2]==['account','set'] or '--subscription' not in a"))
        result = subprocess.run(['bash', '-c', 'set -euo pipefail\n' + binding + '\naz ad app list'],
                                env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((original / 'azureProfile.json').read_text(), '{"default":"original"}')
        self.assertFalse(list(self.path.glob('mentra-entra-azure.*')))

    def test_first_standalone_custom_domain_deploy_pauses_before_hostname_binding(self):
        script = (ROOT / 'scripts/deploy.sh').read_text()
        block = script[script.index('WORKSPACE_HOSTNAME='):script.index('# Provider validation')]
        (self.path / 'config.json').write_text(json.dumps({'workspaceHostname': 'mentra.example.com', 'runtimeName': 'new-app'}))
        (self.path / 'params.json').write_text('{}')
        self.env.update(CONFIG=str(self.path / 'config.json'), PARAMETERS=str(self.path / 'params.json'),
                        RESOURCE_GROUP='qa', DEPLOYMENT_NAME='qa', TEMPLATE_DIR=str(ROOT), HELPER_TEST_DIRECTORY=str(self.path))
        self.executable('az', """import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
with (p/'calls').open('a') as f:f.write(json.dumps(a)+'\\n')
if a[:2]==['containerapp','list']:print('[]')
elif a[:3] in (['deployment','group','validate'],['deployment','group','create']):
 assert 'workspaceHostname=' in a
elif a[:3]==['deployment','group','show']:print('{}')
else:sys.exit(9)
""")
        result = subprocess.run(['bash', '-c', 'set -euo pipefail\naz() { command az "$@"; }\n'
                                 'progress() { :; }\nwait_for_deployment() { :; }\n' + block],
                                env=self.env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn('Configure DNS', result.stderr)
        calls = [json.loads(line) for line in (self.path / 'calls').read_text().splitlines()]
        self.assertFalse(any('hostname' in call for call in calls))

    def parameters(self, config, portal='', fleet=''):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        expression = source.split('--arg fleetIdentityName "$FLEET_IDENTITY" \'\n', 1)[1].split("\n  ' > \"$PARAMETERS\"", 1)[0]
        (self.path / 'config.json').write_text(json.dumps(config))
        result = subprocess.run(['jq', '-n', '--slurpfile', 'config', str(self.path / 'config.json'),
                                 '--arg', 'cloudImage', 'test.azurecr.io/cloud@sha256:' + 'a' * 64,
                                 '--arg', 'portalImage', portal, '--arg', 'fleetImage', fleet,
                                 '--arg', 'portalIdentityName', 'id-portal', '--arg', 'fleetIdentityName', 'id-fleet', expression],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)['parameters']

    def test_parameters_reference_key_vault_and_carry_no_secrets(self):
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        parameters = self.parameters(config)
        self.assertEqual(parameters['keyVaultName']['value'], 'kvacmementra')
        for name in ('refreshTokenPepper', 'mentraJwtPrivateKey', 'miniappJwtPrivateKey', 'teamsGraphClientSecret',
                     'manageAcrPullRoleAssignment', 'cloudSpeechAndPhotos', 'onDeviceSpeech'):
            self.assertNotIn(name, parameters)
        template = (ROOT / 'main.bicep').read_text()
        self.assertNotIn('@secure()', template)
        # Core's database and 5 more Core secrets, the admin portal's 3 sign-in secrets, Core's 3 Fleet secrets, the
        # Graph app's certificate and the meeting receipt key, the demo's 2 speech keys and MFM's 3. The template creates
        # no database: Core and MFM read the company's from Key Vault.
        self.assertEqual(template.count("keyVaultUrl: '${vaultUri}secrets/"), 19)
        self.assertIn("{ name: 'mongo-url', keyVaultUrl: '${vaultUri}secrets/mongo-url', identity: coreIdentity.id }", template)
        self.assertIn("'mongo-url'", (ROOT / 'access.bicep').read_text())
        self.assertNotIn('Microsoft.DocumentDB', template)
        # Each app reads only its own secrets with its own identity; nothing reads the admin key.
        core = template[template.index("resource core '"):template.index("resource runtime '")]
        runtime = template[template.index("resource runtime '"):template.index("resource portal '")]
        self.assertNotIn('runtimeIdentity.id', core)
        self.assertNotIn('coreIdentity.id', runtime)
        # Each Graph app has its own certificate, so a new app ID and its certificate switch together. The meeting
        # receipt key is Runtime's own, so a new certificate leaves issued receipts valid.
        self.assertIn("secrets/teams-graph-certificate-${teamsGraphClientId}'", runtime)
        self.assertIn("'teams-graph-certificate-${teamsGraphClientId}', 'teams-meeting-receipt-key'", (ROOT / 'access.bicep').read_text())
        self.assertIn("secrets/teams-meeting-receipt-key'", runtime)
        self.assertNotIn('teams-meeting-receipt-key', core)
        # Only Runtime reads the demo's speech keys, and access.bicep grants them with the same switch.
        for secret in ('soniox-api-key', 'elevenlabs-api-key'):
            self.assertIn(f"secrets/{secret}'", runtime)
            self.assertNotIn(secret, core)
            self.assertIn(f"'{secret}'", (ROOT / 'access.bicep').read_text())
        self.assertNotIn('Microsoft.Authorization/roleAssignments', template)
        bootstrap = (ROOT / 'bootstrap.bicep').read_text()
        self.assertNotIn('4633458b-17de-408a-b874-0445c86b69e6', bootstrap)
        access = (ROOT / 'access.bicep').read_text()
        self.assertIn('scope: coreSecret[i]', access)
        self.assertIn('scope: runtimeSecret[i]', access)
        # The admin key appears only in the comment saying no app can read it.
        self.assertEqual(access.count('mentra-admin-key'), 1)

    def test_parameters_and_core_carry_admin_portal_sign_in(self):
        import re
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        parameters = self.parameters(config)
        self.assertEqual(parameters['verifiedEmailDomains']['value'], ['acme.example'])
        self.assertIs(parameters['adminPortalSignIn']['value'], False)
        self.assertIs(self.parameters(dict(config, adminPortalSignIn=True))['adminPortalSignIn']['value'], True)
        # A standalone configuration without these settings deploys no domains and sign-in off.
        del config['verifiedEmailDomains'], config['adminPortalSignIn']
        parameters = self.parameters(config)
        self.assertEqual(parameters['verifiedEmailDomains']['value'], [])
        self.assertIs(parameters['adminPortalSignIn']['value'], False)
        template = (ROOT / 'main.bicep').read_text()
        self.assertIn('param verifiedEmailDomains array = []', template)
        self.assertIn('param adminPortalSignIn bool = false', template)
        core = template[template.index("resource core '"):template.index("resource runtime '")]
        provider = template[template.index('var oidcProviders = ['):template.index('var resolvedManagedMiniapps')]
        # Present either way: Core serves the admin portal, and its sign-in answers "not configured" when off.
        for line in ("{ name: 'CLOUD_CORE_OIDC_PROVIDERS', value: string(oidcProviders) }",
                     "{ name: 'CLOUD_CORE_ADMIN_PORTAL_URL', value: coreOrigin }",
                     "{ name: 'CLOUD_CORE_ADMIN_STATIC_DIR', value: '/app/admin-dist' }"):
            self.assertIn(line, core)
        # The admin portal signs in through Core's sign-in server on Core's host; there is no separate sign-out URL.
        self.assertNotIn('CLOUD_CORE_IDP_SIGNOUT_URL', template)
        clients = template[template.index('var oidcClients = concat(['):template.index('var resolvedManagedMiniapps')]
        for line in ("clientId: 'admin-portal'", "kind: 'admin_portal'", "secretEnv: 'CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET'",
                     "redirectUris: ['${coreOrigin}/api/admin/auth/callback']"):
            self.assertIn(line, clients)
        # The phone's provider settings are unchanged, and the email domains are always listed.
        for line in ("audience: coreApiClientId", "subjectClaim: 'oid'", "directoryTenantClaim: 'tid'",
                     "expectedDirectoryTenantId: tenantId", "requiredScopes: ['mentra.session']",
                     "allowedClientIds: [mobileClientId]", "issuer: '${loginEndpoint}${tenantId}/v2.0'",
                     "jwksUrl: '${loginEndpoint}${tenantId}/discovery/v2.0/keys'", "tenantId: deploymentId",
                     'verifiedEmailDomains: verifiedEmailDomains'):
            self.assertIn(line, provider)
        # With sign-in on, Core reads its certificate from Key Vault and signs in as the Core API app itself.
        # With it off, each of these is an empty array or object. Fleet's settings follow them.
        gated = [
            (core, r"\], adminPortalSignIn \? \[\s*\{ name: 'entra-core-certificate', "
                   r"keyVaultUrl: '\$\{vaultUri\}secrets/entra-core-certificate', identity: coreIdentity\.id \}\s*"
                   r"\{ name: 'oidc-cookie-keys', keyVaultUrl: '\$\{vaultUri\}secrets/oidc-cookie-keys', identity: coreIdentity\.id \}\s*"
                   r"\{ name: 'oidc-admin-portal-client-secret', keyVaultUrl: '\$\{vaultUri\}secrets/oidc-admin-portal-client-secret', "
                   r"identity: coreIdentity\.id \}\s*\] : \[\](?:\)|, fleet \?)"),
            (core, r"\], adminPortalSignIn \? \[\s*(?://[^\n]*\s*)*\{ name: 'ENTRA_BROWSER_CLIENT_CERTIFICATE', "
                   r"secretRef: 'entra-core-certificate' \}\s*"
                   r"\{ name: 'CLOUD_CORE_OIDC_ISSUER', value: coreOrigin \}\s*"
                   r"\{ name: 'CLOUD_CORE_OIDC_COOKIE_KEYS', secretRef: 'oidc-cookie-keys' \}\s*"
                   r"\{ name: 'CLOUD_CORE_OIDC_CLIENTS', value: string\(oidcClients\) \}\s*"
                   r"\{ name: 'CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET', secretRef: 'oidc-admin-portal-client-secret' \}\s*\] : \[\](?:\)|, fleet \?)"),
            (provider, r"\}, adminPortalSignIn \? \{\s*browser: \{\s*clientId: coreApiClientId\s*"
                       r"clientCertificateEnv: 'ENTRA_BROWSER_CLIENT_CERTIFICATE'\s*scopes: \['openid', 'email', 'profile'\]\s*"
                       r"emailClaim: 'email'\s*displayName: displayName\s*\}\s*\} : \{\}\)"),
        ]
        ungated = core + provider
        for text, pattern in gated:
            match = re.search(pattern, text)
            self.assertIsNotNone(match, pattern)
            ungated = ungated.replace(match.group(0), '')
        # Off renders no secret reference, no secretRef and no browser settings.
        for name in ('entra-core-certificate', 'ENTRA_BROWSER_CLIENT_CERTIFICATE', 'browser', 'oidc-cookie-keys',
                     'oidc-admin-portal-client-secret', 'CLOUD_CORE_OIDC_ISSUER', 'CLOUD_CORE_OIDC_CLIENTS'):
            self.assertNotIn(name, ungated)
        self.assertNotIn('entra-core-certificate', template[template.index("resource runtime '"):])
        # No app signs in to Microsoft with a client secret any more.
        for name in ('entra-browser-client-secret', 'ENTRA_BROWSER_CLIENT_SECRET', 'clientSecretEnv', 'teams-graph-client-secret',
                     'TEAMS_GRAPH_CLIENT_SECRET'):
            self.assertNotIn(name, template)
        # Only Core is granted the certificate, under the same setting, once it exists.
        access = (ROOT / 'access.bicep').read_text()
        self.assertIn('param adminPortalSignIn bool = false', access)
        self.assertRegex(access, r"var coreSecrets = concat\(\[[^\]]*\], adminPortalSignIn \? \['entra-core-certificate', "
                                 r"'oidc-cookie-keys', 'oidc-admin-portal-client-secret'\] : \[\],")
        self.assertEqual(access.count("'entra-core-certificate'"), 1)
        self.assertNotIn('client-secret-', access)

    def test_configuration_requires_canonical_email_domains(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        expression = source.split("jq -e '\n", 1)[1].split("\n' \"$CONFIG\"", 1)[0]
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        config['sourceImage'] = 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64
        for key in ('tenantId', 'coreApiClientId', 'mobileClientId'):
            config[key] = '11111111-1111-1111-1111-111111111111'
        for value, expected in ((['acme.com', 'us.acme.com'], True), ([], True), (None, True), (['xn--bcher-kva.example'], True),
                                (['notmentra.glass'], True), (['Acme.com'], False), (['acme.com.'], False), (['acme'], False),
                                (['-acme.com'], False), (['mentra.glass'], False), (['eu.mentraglass.com'], False),
                                (['acme.com', 'acme.com'], False), ('acme.com', False), ([42], False)):
            with self.subTest(value=value):
                config['verifiedEmailDomains'] = value
                if value is None:
                    del config['verifiedEmailDomains']
                result = subprocess.run(['jq', '-e', expression], input=json.dumps(config), capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected, result.stderr)
        config['verifiedEmailDomains'] = ['acme.com']
        for value, expected in ((True, True), (False, True), (None, True), ('true', False), (1, False)):
            with self.subTest(adminPortalSignIn=value):
                config['adminPortalSignIn'] = value
                if value is None:
                    del config['adminPortalSignIn']
                result = subprocess.run(['jq', '-e', expression], input=json.dumps(config), capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected, result.stderr)

    def test_deploy_stops_before_granting_access_without_the_portal_certificate(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        start, end = '# Admin portal sign-in: Core reads', '# End of the admin portal certificate check.'
        # Checked after the signing keys and before access.bicep grants Core the secret.
        self.assertLess(source.index('ensure-vault-secrets.sh" "$KEY_VAULT"'), source.index(start))
        self.assertLess(source.index(end), source.index('# Grant each app read access to exactly its own secrets.'))
        # Sign-in on: the secret must be in Key Vault. Off: it is not needed or looked up.
        for signin, exists, code, looked_up in (('true', False, 1, 1), ('true', True, 0, 1), ('false', False, 0, 0)):
            with self.subTest(signin=signin, exists=exists):
                (self.path / 'calls').unlink(missing_ok=True)
                fake = ('if a[:3]==["keyvault","secret","show"] and a[a.index("--name")+1]=="entra-core-certificate":'
                        f'sys.exit({0 if exists else 3})\nelse:sys.exit(9)\n')
                result, calls = self.deploy_block(start, end, fake, prelude=f'ADMIN_PORTAL_SIGN_IN={signin}\n')
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(len(calls), looked_up)
                if code:
                    self.assertIn('has no entra-core-certificate', result.stderr)

    def test_configuration_requires_a_valid_key_vault_name(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        expression = source.split("jq -e '\n", 1)[1].split("\n' \"$CONFIG\"", 1)[0]
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        config['sourceImage'] = 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64
        for key in ('tenantId', 'coreApiClientId', 'mobileClientId'):
            config[key] = '11111111-1111-1111-1111-111111111111'
        for value, expected in (('kvacme1234', True), (None, False), ('9starts-with-digit', False), ('k' * 25, False)):
            with self.subTest(value=value):
                config['keyVaultName'] = value
                result = subprocess.run(['jq', '-e', expression], input=json.dumps(config), capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected, result.stderr)

    def test_configuration_requires_separate_app_identities(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        expression = source.split("jq -e '\n", 1)[1].split("\n' \"$CONFIG\"", 1)[0]
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        config['sourceImage'] = 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64
        for key in ('tenantId', 'coreApiClientId', 'mobileClientId'):
            config[key] = '11111111-1111-1111-1111-111111111111'
        for runtime, expected in (('id-acme-mentra-runtime', True), (config['coreIdentityName'], False)):
            with self.subTest(runtime=runtime):
                config['runtimeIdentityName'] = runtime
                result = subprocess.run(['jq', '-e', expression], input=json.dumps(config), capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected, result.stderr)

    def fake_vault(self, core_exists=False, list_failures=0):
        # A Key Vault and Container Apps stand-in that records every call.
        store = self.path / 'vault'
        store.mkdir(exist_ok=True)
        self.env.update(HELPER_TEST_DIRECTORY=str(self.path), MENTRA_VAULT_RETRY_SECONDS='0',
                        CORE_EXISTS={True: '1', False: '0'}.get(core_exists, core_exists), LIST_FAILURES=str(list_failures))
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:];store=p/'vault'
with (p/'calls').open('a') as f:f.write(json.dumps(a)+'\\n')
if a[:3]==['keyvault','secret','list']:
 failures=p/'list-failures';n=int(failures.read_text()) if failures.exists() else 0
 if n<int(os.environ['LIST_FAILURES']):
  failures.write_text(str(n+1));print('ERROR: (Forbidden) Caller is not authorized. Inner error: {"code":"ForbiddenByRbac"}',file=sys.stderr);sys.exit(1)
 print(json.dumps(sorted(x.name for x in store.iterdir())))
elif a[:3]==['keyvault','secret','set']:
 (store/a[a.index('--name')+1]).write_bytes(Path(a[a.index('--file')+1]).read_bytes())
elif a[:2]==['containerapp','list']:
 if os.environ['CORE_EXISTS']=='error':print('ERROR: (AuthorizationFailed) transient',file=sys.stderr);sys.exit(1)
 print(os.environ['CORE_EXISTS'])
else:sys.exit(9)
''')
        return store

    def ensure(self):
        return subprocess.run(['bash', str(ROOT / 'scripts/ensure-vault-secrets.sh'), 'kvtest1234', 'rg-test', 'ca-test-core'],
                              env=self.env, capture_output=True, text=True)

    def test_vault_keys_are_created_once_from_private_files(self):
        store = self.fake_vault(list_failures=2)
        result = self.ensure()
        self.assertEqual(result.returncode, 0, result.stderr)
        names = {'refresh-token-pepper', 'mentra-jwt-private-key', 'mentra-jwt-public-key',
                 'miniapp-jwt-private-key', 'miniapp-jwt-public-key', 'oidc-cookie-keys', 'oidc-admin-portal-client-secret',
                 'teams-meeting-receipt-key'}
        self.assertEqual({x.name for x in store.iterdir()}, names)
        original = {x.name: x.read_bytes() for x in store.iterdir()}
        calls = (self.path / 'calls').read_text()
        for value in original.values():
            self.assertNotIn(value.decode(), calls)
            self.assertNotIn(value.decode(), result.stdout + result.stderr)
        # Each private key pairs with its stored public key.
        for prefix in ('mentra', 'miniapp'):
            pem = self.path / f'{prefix}.pem'
            body = original[f'{prefix}-jwt-private-key'].decode()
            pem.write_text('-----BEGIN PRIVATE KEY-----\n' + body + '\n-----END PRIVATE KEY-----\n')
            public = subprocess.run(['openssl', 'pkey', '-in', str(pem), '-pubout'], capture_output=True, text=True, check=True).stdout
            self.assertEqual(''.join(public.splitlines()[1:-1]), original[f'{prefix}-jwt-public-key'].decode())
        self.assertEqual(self.ensure().returncode, 0)
        self.assertEqual({x.name: x.read_bytes() for x in store.iterdir()}, original)

    def test_running_core_never_gets_new_keys(self):
        store = self.fake_vault(core_exists=True)
        (store / 'mentra-jwt-public-key').write_text('original-public')
        result = self.ensure()
        self.assertEqual(result.returncode, 1)
        self.assertIn('never replaces the keys of a running deployment', result.stderr)
        self.assertEqual([x.name for x in store.iterdir()], ['mentra-jwt-public-key'])

    def test_failed_core_lookup_never_reads_as_no_core(self):
        store = self.fake_vault(core_exists='error')
        (store / 'mentra-jwt-public-key').write_text('original-public')
        result = self.ensure()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('AuthorizationFailed', result.stderr)
        self.assertEqual((store / 'mentra-jwt-public-key').read_text(), 'original-public')
        self.assertEqual(len(list(store.iterdir())), 1)

    def test_other_key_vault_errors_are_shown_without_waiting(self):
        self.fake_vault()
        self.executable('az', '''import sys
print('ERROR: (Forbidden) Client address is not authorized. Inner error: {"code":"ForbiddenByFirewall"}',file=sys.stderr);sys.exit(1)
''')
        result = self.ensure()
        self.assertEqual(result.returncode, 1)
        self.assertIn('ForbiddenByFirewall', result.stderr)
        self.assertNotIn('can take a few minutes', result.stderr)

    def test_interrupted_first_run_writes_one_matching_set(self):
        store = self.fake_vault()
        (store / 'mentra-jwt-public-key').write_text('from-an-interrupted-run')
        self.assertEqual(self.ensure().returncode, 0)
        self.assertNotEqual((store / 'mentra-jwt-public-key').read_text(), 'from-an-interrupted-run')
        self.assertEqual(len(list(store.iterdir())), 8)

    def import_with(self, fake):
        self.env.update(HELPER_TEST_DIRECTORY=str(self.path), MENTRA_ACR_DNS_RETRY_SECONDS='0', TMPDIR=str(self.path))
        self.executable('az', 'import json,os,sys\nfrom pathlib import Path\np=Path(os.environ["HELPER_TEST_DIRECTORY"]);a=sys.argv[1:]\n'
                        'with (p/"calls").open("a") as f:f.write(json.dumps(a)+"\\n")\n' + fake)
        result = subprocess.run(['bash', str(ROOT / 'scripts/import-runtime-image.sh'), 'testregistry',
                                 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64, 'release-1'],
                                env=self.env, text=True, capture_output=True)
        calls = [json.loads(line) for line in (self.path / 'calls').read_text().splitlines()]
        return result, calls

    def test_a_new_registry_is_imported_into_without_resolving_its_address(self):
        result, calls = self.import_with('if a[:2]==["acr","import"]:pass\nelse:print("ERROR: Could not connect to the registry login server",file=sys.stderr);sys.exit(1)\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'testregistry.azurecr.io/mentra-cloud-enterprise@sha256:' + 'a' * 64)
        self.assertEqual([c[:2] for c in calls], [['acr', 'import']])
        self.assertFalse(list(self.path.glob('mentra-acr-errors.*')))

    def test_a_rerun_checks_the_existing_tag_and_waits_for_the_address(self):
        for digest, code in (('sha256:' + 'a' * 64, 0), ('sha256:' + 'b' * 64, 1)):
            with self.subTest(digest=digest):
                (self.path / 'calls').unlink(missing_ok=True)
                (self.path / 'lookups').unlink(missing_ok=True)
                fake = ('if a[:2]==["acr","import"]:print("ERROR: (Conflict) Tag mentra-cloud-enterprise:release-1 already exists in target registry.",file=sys.stderr);sys.exit(1)\n'
                        'elif a[:3]==["acr","repository","show"]:\n'
                        ' n=p/"lookups";k=int(n.read_text()) if n.exists() else 0;n.write_text(str(k+1))\n'
                        ' if k<2:print("ERROR: Could not connect to the registry login server",file=sys.stderr);sys.exit(1)\n'
                        f' print("{digest}")\nelse:sys.exit(9)\n')
                result, calls = self.import_with(fake)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual((self.path / 'lookups').read_text(), '3')
                if code:
                    self.assertIn('already points to another digest', result.stderr)

    def test_image_import_stops_on_other_registry_errors(self):
        self.env.update(HELPER_TEST_DIRECTORY=str(self.path), MENTRA_ACR_DNS_RETRY_SECONDS='0', TMPDIR=str(self.path))
        self.executable('az', '''import sys
print('ERROR: (AuthorizationFailed) no access', file=sys.stderr); sys.exit(1)
''')
        result = subprocess.run(['bash', str(ROOT / 'scripts/import-runtime-image.sh'), 'testregistry',
                                 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64, 'release-1'],
                                env=self.env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('AuthorizationFailed', result.stderr)

    def fake_deploy(self, group_exists=True):
        # deploy.sh against a recording az stand-in.
        import base64
        claims = base64.urlsafe_b64encode(json.dumps({'oid': 'abcdef12-1234-1234-1234-abcdef123456', 'idtyp': 'user'}).encode()).decode().rstrip('=')
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        config.update(sourceImage='ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a' * 64,
                      tenantId='11111111-1111-1111-1111-111111111111', coreApiClientId='11111111-1111-1111-1111-111111111112',
                      mobileClientId='11111111-1111-1111-1111-111111111113')
        (self.path / 'config.json').write_text(json.dumps(config))
        self.env.update(HELPER_TEST_DIRECTORY=str(self.path), TOKEN='header.' + claims + '.signature',
                        GROUP_EXISTS='true' if group_exists else 'false')
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
with (p/'calls').open('a') as f:f.write(json.dumps(a)+'\\n')
if a[:2]==['account','show']:pass
elif a[:2]==['group','exists']:print(os.environ['GROUP_EXISTS'])
elif a[:2]==['group','create']:pass
elif a[:3]==['deployment','group','create']:print('Succeeded')
elif a[:2]==['account','get-access-token']:print(os.environ['TOKEN'])
elif a[:3]==['deployment','group','what-if']:
 if 'access.bicep' in a[a.index('--template-file')+1] and os.environ.get('ACCESS_ERROR'):
  print('ERROR: '+os.environ['ACCESS_ERROR'],file=sys.stderr);sys.exit(1)
 if '@' in ' '.join(a): (p/'main-parameters.json').write_text(Path(a[a.index('--parameters')+1][1:]).read_text())
 print(json.dumps({'status':'Succeeded','changes':[{'changeType':'Create','resourceId':'/subscriptions/s/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv'}]}))
else:sys.exit(9)
''')

    def deploy(self, *flags):
        result = subprocess.run(['bash', str(ROOT / 'scripts/deploy.sh'), *flags, str(self.path / 'config.json')],
                                env=self.env, capture_output=True, text=True)
        calls = [json.loads(line) for line in (self.path / 'calls').read_text().splitlines()]
        return result, calls

    def test_what_if_needs_the_resource_group(self):
        self.fake_deploy(group_exists=False)
        result, calls = self.deploy('--what-if')
        self.assertEqual(result.returncode, 1)
        self.assertIn('az group create --name rg-acme-mentra', result.stderr)
        self.assertFalse(any(c[:3] == ['deployment', 'group', 'what-if'] for c in calls))

    def test_access_preview_is_empty_only_before_the_secrets_exist(self):
        self.fake_deploy()
        self.env['ACCESS_ERROR'] = '(ParentResourceNotFound) The parent vault was not found.'
        result, _ = self.deploy('--what-if')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(json.loads(result.stdout)['access'])
        self.env['ACCESS_ERROR'] = '(AuthorizationFailed) The client does not have authorization.'
        result, _ = self.deploy('--what-if')
        self.assertEqual(result.returncode, 1)
        self.assertIn('AuthorizationFailed', result.stderr)

    def test_bootstrap_only_runs_just_the_ownership_template(self):
        self.fake_deploy()
        result, calls = self.deploy('--bootstrap-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        created = [c for c in calls if c[:3] == ['deployment', 'group', 'create']]
        # The ownership template, then the network: Atlas's private connection string needs its endpoint.
        self.assertEqual([c[c.index('--template-file') + 1].rsplit('/', 1)[-1] for c in created], ['bootstrap.bicep', 'network.bicep'])
        self.assertIn('operatorPrincipalId=abcdef12-1234-1234-1234-abcdef123456', created[0])
        self.assertIn('virtualNetworkName=vnet-acme-mentra', created[1])
        self.assertFalse(any(c[:2] in (['keyvault', 'secret'], ['acr', 'import']) for c in calls))

    def test_what_if_previews_both_templates_with_the_callers_identity(self):
        self.fake_deploy()
        result, calls = self.deploy('--what-if')
        self.assertEqual(result.returncode, 0, result.stderr)
        preview = json.loads(result.stdout)
        self.assertEqual(set(preview), {'bootstrap', 'network', 'access', 'main'})
        bootstrap = next(c for c in calls if c[:3] == ['deployment', 'group', 'what-if'] and 'bootstrap' in c[c.index('--template-file') + 1])
        self.assertIn('operatorPrincipalId=abcdef12-1234-1234-1234-abcdef123456', bootstrap)
        self.assertIn('keyVaultName=kvacmementra', bootstrap)
        access = next(c for c in calls if c[:3] == ['deployment', 'group', 'what-if'] and 'access' in c[c.index('--template-file') + 1])
        self.assertIn('adminPortalSignIn=false', access)
        self.assertFalse(any(c[:3] in (['deployment', 'group', 'create'], ['acr', 'import']) for c in calls))
        parameters = json.loads((self.path / 'main-parameters.json').read_text())['parameters']
        self.assertEqual(parameters['cloudImage']['value'], 'acmementraregistry.azurecr.io/mentra-cloud-enterprise@sha256:' + 'a' * 64)

    def test_custom_hostname_added_before_certificate_without_resetting_existing_binding(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        block = source.split('WORKSPACE_HOSTNAME="', 1)[1].split('# Provider validation', 1)[0]
        block = 'WORKSPACE_HOSTNAME="' + block
        self.assertLess(source.index(block), source.index('az deployment group validate'))
        self.env['HELPER_TEST_DIRECTORY'] = str(self.path)
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
if a[:2]==['containerapp','list']: print('[{\"name\":\"ca-test\"}]')
elif a[:3]==['containerapp','hostname','list']: print((p/'hostnames.json').read_text())
elif a[:3]==['containerapp','hostname','add']:
 assert a[a.index('--hostname')+1]=='mentra.example.com'
 (p/'added').touch()
else: sys.exit(9)
''')
        (self.path/'config.json').write_text(json.dumps(dict(workspaceHostname='mentra.example.com',runtimeName='ca-test')))
        for hostnames, expected in (([], True), ([dict(name='mentra.example.com',bindingType='SniEnabled')], False)):
            (self.path/'hostnames.json').write_text(json.dumps(hostnames))
            (self.path/'added').unlink(missing_ok=True)
            script = 'set -euo pipefail\nCONFIG="$1"\nRESOURCE_GROUP=rg-test\n' + block
            r = subprocess.run(['bash','-c',script,'test',str(self.path/'config.json')], env=self.env, text=True,capture_output=True)
            self.assertEqual(r.returncode,0,r.stderr)
            self.assertEqual((self.path/'added').exists(),expected)

    def test_grants_on_credentials_no_longer_used_are_revoked(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        block = source[source.index('# Revoke grants on credentials'):source.index('# End of Graph grant cleanup.')]
        self.assertGreater(source.index(block), source.index('did not become ready'))
        vault = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv'
        grants = [dict(id='old', principalId='runtime', scope=vault + '/secrets/teams-graph-certificate-aaaa'),
                  dict(id='current', principalId='runtime', scope=vault.lower() + '/secrets/teams-graph-certificate-BBBB'),
                  dict(id='old-secret', principalId='runtime', scope=vault + '/secrets/teams-graph-client-secret-bbbb'),
                  dict(id='receipts', principalId='runtime', scope=vault + '/secrets/teams-meeting-receipt-key'),
                  dict(id='portal-secret', principalId='core', scope=vault + '/secrets/entra-browser-client-secret'),
                  dict(id='portal-certificate', principalId='core', scope=vault + '/secrets/entra-core-certificate'),
                  dict(id='someone', principalId='operator', scope=vault + '/secrets/teams-graph-certificate-aaaa'),
                  dict(id='pepper', principalId='runtime', scope=vault + '/secrets/refresh-token-pepper')]
        (self.path / 'grants.json').write_text(json.dumps(grants))
        self.env.update(HELPER_TEST_DIRECTORY=str(self.path), FAKE_VAULT_ID=vault)
        self.executable('az', '''import json,os,sys
from pathlib import Path
p=Path(os.environ['HELPER_TEST_DIRECTORY']);a=sys.argv[1:]
if a[:2]==['identity','show']:print({'id-rt':'runtime','id-core':'core'}[a[a.index('--name')+1]])
elif a[:2]==['keyvault','show']:print(os.environ['FAKE_VAULT_ID'])
elif a[:3]==['role','assignment','list']:
 who=a[a.index('--assignee-object-id')+1]
 print(json.dumps([g for g in json.loads((p/'grants.json').read_text()) if g['principalId']==who]))
elif a[:3]==['role','assignment','delete']:
 if os.environ.get('DELETE_FAILS'):print('ERROR: (AuthorizationFailed) no',file=sys.stderr);sys.exit(1)
 (p/'deleted').write_text(json.dumps(a[a.index('--ids')+1:a.index('--output')]))
else:sys.exit(9)
''')
        prelude = 'set -euo pipefail\nRUNTIME_IDENTITY=id-rt\nCORE_IDENTITY=id-core\nRESOURCE_GROUP=rg\nKEY_VAULT=kv\n'
        # A deletion that fails stops the rollout: no app may keep the old access.
        self.env['DELETE_FAILS'] = '1'
        script = prelude + f'ERRORS={self.path / "errors"}\nTEAMS_CLIENT_ID=bbbb\n' + block
        result = subprocess.run(['bash', '-c', script], env=self.env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('still has access to a credential it no longer uses', result.stderr)
        del self.env['DELETE_FAILS']
        for current, expected in (('bbbb', ['old', 'old-secret', 'portal-secret']),
                                  ('', ['old', 'current', 'old-secret', 'portal-secret'])):
            (self.path / 'deleted').unlink(missing_ok=True)
            script = prelude + f'ERRORS={self.path / "errors"}\nTEAMS_CLIENT_ID={current}\n' + block
            result = subprocess.run(['bash', '-c', script], env=self.env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads((self.path / 'deleted').read_text()), expected)

    def deploy_block(self, start, end, fake, prelude=''):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        block = source[source.index(start):source.index(end)]
        self.env['HELPER_TEST_DIRECTORY'] = str(self.path)
        self.executable('az', 'import json,os,sys\nfrom pathlib import Path\np=Path(os.environ["HELPER_TEST_DIRECTORY"]);a=sys.argv[1:]\n'
                        'with (p/"calls").open("a") as f:f.write(json.dumps(a)+"\\n")\n' + fake)
        script = ('set -euo pipefail\nprogress() { :; }\nwait_for_deployment() { :; }\n'
                  f'ERRORS={self.path / "errors"}\nRESOURCE_GROUP=rg-acme\nKEY_VAULT=kvacme\nDEPLOYMENT_NAME=mentra-private\n'
                  f'TEMPLATE_DIR={ROOT}\nPARAMETERS={self.path / "p.json"}\nOPERATOR_ID=op\n'
                  'MENTRA_KEYVAULT_RETRY_SECONDS=0\n' + prelude + block)
        result = subprocess.run(['bash', '-c', script], env=self.env, text=True, capture_output=True)
        calls = [json.loads(line) for line in (self.path / 'calls').read_text().splitlines()] if (self.path / 'calls').exists() else []
        return result, calls

    def test_a_vault_deleted_with_this_deployment_is_recovered(self):
        for owner, recovered in (('/subscriptions/s/resourceGroups/RG-ACME/providers/Microsoft.KeyVault/vaults/kvacme', True),
                                 ('/subscriptions/s/resourceGroups/rg-other/providers/Microsoft.KeyVault/vaults/kvacme', False)):
            with self.subTest(owner=owner):
                (self.path / 'calls').unlink(missing_ok=True)
                fake = (f'if a[:2]==["keyvault","show"]:sys.exit(3)\n'
                        f'elif a[:2]==["keyvault","show-deleted"]:print({owner!r})\n'
                        'elif a[:2]==["keyvault","recover"]:pass\nelse:sys.exit(9)\n')
                result, calls = self.deploy_block('# A vault deleted together', '# Someone may have granted', fake)
                self.assertEqual(result.returncode == 0, recovered, result.stderr)
                self.assertEqual(any(c[:2] == ['keyvault', 'recover'] for c in calls), recovered)
                if not recovered:
                    self.assertIn('stays reserved', result.stderr)

    def test_main_deployment_retries_only_while_key_vault_access_applies(self):
        fake = ('n=p/"tries";k=int(n.read_text()) if n.exists() else 0;n.write_text(str(k+1))\n'
                'if a[:3]==["deployment","group","create"]:\n'
                ' if k<int(os.environ["FAILURES"]):print("ERROR: "+os.environ["FAILURE"],file=sys.stderr);sys.exit(1)\n'
                ' print("Succeeded")\nelse:sys.exit(9)\n')
        cases = ((2, 'Unable to get value using Managed identity /x for secret refresh-token-pepper', 0, 3),
                 (1, 'InvalidTemplate: something else', 1, 1))
        for failures, failure, code, tries in cases:
            with self.subTest(failure=failure):
                for name in ('calls', 'tries'):
                    (self.path / name).unlink(missing_ok=True)
                self.env.update(FAILURES=str(failures), FAILURE=failure)
                result, calls = self.deploy_block('# New Key Vault access can take up to 10 minutes',
                                                  'progress "Waiting for the services', fake)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(len(calls), tries)

    def test_fleet_runs_the_portal_and_mfm_in_the_stack_with_their_own_secrets(self):
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        parameters = self.parameters(config)
        self.assertIs(parameters['fleet']['value'], False)
        self.assertNotIn('portalName', parameters)
        portal = 'acr.azurecr.io/mentra-portal@sha256:' + 'b' * 64
        fleet = 'acr.azurecr.io/mentra-fleet@sha256:' + 'c' * 64
        on = dict(config, fleet=True, portalName='ca-acme-portal', fleetName='ca-acme-fleet', fleetWorkerName='ca-acme-fleet-wk',
                  coreAdminEmailDomains='acme.example')
        parameters = self.parameters(on, portal, fleet)
        self.assertEqual({k: parameters[k]['value'] for k in ('fleet', 'portalImage', 'fleetImage', 'portalName', 'fleetName',
                                                              'fleetWorkerName', 'portalIdentityName', 'fleetIdentityName',
                                                              'coreAdminEmailDomains')},
                         {'fleet': True, 'portalImage': portal, 'fleetImage': fleet, 'portalName': 'ca-acme-portal',
                          'fleetName': 'ca-acme-fleet', 'fleetWorkerName': 'ca-acme-fleet-wk', 'portalIdentityName': 'id-portal',
                          'fleetIdentityName': 'id-fleet', 'coreAdminEmailDomains': 'acme.example'})
        template = (ROOT / 'main.bicep').read_text()
        core = template[template.index("resource core '"):template.index("resource runtime '")]
        portal_app = template[template.index("resource portal '"):template.index('var fleetSecrets')]
        mfm = template[template.index('var fleetSecrets'):template.index('output workspaceOrigin')]
        # Core forwards to this stack's own MFM, which only apps in the environment reach.
        self.assertIn("var fleetOrigin = 'https://${fleetName}.internal.${environment.properties.defaultDomain}'", template)
        for line in ("{ name: 'CLOUD_CORE_FLEET_URL', value: fleetOrigin }",
                     "{ name: 'CLOUD_CORE_ENABLED_FEATURES', value: 'fleet.managed' }",
                     "{ name: 'CLOUD_CORE_FLEET_SECRET', secretRef: 'fleet-forwarding-secret' }",
                     "{ name: 'CLOUD_CORE_SERVICE_SECRETS', secretRef: 'core-service-secrets' }",
                     "{ name: 'CLOUD_CORE_ENTERPRISE_PORTAL_URL', value: portalOrigin }"):
            self.assertIn(line, core)
        self.assertEqual(mfm.count('external: false'), 1)
        worker = mfm[mfm.index("resource fleetWorker '"):]
        self.assertNotIn('ingress', worker)
        # Its heartbeat check over HTTP, as Container Apps has no command probes.
        self.assertIn("{ name: 'MFM_WORKER_HEALTH_PORT', value: '3005' }", worker)
        self.assertIn("type: 'Liveness', httpGet: { path: '/healthz', port: 3005 }", worker)
        # Mentra Portal reads no secret; MFM reads only its own database and its side of the shared secrets.
        self.assertNotIn('secrets', portal_app)
        self.assertIn("{ name: 'CORE_URL', value: coreOrigin }", portal_app)
        # Its own custom hostname, with its own managed certificate, which Core's portal URL follows.
        self.assertEqual(parameters['portalHostname']['value'], '')
        self.assertEqual(parameters['portalCertificateName']['value'], 'ca-acme-portal-hostname')
        self.assertEqual(self.parameters(dict(on, portalHostname='portal.acme.example'), portal, fleet)['portalHostname']['value'],
                         'portal.acme.example')
        self.assertIn("certificateId: portalCertificate.id", portal_app)
        self.assertIn("var portalOrigin = 'https://${empty(portalHostname) ?", template)
        self.assertNotIn('coreIdentity', mfm + portal_app)
        self.assertEqual(sorted(re.findall(r"secrets/([a-z-]+)'", mfm)),
                         ['fleet-forwarding-secrets', 'fleet-mongo-url', 'fleet-service-secret'])
        self.assertNotIn("secrets/mongo-url'", mfm)
        access = (ROOT / 'access.bicep').read_text()
        self.assertIn("var fleetSecrets = fleet ? ['fleet-mongo-url', 'fleet-forwarding-secrets', 'fleet-service-secret'] : []", access)
        self.assertIn('scope: fleetSecret[i]', access)
        bootstrap = (ROOT / 'bootstrap.bicep').read_text()
        self.assertIn('var identityNames = [coreIdentityName, runtimeIdentityName, portalIdentityName, fleetIdentityName]', bootstrap)
        # The archive: on by default, in a keyless storage account, MFM's identity alone on its one container.
        self.assertIs(parameters['fleetArchive']['value'], True)
        self.assertIs(self.parameters(dict(on, fleetArchive=False), portal, fleet)['fleetArchive']['value'], False)
        self.assertIn('param fleetArchive bool = true', template)
        self.assertIn("{ name: 'MFM_ARCHIVE_AZURE_CLIENT_ID', value: fleetIdentity.properties.clientId }", mfm)
        self.assertIn('fleet && fleetArchive ? [', mfm)
        self.assertNotIn('S3', mfm)
        self.assertIn('allowSharedKeyAccess: false', bootstrap)
        archive_access = bootstrap[bootstrap.index("resource fleetArchiveAccess '"):]
        self.assertIn('scope: fleetArchiveContainer', archive_access)
        self.assertIn('principalId: identities[3].properties.principalId', archive_access)
        self.assertIn("'ba92f5b4-2d11-453d-a403-e96b0029c9fe'", bootstrap)

    def test_fleet_secrets_are_created_together_once(self):
        script = (ROOT / 'scripts/ensure-vault-secrets.sh').read_text()
        self.env['HELPER_TEST_DIRECTORY'] = str(self.path)
        self.executable('openssl', 'import sys\nprint("r" * 44)\n')
        self.executable('az', 'import json,os,sys\nfrom pathlib import Path\np=Path(os.environ["HELPER_TEST_DIRECTORY"]);a=sys.argv[1:]\n'
                        'if a[:3]==["keyvault","secret","list"]:print(json.dumps(json.loads(os.environ["PRESENT"])))\n'
                        'elif a[:3]==["keyvault","secret","set"]:\n'
                        ' n=a[a.index("--name")+1];(p/"set").mkdir(exist_ok=True);(p/"set"/n).write_text(Path(a[a.index("--file")+1]).read_text())\n'
                        'else:sys.exit(9)\n')
        present = ['refresh-token-pepper', 'mentra-jwt-public-key', 'miniapp-jwt-public-key', 'mentra-jwt-private-key',
                   'miniapp-jwt-private-key', 'oidc-cookie-keys', 'oidc-admin-portal-client-secret', 'teams-meeting-receipt-key']
        self.env['PRESENT'] = json.dumps(present)
        result = subprocess.run(['bash', '-c', script, 'ensure', '--fleet', 'kvacme', 'rg', 'ca-core'], env=self.env, text=True,
                                capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        made = {path.name: path.read_text() for path in (self.path / 'set').iterdir()}
        self.assertEqual(set(made), {'oidc-workspace-portal-client-secret', 'fleet-forwarding-secret', 'fleet-forwarding-secrets',
                                     'fleet-service-secret', 'core-service-secrets'})
        self.assertEqual(json.loads(made['fleet-forwarding-secrets']), [made['fleet-forwarding-secret']])
        self.assertEqual(json.loads(made['core-service-secrets']), {'fleet': [made['fleet-service-secret']]})
        self.assertNotEqual(made['fleet-forwarding-secret'], '')
        # Without --fleet nothing of Fleet's is made; with only some of them present, nothing is replaced.
        for extra, flags, code in (([], [], 0), (['fleet-service-secret'], ['--fleet'], 1)):
            with self.subTest(extra=extra, flags=flags):
                for path in (self.path / 'set').iterdir():
                    path.unlink()
                self.env['PRESENT'] = json.dumps(present + ['oidc-workspace-portal-client-secret'] + extra)
                result = subprocess.run(['bash', '-c', script, 'ensure', *flags, 'kvacme', 'rg', 'ca-core'], env=self.env,
                                        text=True, capture_output=True)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(list((self.path / 'set').iterdir()), [])

    def test_source_mirror_validation_rejects_boolean_and_nonregistry_values(self):
        source = (ROOT / 'scripts/deploy.sh').read_text()
        expression = source.split("jq -e '\n", 1)[1].split("\n' \"$CONFIG\"", 1)[0]
        config = json.loads((ROOT / 'deployment.config.example.json').read_text())
        config['sourceImage'] = 'ghcr.io/mentra-community/mentra-cloud@sha256:' + 'a'*64
        for key in ('tenantId','coreApiClientId','mobileClientId'):
            config[key] = '11111111-1111-1111-1111-111111111111'
        for value, expected in ((None,True),('',True),('approved.azurecr.io/cloud',True),(False,False),(0,False),('other.example/cloud',False)):
            config['sourceRegistryMirror'] = value
            r = subprocess.run(['jq','-e',expression],input=json.dumps(config),capture_output=True,text=True)
            self.assertEqual(r.returncode==0,expected,r.stderr)


if __name__ == '__main__':
    unittest.main()
