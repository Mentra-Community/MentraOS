// Note: these enum string values must stay in sync with @mentra/engine and
// @mentra/miniapp. We cannot depend on them here because this lightweight CLI package
// is intentionally dependency-minimal (so `bunx @mentra/miniapp-cli` starts
// fast). Mirror string lists manually; failing validations point authors at
// the allowed values directly.
//
// Sources of truth:
//   - AppPermissionType: mobile/modules/engine/src/types/applet.ts
//   - HardwareType:      mobile/modules/miniapp/src/hardware.ts
//   - HardwareRequirementLevel: same
//   - AppletPermission shape: {type, required?, description?}
//   - HardwareRequirement shape: {type, level, description?}

import { createRequire } from 'node:module';
import { join } from 'path';

export const ALLOWED_PERMISSIONS = [
  'MICROPHONE',
  // The glasses camera. For this phone's own camera — which a miniapp needs when it publishes
  // video from the phone rather than capturing it on the glasses — declare PHONE_CAMERA.
  'CAMERA',
  'PHONE_CAMERA',
  'CALENDAR',
  'CONTACTS',
  'PROFILE',
  'LOCATION',
  'BACKGROUND_LOCATION',
  'READ_NOTIFICATIONS',
  'POST_NOTIFICATIONS',
] as const;

export type AllowedPermission = (typeof ALLOWED_PERMISSIONS)[number];

export const ALLOWED_HARDWARE_TYPES = [
  'CAMERA',
  'DISPLAY',
  'MICROPHONE',
  'SPEAKER',
  'IMU',
  'BUTTON',
  'LIGHT',
  'WIFI',
  // EXIST is injected by the phone at runtime (every miniapp needs glasses
  // present). Do not allow authors to declare it — keep the surface minimal.
] as const;

export type AllowedHardwareType = (typeof ALLOWED_HARDWARE_TYPES)[number];

export const ALLOWED_HARDWARE_LEVELS = ['REQUIRED', 'OPTIONAL'] as const;

export type AllowedHardwareLevel = (typeof ALLOWED_HARDWARE_LEVELS)[number];

export interface ManifestPermission {
  type: AllowedPermission;
  required?: boolean;
  description?: string;
}

export interface ManifestHardwareRequirement {
  type: AllowedHardwareType;
  level: AllowedHardwareLevel;
  description?: string;
}

export interface ManifestEntry {
  /** Path to the background bundle entry, relative to the project root.
   * Required for two-layer bundles. */
  background: string;
  /** Path to the UI HTML entry. Optional — pure-background miniapps
   * don't include a WebView. */
  ui?: string;
}

// Action parameter types — the MCP-compatible subset. "number" (not
// "integer") since the runtime is JavaScript; arrays of primitives allowed.
export const ALLOWED_ACTION_PARAM_TYPES = ['string', 'number', 'boolean', 'array'] as const;
export type AllowedActionParamType = (typeof ALLOWED_ACTION_PARAM_TYPES)[number];

export interface ManifestActionParameter {
  type: AllowedActionParamType;
  description?: string;
  enum?: Array<string | number | boolean>;
  /** For type: "array" — the primitive item type. */
  items?: { type: 'string' | 'number' | 'boolean' };
}

/** JSON-Schema input descriptor for an action. Maps to an MCP tool inputSchema. */
export interface ManifestActionParameters {
  type: 'object';
  properties?: Record<string, ManifestActionParameter>;
  required?: string[];
}

/**
 * A declared action this miniapp exposes for other (system) miniapps to invoke
 * via session.actions. Shape maps 1:1 onto an MCP tool.
 */
export interface ManifestAction {
  /** Unique-within-app id, ^[a-z][a-z0-9_]*$, ≤64 chars. */
  id: string;
  /** AI-facing contract — when to use the action. Required, non-empty. */
  description: string;
  parameters?: ManifestActionParameters;
  /** JSON-Schema descriptor for the structured value returned by the handler. */
  outputSchema?: Record<string, unknown>;
  /**
   * Runtime lifecycle after a headless invocation. `persistent` starts normal,
   * user-visible miniapp activity; `transient` keeps the wake invisible and
   * tears it down after the invocation settles. Defaults to `persistent`.
   */
  lifecycle?: 'persistent' | 'transient';
  /** Restrict an internal action to direct host invocation. Defaults to `system`. */
  audience?: 'system' | 'host';
  /**
   * A path on the miniapp's `backendUrl` that serves the action. Core posts the arguments to it as JSON, as the
   * person, and expects `{result}` or `{error: {code, message}}`. Only an action with a route is reachable
   * through the Mentra MCP; an action without one runs on the phone only.
   */
  route?: string;
  /** What the call needs: `read`, or `write` for anything that creates, changes, deletes or sends. Defaults to `write`. */
  access?: 'read' | 'write';
  /** The least workspace role that is shown the tool. Without it, everyone who has the miniapp is. */
  role?: ManifestActionRole;
}

/** Workspace roles, least first. */
export const ACTION_ROLES = ['member', 'developer', 'admin', 'owner'] as const;
export type ManifestActionRole = (typeof ACTION_ROLES)[number];

export interface MiniappManifestV1 {
  packageName: string;
  version: string;
  name: string;
  description?: string;
  icon?: string;
  port?: number;
  permissions?: ManifestPermission[];
  hardwareRequirements: ManifestHardwareRequirement[];
  /**
   * The lowest Mentra App release that runs this bundle. `pack` and `dev` write the release line of the
   * @mentra/miniapp it builds with (`3.5.0` for SDK 3.5.x), unless this names a higher one.
   */
  minHostVersion?: string;
  /** Two-layer bundle entry points. */
  entry?: ManifestEntry;
  /** Miniapp shape — defaults to "standard" (background + on-demand UI). */
  type?: "standard" | "background";
  /** Actions other (system) miniapps can invoke via session.actions. */
  actions?: ManifestAction[];
  /**
   * Managed settings: what a deployment or a workspace admin may set, read with session.configuration. Each entry has
   * a key, a type (string, url, number, boolean, icon, choice, file, form, or list of records of those), who may set it (`setBy`,
   * deployment only by default), and an optional shipped `default`. The Mentra App checks values against it.
   */
  configuration?: unknown[];
}

const CONFIGURATION_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const CONFIGURATION_FIELD_TYPES = ['string', 'url', 'number', 'boolean', 'icon', 'choice', 'file', 'form'];
const CONFIGURATION_SETTERS = ['deployment', 'workspace', 'person'];

/** The shape of `configuration`; the Mentra App checks values and defaults in full (@mentra/cloud-protocol). */
function validateConfiguration(configuration: unknown, errors: string[]): void {
  if (!Array.isArray(configuration)) {
    errors.push('configuration must be an array of settings');
    return;
  }
  const keys = new Set<string>();
  const checkField = (field: unknown, at: string, list: boolean) => {
    if (typeof field !== 'object' || field === null) return void errors.push(`${at} must be an object`);
    const f = field as Record<string, unknown>;
    if (typeof f.key !== 'string' || !CONFIGURATION_KEY_RE.test(f.key)) errors.push(`${at}.key must match ${CONFIGURATION_KEY_RE}`);
    const types = list ? [...CONFIGURATION_FIELD_TYPES, 'list'] : CONFIGURATION_FIELD_TYPES;
    if (typeof f.type !== 'string' || !types.includes(f.type)) errors.push(`${at}.type must be one of ${types.join(', ')}`);
    if (f.type === 'choice' && (!Array.isArray(f.options) || (f.options.length === 0 && f.optionsFrom === undefined))) {
      errors.push(`${at}.options must list the choices (none when optionsFrom gives them)`);
    }
    if (f.process !== undefined && (f.type !== 'form' || typeof f.process !== 'string' || !f.process.startsWith('/'))) {
      errors.push(`${at}.process is a form's path on the miniapp's backendUrl, starting with /`);
    }
    if (f.type === 'list') {
      if (!Array.isArray(f.fields) || f.fields.length === 0) errors.push(`${at}.fields must list the fields of an item`);
      else f.fields.forEach((inner, j) => checkField(inner, `${at}.fields[${j}]`, false));
    }
  };
  configuration.forEach((entry, i) => {
    const at = `configuration[${i}]`;
    checkField(entry, at, true);
    const e = (entry ?? {}) as Record<string, unknown>;
    if (typeof e.key === 'string') {
      if (keys.has(e.key)) errors.push(`${at}.key ${e.key} is declared twice`);
      keys.add(e.key);
    }
    if (e.setBy !== undefined && (!Array.isArray(e.setBy) || e.setBy.some((s) => !CONFIGURATION_SETTERS.includes(s as string)))) {
      errors.push(`${at}.setBy must list some of ${CONFIGURATION_SETTERS.join(', ')}`);
    }
  });
}

const ACTION_ID_RE = /^[a-z][a-z0-9_]*$/;
/** An action's backend route: an absolute path of plain segments, no query, fragment, `..` or `//`. */
const ACTION_ROUTE_RE = /^(\/[A-Za-z0-9._~-]+)+\/?$/;
const ACTION_ROUTE_MAX_LENGTH = 200;

/** Whether `route` is a path an action may name on its backend. */
export function isActionRoute(route: unknown): route is string {
  return (
    typeof route === 'string' &&
    route.length <= ACTION_ROUTE_MAX_LENGTH &&
    ACTION_ROUTE_RE.test(route) &&
    !route.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

function validateActionParameters(parameters: unknown, actionIndex: number, errors: string[]): void {
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) {
    errors.push(`actions[${actionIndex}].parameters must be a JSON-Schema object with "type": "object"`);
    return;
  }
  const p = parameters as Record<string, unknown>;
  if (p.type !== 'object') {
    errors.push(`actions[${actionIndex}].parameters.type must be "object"`);
  }
  if (p.properties !== undefined) {
    if (typeof p.properties !== 'object' || p.properties === null || Array.isArray(p.properties)) {
      errors.push(`actions[${actionIndex}].parameters.properties must be an object`);
    } else {
      for (const [key, prop] of Object.entries(p.properties as Record<string, unknown>)) {
        if (typeof prop !== 'object' || prop === null) {
          errors.push(`actions[${actionIndex}].parameters.properties.${key} must be an object`);
          continue;
        }
        const pr = prop as Record<string, unknown>;
        if (typeof pr.type !== 'string' || !(ALLOWED_ACTION_PARAM_TYPES as readonly string[]).includes(pr.type)) {
          errors.push(
            `actions[${actionIndex}].parameters.properties.${key}.type must be one of: ${ALLOWED_ACTION_PARAM_TYPES.join(', ')} (use "number", not "integer")`,
          );
        }
        if (pr.type === 'array') {
          const items = pr.items as Record<string, unknown> | undefined;
          const itemType = items?.type;
          if (typeof itemType !== 'string' || !['string', 'number', 'boolean'].includes(itemType)) {
            errors.push(
              `actions[${actionIndex}].parameters.properties.${key}.items.type must be "string" | "number" | "boolean" for an array param`,
            );
          }
        }
        if (pr.description !== undefined && typeof pr.description !== 'string') {
          errors.push(`actions[${actionIndex}].parameters.properties.${key}.description must be a string if set`);
        }
        if (pr.enum !== undefined && !Array.isArray(pr.enum)) {
          errors.push(`actions[${actionIndex}].parameters.properties.${key}.enum must be an array if set`);
        }
      }
    }
  }
  if (p.required !== undefined && (!Array.isArray(p.required) || !p.required.every((x) => typeof x === 'string'))) {
    errors.push(`actions[${actionIndex}].parameters.required must be an array of strings if set`);
  }
}

export function validateManifest(manifest: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (typeof manifest !== 'object' || manifest === null) {
    return { valid: false, errors: ['Manifest must be a JSON object'] };
  }

  const m = manifest as Record<string, unknown>;

  if (typeof m.packageName !== 'string' || !m.packageName) {
    errors.push('packageName must be a non-empty string');
  }

  if (typeof m.version !== 'string' || !m.version) {
    errors.push('version must be a non-empty string');
  }

  if (typeof m.name !== 'string' || !m.name) {
    errors.push('name must be a non-empty string');
  }

  // permissions — optional array of {type, required?, description?}
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) {
      errors.push('permissions must be an array of {type, required?, description?} objects');
    } else {
      m.permissions.forEach((perm, i) => {
        if (typeof perm !== 'object' || perm === null) {
          errors.push(
            `permissions[${i}] must be an object like {"type": "MICROPHONE"}. Got: ${JSON.stringify(perm)}`,
          );
          return;
        }
        const p = perm as Record<string, unknown>;
        if (typeof p.type !== 'string') {
          errors.push(`permissions[${i}].type must be a string`);
          return;
        }
        if (!(ALLOWED_PERMISSIONS as readonly string[]).includes(p.type)) {
          errors.push(
            `permissions[${i}].type: unknown permission "${p.type}". Allowed: ${ALLOWED_PERMISSIONS.join(', ')}`,
          );
        }
        if (p.required !== undefined && typeof p.required !== 'boolean') {
          errors.push(`permissions[${i}].required must be a boolean if set`);
        }
        if (p.description !== undefined && typeof p.description !== 'string') {
          errors.push(`permissions[${i}].description must be a string if set`);
        }
      });
    }
  }

  // hardwareRequirements — REQUIRED, array of {type, level, description?}
  if (m.hardwareRequirements === undefined) {
    errors.push(
      'hardwareRequirements is required. Example: [{"type": "DISPLAY", "level": "REQUIRED"}]. ' +
        `Allowed types: ${ALLOWED_HARDWARE_TYPES.join(', ')}. ` +
        `Levels: ${ALLOWED_HARDWARE_LEVELS.join(', ')}.`,
    );
  } else if (!Array.isArray(m.hardwareRequirements)) {
    errors.push('hardwareRequirements must be an array of {type, level, description?} objects');
  } else {
    m.hardwareRequirements.forEach((req, i) => {
      if (typeof req !== 'object' || req === null) {
        errors.push(
          `hardwareRequirements[${i}] must be an object like {"type": "DISPLAY", "level": "REQUIRED"}. Got: ${JSON.stringify(req)}`,
        );
        return;
      }
      const r = req as Record<string, unknown>;
      if (typeof r.type !== 'string') {
        errors.push(`hardwareRequirements[${i}].type must be a string`);
      } else if (!(ALLOWED_HARDWARE_TYPES as readonly string[]).includes(r.type)) {
        errors.push(
          `hardwareRequirements[${i}].type: unknown hardware "${r.type}". Allowed: ${ALLOWED_HARDWARE_TYPES.join(', ')}`,
        );
      }
      if (typeof r.level !== 'string') {
        errors.push(`hardwareRequirements[${i}].level must be a string`);
      } else if (!(ALLOWED_HARDWARE_LEVELS as readonly string[]).includes(r.level)) {
        errors.push(
          `hardwareRequirements[${i}].level: unknown level "${r.level}". Allowed: ${ALLOWED_HARDWARE_LEVELS.join(', ')}`,
        );
      }
      if (r.description !== undefined && typeof r.description !== 'string') {
        errors.push(`hardwareRequirements[${i}].description must be a string if set`);
      }
    });
  }

  // Optional minHostVersion (a semver-coercible string such as "3.5" or "3.5.0").
  if (m.minHostVersion !== undefined && (typeof m.minHostVersion !== 'string' || !m.minHostVersion)) {
    errors.push('minHostVersion must be a non-empty string when set');
  }

  // Optional entry object. When set, entry.background is required.
  if (m.entry !== undefined) {
    if (typeof m.entry !== 'object' || m.entry === null || Array.isArray(m.entry)) {
      errors.push('entry must be an object like {"background": "background/index.js", "ui": "ui/index.html"}');
    } else {
      const e = m.entry as Record<string, unknown>;
      if (typeof e.background !== 'string' || !e.background) {
        errors.push('entry.background is required and must be a non-empty string path');
      }
      if (e.ui !== undefined && (typeof e.ui !== 'string' || !e.ui)) {
        errors.push('entry.ui must be a non-empty string path when set');
      }
    }
  }

  if (m.type !== undefined) {
    if (m.type !== 'standard' && m.type !== 'background') {
      errors.push('type must be "standard" or "background" when set');
    }
  }

  // actions — optional array of {id, description, parameters?}. The MCP-shaped
  // capability surface other (system) miniapps invoke via session.actions.
  if (m.actions !== undefined) {
    if (!Array.isArray(m.actions)) {
      errors.push('actions must be an array of {id, description, parameters?} objects');
    } else {
      const seenIds = new Set<string>();
      m.actions.forEach((action, i) => {
        if (typeof action !== 'object' || action === null) {
          errors.push(`actions[${i}] must be an object like {"id": "add_todo", "description": "..."}`);
          return;
        }
        const a = action as Record<string, unknown>;
        if (typeof a.id !== 'string' || !ACTION_ID_RE.test(a.id)) {
          errors.push(
            `actions[${i}].id must match ^[a-z][a-z0-9_]*$ (lowercase, start with a letter). Got: ${JSON.stringify(a.id)}`,
          );
        } else if (a.id.length > 64) {
          errors.push(`actions[${i}].id must be 64 characters or fewer`);
        } else if (seenIds.has(a.id)) {
          errors.push(`actions[${i}].id "${a.id}" is duplicated — action ids must be unique within a miniapp`);
        } else {
          seenIds.add(a.id);
        }
        if (typeof a.description !== 'string' || !a.description.trim()) {
          errors.push(
            `actions[${i}].description is required and must be a non-empty string (it's the AI-facing contract — say when to use the action)`,
          );
        }
        if (a.parameters !== undefined) {
          validateActionParameters(a.parameters, i, errors);
        }
        if (
          a.outputSchema !== undefined &&
          (typeof a.outputSchema !== 'object' || a.outputSchema === null || Array.isArray(a.outputSchema))
        ) {
          errors.push(`actions[${i}].outputSchema must be a JSON-Schema object when set`);
        }
        if (a.lifecycle !== undefined && a.lifecycle !== 'persistent' && a.lifecycle !== 'transient') {
          errors.push(`actions[${i}].lifecycle must be "persistent" or "transient" when set`);
        }
        if (a.audience !== undefined && a.audience !== 'system' && a.audience !== 'host') {
          errors.push(`actions[${i}].audience must be "system" or "host" when set`);
        }
        if (a.route !== undefined && !isActionRoute(a.route)) {
          errors.push(
            `actions[${i}].route must be a path on the miniapp's backendUrl, such as "/mcp/get_notes": starting with /, at most ${ACTION_ROUTE_MAX_LENGTH} characters, with no query, "..", or "//"`,
          );
        }
        if (a.access !== undefined && a.access !== 'read' && a.access !== 'write') {
          errors.push(`actions[${i}].access must be "read" or "write" when set`);
        }
        if (a.role !== undefined && !(ACTION_ROLES as readonly unknown[]).includes(a.role)) {
          errors.push(`actions[${i}].role must be one of ${ACTION_ROLES.join(', ')} when set`);
        }
        if (a.route === undefined && (a.access !== undefined || a.role !== undefined)) {
          errors.push(`actions[${i}].access and role apply only to an action with a route`);
        }
      });
    }
  }

  if (m.configuration !== undefined) validateConfiguration(m.configuration, errors);

  return { valid: errors.length === 0, errors };
}

/** `major.minor.patch` of a version such as "3.5", "3.5.0" or "3.5.0-dev.12", or null when it has none. */
function versionParts(version: unknown): [number, number, number] | null {
  const match = typeof version === 'string' ? /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim()) : null;
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

/**
 * The manifest a build ships: `minHostVersion` at least the Mentra App release the project's @mentra/miniapp belongs
 * to. The SDK's version follows the app's release line, so SDK 3.5.x writes `3.5.0`: every build of a release line
 * says the same, and a rebuild never asks for a newer app. A higher `minHostVersion` set by hand is kept. Unchanged
 * when the project has no @mentra/miniapp.
 */
export function withHostVersion(manifest: Record<string, unknown>, cwd: string): Record<string, unknown> {
  let sdkVersion: unknown;
  try {
    sdkVersion = (createRequire(join(cwd, 'package.json'))('@mentra/miniapp/package.json') as { version?: unknown })
      .version;
  } catch {
    return manifest;
  }
  const sdk = versionParts(sdkVersion);
  if (!sdk) return manifest;
  const release = `${sdk[0]}.${sdk[1]}.0`;
  const declared = versionParts(manifest.minHostVersion);
  const higher =
    declared !== null &&
    (declared[0] !== sdk[0] ? declared[0] > sdk[0] : declared[1] !== sdk[1] ? declared[1] > sdk[1] : declared[2] > 0);
  if (higher || manifest.minHostVersion === release) return manifest;
  return { ...manifest, minHostVersion: release };
}

/** A configuration default the build fills from its environment: `"${NAME}"`, the whole string. */
const ENV_DEFAULT_RE = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

/** The variable the manifest's `backendUrl` configuration default names (`"${NAME}"`), or null. */
export function backendUrlVariable(manifest: Record<string, unknown>): string | null {
  if (!Array.isArray(manifest.configuration)) return null;
  const entry = manifest.configuration.find((item) => item?.key === 'backendUrl');
  return (typeof entry?.default === 'string' && ENV_DEFAULT_RE.exec(entry.default)?.[1]) || null;
}

/**
 * The manifest a build ships with each configuration `default` written as `"${NAME}"` filled from the build's
 * environment: a value only the build knows, like the backend a deployment's build talks to, shipped as the setting's
 * default so the miniapp and Mentra's servers read it as any value. Throws, naming the variable, when it isn't set.
 */
export function withEnvironmentDefaults(
  manifest: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  if (!Array.isArray(manifest.configuration)) return manifest;
  let filled = false;
  const configuration = manifest.configuration.map((entry) => {
    const name = typeof entry?.default === 'string' ? ENV_DEFAULT_RE.exec(entry.default)?.[1] : undefined;
    if (!name) return entry;
    const value = env[name]?.trim();
    if (!value) throw new Error(`configuration ${entry.key}'s default names ${name}, which isn't set`);
    filled = true;
    return { ...entry, default: value };
  });
  return filled ? { ...manifest, configuration } : manifest;
}
