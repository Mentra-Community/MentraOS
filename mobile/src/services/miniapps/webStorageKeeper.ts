/**
 * Every miniapp screen's `localStorage`, kept by the host so it lasts like a normal app's.
 *
 * Each miniapp's screen loads from its package's own origin (`miniapp://<packageName>` on iOS,
 * `https://<host>.miniapp.invalid` on Android). On iOS, WebKit's tracking prevention deletes an origin's
 * script-written storage when the origin had no user interaction in its last seven days of WebView use, at its next
 * pass, which runs soon after its network process starts; WKWebView has no public setting to stop it. So the engine
 * keeps a copy of each package's `localStorage` (every key, up to 5 MB) in the package's data partition, beside its
 * SDK storage (`miniappWebStorage.ts` in the engine, which also says what clears it). Every load of a screen gets a
 * keeper script, injected before the miniapp's own scripts, that writes each kept key the origin lost (never
 * overwriting one it has) and reports the keys it has that the copy lacks or holds differently (the origin's value
 * wins); or, when the origin holds another account's or workspace's copy, replaces the origin's storage with the
 * current one. It then reports every `setItem`, `removeItem` and `clear`, and, when the page is hidden, any value
 * written another way (`localStorage.x = ...`). Removals are only ever taken from `removeItem` and `clear`, never
 * inferred from a missing key, which may be WebKit's deletion.
 *
 * Only `localStorage` is kept: `sessionStorage` lasts for one WebView, and IndexedDB, Cache Storage and cookies are
 * not kept (on iOS WebKit may delete them).
 */

import {
  applyMiniappWebStorageOps,
  cloudClientService,
  markMiniappWebStorageLoaded,
  markMiniappWebStorageOriginUnknown,
  miniappWebStorageEntries,
  openMiniappWebStorage,
  resolveMiniappDataPartition,
  type MiniappWebStorageOp,
  type MiniappWebStorageSession,
} from "@mentra/engine-host-internal"

/** How long a screen waits for the signed-in account before it opens without the host's copy. */
export const WEB_STORAGE_PARTITION_WAIT_MS = 5000

const CHANGE_MESSAGE = "mentra_web_storage_changed"
/** Session storage marker of a WebView whose first document already restored. */
const SESSION_MARK = "mentra:web-storage-restored"
/** How long the keeper gathers the page's changes before it reports them. */
const REPORT_DELAY_MS = 100

/** What a screen's page reported: that its keeper ran in the WebView's first document, and its changes in order. */
export interface WebStorageReport {
  loaded: boolean
  ops: MiniappWebStorageOp[]
}

/** One screen's link to the host's copy: its origin, the nonce its reports carry, and the copy they go to. */
export interface WebStorageKeeper {
  packageName: string
  origin: string
  nonce: string
  session: MiniappWebStorageSession
}

export function newWebStorageNonce(): string {
  const bytes = new Uint8Array(16)
  const source = (globalThis as {crypto?: {getRandomValues?: (array: Uint8Array) => Uint8Array}}).crypto
  if (typeof source?.getRandomValues === "function") {
    source.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** JSON that is also safe inside an HTML `<script>` element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

/**
 * `postWhenBridged(message)` queues a JSON string for the WebView's bridge and
 * sends the queue in order once the bridge is there. Shared by the injected
 * page scripts; it refers to everything through `window` and captures the
 * timer when the script starts, before any page code runs.
 */
const BRIDGE_POSTER = `
  var later = window.setTimeout.bind(window);
  var outbox = [];
  var waiting = false;
  var waits = 0;
  function flushOutbox() {
    var bridge = window.ReactNativeWebView;
    if (!bridge || typeof bridge.postMessage !== "function") {
      if (!waiting && waits < 400) {
        waiting = true;
        waits++;
        later(function () { waiting = false; flushOutbox(); }, 50);
      }
      return;
    }
    while (outbox.length) {
      try { bridge.postMessage(outbox.shift()); } catch (e) {}
    }
  }
  function postWhenBridged(message) {
    outbox.push(message);
    flushOutbox();
  }`

function parseMessage(raw: string, type: string, nonce: string): Record<string, unknown> | null {
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return null
  }
  if (!message || typeof message !== "object") return null
  const record = message as Record<string, unknown>
  return record.type === type && record.nonce === nonce ? record : null
}

/**
 * The script injected at document start into every miniapp screen, before the miniapp's own scripts. In the top
 * frame of the screen's own origin only:
 *
 * - In the WebView's first document (`kept` is the copy as of when the WebView was set up, so a reload in the same
 *   WebView must not restore it again): in `replace` mode it clears the origin's `localStorage` first; then it writes
 *   each kept key the origin doesn't have, never overwriting one it has.
 * - It reports the keys the origin holds that the copy lacks or holds differently, then every `setItem`,
 *   `removeItem` and `clear` of `localStorage` (gathered for {@link REPORT_DELAY_MS}), and, when the page is hidden,
 *   values written without `setItem`. Session storage isn't reported. It leaves one marker in session storage.
 */
export function webStorageKeeperScript(keeper: WebStorageKeeper, kept: Record<string, string>): string {
  return `(function () {
  try {
    if (window.top !== window.self) return;
    if (window.location.origin !== ${scriptJson(keeper.origin)}) return;
  } catch (e) {
    return;
  }
  var NONCE = ${scriptJson(keeper.nonce)};
  var KEPT = JSON.parse(${scriptJson(JSON.stringify(kept))});
  var REPLACE = ${keeper.session.mode === "replace" ? "true" : "false"};
  var store;
  try { store = window.localStorage; } catch (e) { return; }
  if (!store) return;
  var proto = Object.getPrototypeOf(store);
  var getItem = proto.getItem, setItem = proto.setItem, removeItem = proto.removeItem, clear = proto.clear;
  var keyAt = proto.key;
  var lengthOf = Object.getOwnPropertyDescriptor(proto, "length");
  var own = Object.prototype.hasOwnProperty;
${BRIDGE_POSTER}
  var pending = [];
  var reportArmed = false;
  function send(loaded) {
    var message = {type: ${scriptJson(CHANGE_MESSAGE)}, nonce: NONCE, ops: pending};
    if (loaded) message.loaded = true;
    pending = [];
    postWhenBridged(JSON.stringify(message));
  }
  function reportNow() {
    if (pending.length) send(false);
  }
  function reportSoon() {
    if (reportArmed) return;
    reportArmed = true;
    later(function () { reportArmed = false; reportNow(); }, ${REPORT_DELAY_MS});
  }
  // Only the WebView's first document restores; session storage survives a reload in the same WebView.
  var firstDocument = true;
  var session = null;
  try {
    session = window.sessionStorage;
    if (session) {
      firstDocument = getItem.call(session, ${scriptJson(SESSION_MARK)}) === null;
      if (firstDocument) setItem.call(session, ${scriptJson(SESSION_MARK)}, "1");
    }
  } catch (e) {}
  // What the host's copy holds, as far as this page knows.
  var known = Object.create(null);
  var keptKeys = Object.keys(KEPT);
  for (var k = 0; k < keptKeys.length; k++) known[keptKeys[k]] = KEPT[keptKeys[k]];
  if (firstDocument) {
    // Another copy's data (another account's or workspace's) never reaches this page.
    if (REPLACE) { try { clear.call(store); } catch (e) {} }
    // What the host kept and this origin lost (WebKit may have deleted it).
    for (var r = 0; r < keptKeys.length; r++) {
      var name = keptKeys[r];
      var current = null;
      try { current = getItem.call(store, name); } catch (e) {}
      if (current === null) {
        try { setItem.call(store, name, KEPT[name]); } catch (e) {}
      }
    }
  }
  // What this origin has that the copy doesn't (the origin's value wins). Removals are never inferred.
  function takeOriginValues() {
    var count = 0;
    try { count = lengthOf && lengthOf.get ? lengthOf.get.call(store) : store.length; } catch (e) { return; }
    for (var i = 0; i < count; i++) {
      var key = null, value = null;
      try { key = keyAt.call(store, i); } catch (e) {}
      if (key === null || key === undefined) continue;
      try { value = getItem.call(store, key); } catch (e) {}
      if (value !== null && (!own.call(known, key) || known[key] !== value)) {
        known[key] = value;
        pending.push(["set", key, value]);
      }
    }
  }
  takeOriginValues();
  if (firstDocument) send(true);
  else reportNow();
  proto.setItem = function (name, value) {
    var result = setItem.apply(this, arguments);
    if (this === store) {
      var key = String(name);
      var stored = getItem.call(store, key);
      if (stored !== null) {
        known[key] = stored;
        pending.push(["set", key, stored]);
        reportSoon();
      }
    }
    return result;
  };
  proto.removeItem = function (name) {
    // The first-document marker stays, so the page's own session storage calls never re-arm the restore.
    if (session && this === session && String(name) === ${scriptJson(SESSION_MARK)}) return;
    var result = removeItem.apply(this, arguments);
    if (this === store) {
      var key = String(name);
      delete known[key];
      pending.push(["remove", key]);
      reportSoon();
    }
    return result;
  };
  proto.clear = function () {
    var result = clear.apply(this, arguments);
    if (session && this === session) {
      try { setItem.call(session, ${scriptJson(SESSION_MARK)}, "1"); } catch (e) {}
    }
    if (this === store) {
      known = Object.create(null);
      pending.push(["clear"]);
      reportSoon();
    }
    return result;
  };
  function onHidden() {
    takeOriginValues();
    reportNow();
  }
  try {
    window.addEventListener("pagehide", onHidden);
    var doc = window.document;
    if (doc) {
      doc.addEventListener("visibilitychange", function () {
        if (doc.visibilityState === "hidden") onHidden();
      });
    }
  } catch (e) {}
})();`
}

/**
 * The script a screen gets when no account is known: in the WebView's first document, in the top frame of the
 * screen's own origin, it empties `localStorage` before the miniapp's scripts run, so the page never sees data
 * whose owner the host can't tell (an earlier account's, which logout leaves in WebKit). The host's copies are
 * untouched. Nothing is reported.
 */
export function webStorageIsolationScript(origin: string): string {
  return `(function () {
  try {
    if (window.top !== window.self) return;
    if (window.location.origin !== ${scriptJson(origin)}) return;
    var session = window.sessionStorage;
    if (session) {
      if (session.getItem(${scriptJson(SESSION_MARK)}) !== null) return;
      session.setItem(${scriptJson(SESSION_MARK)}, "1");
    }
    window.localStorage.clear();
  } catch (e) {}
})();`
}

function parseOp(raw: unknown): MiniappWebStorageOp | null {
  if (!Array.isArray(raw)) return null
  if (raw[0] === "clear" && raw.length === 1) return ["clear"]
  if (raw[0] === "remove" && raw.length === 2 && typeof raw[1] === "string") return ["remove", raw[1]]
  if (raw[0] === "set" && raw.length === 3 && typeof raw[1] === "string" && typeof raw[2] === "string")
    return ["set", raw[1], raw[2]]
  return null
}

/** What this screen's page reported, or null for any other message (another screen's nonce included). */
export function parseWebStorageReport(raw: string, keeper: WebStorageKeeper): WebStorageReport | null {
  const message = parseMessage(raw, CHANGE_MESSAGE, keeper.nonce)
  if (!message) return null
  const ops: MiniappWebStorageOp[] = []
  if (Array.isArray(message.ops)) {
    for (const entry of message.ops) {
      const op = parseOp(entry)
      if (op) ops.push(op)
    }
  }
  return {loaded: message.loaded === true, ops}
}

/** Applies a screen's report to its package's copy. */
export function applyWebStorageReport(keeper: WebStorageKeeper, report: WebStorageReport): void {
  if (report.loaded) markMiniappWebStorageLoaded(keeper.session)
  applyMiniappWebStorageOps(keeper.session, report.ops)
}

/**
 * A screen whose keeper replaced its origin's storage reported its load: later documents in the same WebView get a
 * keeper that merges the copy as it is now, so a page that clears its session storage (the keeper's first-document
 * marker) and reloads never gets the replace again.
 */
export function webStorageKeeperAfterLoad(keeper: WebStorageKeeper): {keeper: WebStorageKeeper; script: string} {
  const next: WebStorageKeeper = {...keeper, session: {...keeper.session, mode: "merge"}}
  return {keeper: next, script: webStorageKeeperScript(next, miniappWebStorageEntries(keeper.session))}
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * The data partition `appId`'s screen keeps its copy in, and the name its data goes by there (its package's: a dev and
 * a local app share theirs), once the signed-in account is known; else null.
 */
export async function webStoragePartition(appId: string): Promise<{id: string; dataName: string} | null> {
  try {
    return resolveMiniappDataPartition(appId)
  } catch {
    // The account isn't known yet: wait for it, as SDK storage does, but not for long.
  }
  try {
    await withTimeout(cloudClientService.resolveMentraUserId(), WEB_STORAGE_PARTITION_WAIT_MS)
    return resolveMiniappDataPartition(appId)
  } catch (error) {
    console.warn(`WebStorage: ${appId}'s screen opens without the host's copy (no account yet)`, error)
    return null
  }
}

/**
 * Sets up a screen's link to its package's copy: the copy for its data partition, and the keeper script with the copy
 * as it is now.
 * Reuses `previous`'s nonce for the same copy and origin, so the page still showing keeps reporting. When no account
 * is known, there is no keeper, and the script empties the origin's `localStorage` before the page runs (see
 * {@link webStorageIsolationScript}); its next load with an account gets that account's copy.
 */
export async function openWebStorageKeeper(input: {
  packageName: string
  origin: string
  previous: WebStorageKeeper | null
  /** Throws when the launch was superseded. */
  checkpoint: () => void
}): Promise<{keeper: WebStorageKeeper | null; script: string}> {
  const {packageName, origin, previous} = input
  const partition = await webStoragePartition(packageName)
  input.checkpoint()
  if (!partition) {
    // Whose data the origin holds is unknown (another account's, after a logout), so the page starts empty and the
    // next load with an account replaces it with that account's copy.
    markMiniappWebStorageOriginUnknown(origin)
    return {keeper: null, script: webStorageIsolationScript(origin)}
  }
  const {id: partitionId, dataName} = partition
  const session = openMiniappWebStorage({packageName: dataName, origin, partitionId})
  const same =
    previous !== null &&
    previous.origin === origin &&
    previous.session.packageName === dataName &&
    previous.session.partitionId === partitionId &&
    previous.session.copyId === session.copyId
  const keeper: WebStorageKeeper = {packageName, origin, nonce: same ? previous.nonce : newWebStorageNonce(), session}
  return {keeper, script: webStorageKeeperScript(keeper, miniappWebStorageEntries(session))}
}
