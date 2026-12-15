/**
 * window.mentra — WebView-side bridge to the per-miniapp background JSContext.
 *
 * Injected into every UI WebView via `injectedJavaScriptBeforeContentLoaded`
 * (iOS) or `injectedJavaScriptObject` + a bundler-emitted inline `<script>`
 * (Android, where the `BeforeContentLoaded` prop is documented unreliable
 * per react-native-webview issues #1099 / #1609).
 *
 * The shim installs itself in the WebView's top document only. Android runs
 * the injected script in every frame of a page as well; a frame is not the
 * miniapp's page, gets no bridge and tells the host nothing.
 *
 * The shim:
 *   - Buffers `mentra.send(channel, payload)` calls until `mentra.ready()`
 *     fires + the host acks the channel is open. WebView-side BUFFERS (the
 *     WebView is the short-lived side and shouldn't drop user input).
 *   - Installs `window.__mentra.recv(envelope)` for the host to push
 *     background → WebView messages via `webview.injectJavaScript(...)`.
 *   - Posts `{type:'page_started'}` (`MENTRA_UI_PAGE_STARTED`) as it is
 *     installed, ahead of everything else the document posts: what an
 *     earlier document in the same WebView told the host about itself, such
 *     as the controls it declared for the host to draw, is over. The
 *     WebView's own load events don't say that: Android reports a load start
 *     for every navigation inside a page.
 *   - Installs `window.__mentra.post(message)` for the Miniapp SDK's page
 *     code to tell the host itself (not the background) something, such as
 *     those controls. It shares the queue below, so the host hears it after
 *     `page_started` and in the order the page posted.
 *   - Posts `{type:'page_loaded'}` on the window `load` event when it was
 *     installed before any of the page's scripts, so the host can tell a
 *     page that never called `mentra.ready()` from one the shim reached
 *     too late. `window.__mentra.repeatPageLoaded()` posts it again for a
 *     document that has: the host asks after a load start
 *     (`MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT`), which may be a navigation
 *     inside this document or the start of a new one.
 *   - Sends `__heartbeat__` every 5s; host considers the WebView gone
 *     after 15s of silence.
 *   - Maintains monotonic seq numbers; the host's per-WebView dedup window
 *     drops replays during reconnect.
 *
 * This file exports a `buildMentraUiShim()` function returning the JS
 * source as a string. The host's MentraUIRouter wraps it inside the
 * existing WebView setup so a single bundler-time string emission covers
 * both platforms.
 *
 * IMPORTANT: the shim runs in the WebView's bare ECMAScript scope before
 * the miniapp's bundle. It must not import anything; the source is one
 * IIFE. The only injected dependencies are
 * `window.ReactNativeWebView.postMessage` (provided by react-native-webview)
 * and (on Android) `window.ReactNativeWebView.injectedObjectJson()`
 * (provided when the host sets `injectedJavaScriptObject`).
 */

/**
 * The `type` of the shim's first message from each new document. A host that keeps anything a page told it about
 * itself drops it here.
 */
export const MENTRA_UI_PAGE_STARTED = "page_started"

/**
 * For the host to run in the page when the WebView reports a load start. That
 * is a new document on iOS; on Android it is also every navigation inside a
 * page, whose document stays. A document whose shim announced `page_loaded`
 * announces it again; a new document, or one with no shim, says nothing.
 */
export const MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT =
  "window.__mentra&&window.__mentra.repeatPageLoaded&&window.__mentra.repeatPageLoaded();true;"

export interface MentraUiShimOptions {
  packageName: string
  /** @deprecated No longer used — heartbeat removed since WebViews are foreground-only. */
  heartbeatIntervalMs?: number
}

export function buildMentraUiShim(options: MentraUiShimOptions): string {
  const packageNameJson = JSON.stringify(options.packageName)
  // The IIFE assembles a typed `mentra` global plus an internal
  // `__mentra` for host inbound calls. Quoted strings are JSON-safe so
  // direct injection inside another JS literal also works.
  return `
(function () {
  if (typeof window === 'undefined') return;
  // The bridge is the WebView's top document's: the miniapp's page. Android
  // runs a document-start script in every frame of the page too (iOS only in
  // the main frame); a frame gets no window.mentra and tells the host nothing.
  try { if (window.top && window.top !== window.self) return; } catch (_) { return; }
  if (window.mentra && window.__mentra) return;
  var packageName = ${packageNameJson};
  // Resolve window.ReactNativeWebView.postMessage LAZILY, not once at shim-eval.
  // On Android the shim is injected as a WebViewCompat document-start script
  // (so it beats the page bundle and the ready handshake can't be raced — see
  // the react-native-webview patch). But the order in which that document-start
  // script runs vs. the WebMessageListener that installs
  // window.ReactNativeWebView is not contractually fixed on Android the way it
  // is on iOS (postMessageScript is registered before atStartScript there). If
  // we captured rnPost once and the bridge object wasn't installed yet, every
  // postMessage — including {type:'ready'} — would be silently dropped and the
  // splash would hang forever. Resolving per-call picks up the bridge once it
  // exists, and postEnvelope holds anything posted before then (see wireQueue).
  function getRnPost() {
    try {
      return window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function'
        ? window.ReactNativeWebView.postMessage.bind(window.ReactNativeWebView)
        : null;
    } catch (e) { return null; }
  }

  // Outbound seq number — purely a log-correlation aid (the host's
  // router doesn't dedup anymore since reconnect can't happen: one
  // WebView, foreground-only, destroyed on close → fresh shim on
  // next open).
  var outboundSeq = 1;
  var ready = false;
  var channelHandlers = Object.create(null);
  var openHandlers = [];
  var closeHandlers = [];
  // Queued mentra.send calls before mentra.ready() acks. FIFO drained
  // on ack. Buffered so user input (button taps, etc.) isn't dropped
  // when the WebView mounts faster than the host expects.
  var outboundQueue = [];
  // Inbound payloads that arrived before any mentra.on subscriber was
  // registered for the channel. The background side fires
  // session.ui.onOpen handlers as soon as the WebView posts {type:'ready'},
  // and on a fast bridge the resulting ui.send round-trips back before
  // React useEffects have had a chance to attach listeners. Without
  // buffering, the very first snapshot (the one a controller pushes from
  // its ui.onOpen handler to hydrate the fresh UI) is silently dropped.
  //
  // Drain policy: the queue for a channel is flushed into the FIRST
  // mentra.on(channel, ...) subscriber, then discarded. Subsequent
  // sends with no listener fall back to the old drop-on-floor behaviour
  // — we don't want a re-subscribe to replay stale state.
  //
  // Cap: 32 entries per channel, oldest dropped on overflow. Bounds the
  // memory cost when a controller pushes to a channel that no UI page
  // ever subscribes to.
  var pendingByChannel = Object.create(null);
  var PENDING_CAP_PER_CHANNEL = 32;

  // Envelopes posted before window.ReactNativeWebView exists, in order. They
  // go out ahead of the next envelope posted once it does — at the latest the
  // page_loaded announcement — so a ready() that ran early is never lost.
  // Bounded for a page whose bridge never appears; the newest envelopes are
  // the ones dropped, so an early ready() always survives.
  var wireQueue = [];
  var WIRE_QUEUE_CAP = 256;

  function postEnvelope(envelope) {
    var rnPost = getRnPost();
    if (!rnPost) {
      if (wireQueue.length < WIRE_QUEUE_CAP) wireQueue.push(envelope);
      return;
    }
    while (wireQueue.length > 0) {
      try { rnPost(JSON.stringify(wireQueue.shift())); } catch (_) {}
    }
    try { rnPost(JSON.stringify(envelope)); } catch (_) {}
  }

  // A new document: first on the wire, so the host forgets what the last one
  // in this WebView told it before it hears anything from this one. A shim
  // that arrives after the page's scripts says so too; the page found no
  // window.MentraOS before it and told the host nothing.
  postEnvelope({ type: ${JSON.stringify(MENTRA_UI_PAGE_STARTED)} });

  // For the Miniapp SDK's page code: a message for the host itself, in order
  // with everything else this document posts.
  function postToHost(message) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    postEnvelope(message);
  }

  function send(channel, payload) {
    var seq = outboundSeq++;
    var envelope = { type: 'msg', seq: seq, channel: String(channel), payload: payload };
    if (!ready) {
      outboundQueue.push(envelope);
      return;
    }
    postEnvelope(envelope);
  }

  function flushQueue() {
    while (outboundQueue.length > 0) {
      postEnvelope(outboundQueue.shift());
    }
  }

  // NOTE: console.* tap lives in miniappGlobals.ts (injected alongside
  // this shim for every UI WebView, two-layer or single-bundle). That
  // shim posts {payload:{type:"dev_log", ...}} envelopes which
  // LocalMiniappRuntime forwards to the dev sidecar tagged source:"ui".
  // We don't re-wrap here to avoid double-delivery.

  function on(channel, cb) {
    if (typeof cb !== 'function') return function () {};
    var list = channelHandlers[channel];
    var firstSubscriber = !list || list.length === 0;
    if (!list) { list = []; channelHandlers[channel] = list; }
    list.push(cb);
    // Drain any payloads buffered before this channel had a listener.
    // Only fired on the first subscriber for the channel — a later
    // re-subscribe (after an unsubscribe) does NOT replay history.
    if (firstSubscriber) {
      var pending = pendingByChannel[channel];
      if (pending) {
        delete pendingByChannel[channel];
        for (var i = 0; i < pending.length; i++) {
          try { cb(pending[i]); } catch (e) {}
        }
      }
    }
    return function () {
      var idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  // ── RPC ─────────────────────────────────────────────────────────────
  // Outbound RPC: every mentra.request() generates a request id, sends a
  // 'msg' envelope tagged with requestId, and stashes a one-shot resolver
  // keyed on the id. The background-side reply is a recv('msg') with the
  // same channel + requestId; we route it directly to the resolver.
  //
  // Cancellation: caller's AbortSignal triggers a 'cancel' envelope to
  // background and rejects the local promise with a DOM-standard
  // AbortError. The background side's UI_CANCEL handler aborts the
  // handler's ctx.signal and drops the reply.
  var rpcCounter = 0;
  var rpcInflight = Object.create(null);

  function makeRequestId() {
    rpcCounter += 1;
    return 'r' + rpcCounter + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function MentraRpcError(message, code, stage, transport) {
    var e = new Error(message);
    e.name = 'MentraRpcError';
    if (code) {
      try { e.cause = {code: code}; } catch (_) { /* old runtimes */ }
      e.code = code;
    }
    // Diagnostic fields ride as own props so a miniapp can show exactly which
    // pipeline stage and transport failed, not just a message string.
    if (stage) e.stage = stage;
    if (transport) e.transport = transport;
    return e;
  }

  function MentraRpcTimeoutError(message) {
    var e = new Error(message || 'RPC timed out');
    e.name = 'MentraRpcTimeoutError';
    return e;
  }

  function MentraAbortError() {
    var e;
    try { e = new DOMException('aborted', 'AbortError'); } catch (_) {
      e = new Error('aborted');
      e.name = 'AbortError';
    }
    return e;
  }

  function request(channel, payload, options) {
    var opts = options || {};
    var signal = opts.signal;
    var timeoutMs = typeof opts.timeout === 'number' ? opts.timeout : null;
    var id = makeRequestId();

    return new Promise(function (resolve, reject) {
      var done = false;
      var timeoutHandle = null;
      var abortListener = null;

      function cleanup() {
        if (done) return;
        done = true;
        delete rpcInflight[id];
        if (timeoutHandle != null) { clearTimeout(timeoutHandle); timeoutHandle = null; }
        if (signal && abortListener) {
          try { signal.removeEventListener('abort', abortListener); } catch (_) {}
        }
      }

      function settle(envelope) {
        if (done) return;
        cleanup();
        if (envelope && envelope.ok === true) {
          resolve(envelope.result);
        } else if (envelope && envelope.ok === false) {
          reject(MentraRpcError(envelope.error && envelope.error.message || 'RPC failed', envelope.error && envelope.error.code, envelope.error && envelope.error.stage, envelope.error && envelope.error.transport));
        } else {
          reject(MentraRpcError('malformed RPC reply'));
        }
      }

      rpcInflight[id] = settle;

      if (signal) {
        if (signal.aborted) {
          cleanup();
          reject(MentraAbortError());
          return;
        }
        abortListener = function () {
          if (done) return;
          cleanup();
          postEnvelope({type: 'cancel', requestId: id});
          reject(MentraAbortError());
        };
        try { signal.addEventListener('abort', abortListener); } catch (_) {}
      }

      if (timeoutMs != null) {
        timeoutHandle = setTimeout(function () {
          if (done) return;
          cleanup();
          postEnvelope({type: 'cancel', requestId: id});
          reject(MentraRpcTimeoutError());
        }, timeoutMs);
      }

      var envelope = {type: 'msg', seq: outboundSeq++, channel: String(channel), payload: payload, requestId: id};
      if (!ready) {
        outboundQueue.push(envelope);
        return;
      }
      postEnvelope(envelope);
    });
  }

  function onOpen(cb) {
    if (typeof cb !== 'function') return function () {};
    openHandlers.push(cb);
    if (ready) {
      try { cb(); } catch (e) {}
    }
    return function () {
      var idx = openHandlers.indexOf(cb);
      if (idx >= 0) openHandlers.splice(idx, 1);
    };
  }

  function onClose(cb) {
    if (typeof cb !== 'function') return function () {};
    closeHandlers.push(cb);
    return function () {
      var idx = closeHandlers.indexOf(cb);
      if (idx >= 0) closeHandlers.splice(idx, 1);
    };
  }

  function readyFn() {
    if (ready) return;
    ready = true;
    postEnvelope({ type: 'ready' });
    flushQueue();
    for (var i = 0; i < openHandlers.length; i++) {
      try { openHandlers[i](); } catch (e) {}
    }
  }

  function fireChannel(channel, payload) {
    var list = channelHandlers[channel];
    if (!list || list.length === 0) {
      // No subscriber yet — stash for the first mentra.on(channel, ...).
      // Bounded FIFO: drop the oldest when capped so a stuck channel
      // can't grow unbounded.
      var q = pendingByChannel[channel];
      if (!q) { q = []; pendingByChannel[channel] = q; }
      q.push(payload);
      if (q.length > PENDING_CAP_PER_CHANNEL) q.shift();
      return;
    }
    for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) {}
    }
  }

  function recv(envelope) {
    if (!envelope || typeof envelope !== 'object') return;
    var type = envelope.type;
    if (type === 'background_restart') {
      // The host lists only dispatched background calls. Host-owned RPCs and
      // pre-ready queued input survive; arbitrary mutations are never replayed.
      var ids = Array.isArray(envelope.requestIds) ? envelope.requestIds : [];
      var rejected = 0;
      for (var r = 0; r < ids.length; r++) {
        if (!rpcInflight[ids[r]]) continue;
        rpcInflight[ids[r]]({ok: false, error: {
          code: 'BACKGROUND_RESTARTED',
          message: 'Miniapp background restarted; request outcome is unknown and was not replayed'
        }});
        rejected++;
      }
      console.warn('[mentra-ui] background restarted; interrupted requests=' + rejected);
      return;
    }
    if (type === 'msg' && typeof envelope.channel === 'string') {
      // RPC frames carry a requestId; broadcast frames don't. Treat them
      // as disjoint — never fall through from RPC to broadcast. An orphan
      // RPC reply (caller already aborted/timed out) is silently dropped.
      if (typeof envelope.requestId === 'string') {
        var settle = rpcInflight[envelope.requestId];
        if (settle) settle(envelope.payload);
        return;
      }
      fireChannel(envelope.channel, envelope.payload);
      return;
    }
    if (type === 'open') {
      for (var j = 0; j < openHandlers.length; j++) {
        try { openHandlers[j](); } catch (e) {}
      }
      return;
    }
    if (type === 'close') {
      for (var k = 0; k < closeHandlers.length; k++) {
        try { closeHandlers[k](); } catch (e) {}
      }
      return;
    }
    if (type === 'cancel' && typeof envelope.requestId === 'string') {
      // Background-side cancel (reserved; currently unused). If we had a
      // future bidirectional RPC this would abort an in-flight UI handler.
      return;
    }
    if (type === 'ack') {
      return;
    }
  }

  // Tell the host the page finished loading with this bridge in place before
  // any of its scripts ran. If ready() still hasn't come, the page never
  // called it: reloading cannot fix that, so the host reports it instead of
  // retrying. A shim that arrives after the page's scripts (Android's
  // onPageStarted fallback losing its race) stays silent: the bundle may
  // already have failed without window.mentra, and a reload can recover it.
  var doc = window.document;
  var installedBeforePageScripts = !!(doc && doc.scripts && doc.scripts.length === 0);
  var pageLoadedAnnounced = false;
  function announcePageLoaded() {
    pageLoadedAnnounced = true;
    postEnvelope({ type: 'page_loaded' });
  }
  function repeatPageLoaded() {
    if (pageLoadedAnnounced) postEnvelope({ type: 'page_loaded' });
  }
  if (installedBeforePageScripts && typeof window.addEventListener === 'function') {
    window.addEventListener('load', announcePageLoaded, { once: true });
  }

  window.mentra = {
    send: send,
    on: on,
    request: request,
    onOpen: onOpen,
    onClose: onClose,
    ready: readyFn,
    /** @internal — packageName for diagnostic logs only. */
    _packageName: packageName,
  };
  window.__mentra = { recv: recv, post: postToHost, repeatPageLoaded: repeatPageLoaded };
})();
`.trim()
}
