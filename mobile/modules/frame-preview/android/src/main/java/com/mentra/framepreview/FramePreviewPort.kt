package com.mentra.framepreview

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.Collections
import java.util.WeakHashMap
import org.json.JSONObject

/**
 * Binary channel into the miniapp WebView on Android.
 *
 * Chromium can hand a page an `ArrayBuffer` directly through a `WebMessageListener` reply proxy,
 * which is why Android needs no socket: the bytes go straight from native to the page with no
 * JSON, no base64, and no trip through React Native's bridge.
 *
 * Two lifetimes are kept apart here, and conflating them is the bug this class exists to avoid:
 *
 *  - The **listener** belongs to the native `WebView` and is installed exactly once. It cannot
 *    be added to a document that has already loaded, so the first install may require one
 *    reload; re-binding later must not ask for another.
 *  - The **consumer** belongs to one document. A navigation or reload mints a new token, drops
 *    the old reply proxy, and revokes credit, so a page that is on its way out cannot keep
 *    receiving frames.
 */
class FramePreviewPort : PreviewFrameTransport {
  data class InstallResult(
    val supported: Boolean,
    /** Contract reason when unsupported: `webview_feature_missing`. */
    val unavailableReason: String?,
    /** The precise cause, for the native log only. */
    val detail: String?,
    val listenerInstalled: Boolean,
    val installReloadRequired: Boolean,
  )

  override var onAuthenticated: (() -> Unit)? = null
  override var onAck: ((Int, Int) -> Unit)? = null
  override var onFailure: ((String, String) -> Unit)? = null

  private val main = Handler(Looper.getMainLooper())

  @Volatile private var webView: WebView? = null

  @Volatile private var replyProxy: JavaScriptReplyProxy? = null

  @Volatile private var token: String = ""

  /**
   * The WebViews that carry the listener; UI thread only. Weak, so a destroyed WebView is let go.
   *
   * The listener is never removed: it lives and dies with its WebView. Removing it while a page in
   * that WebView is still talking to the port (its `hello` in flight, as it is just after a page
   * loads) leaves Chromium a queued message for a listener that is gone, and it crashes natively
   * on the main thread (SIGSEGV at 0x18 in libwebviewchromium) when miniapps are switched quickly.
   * A WebView that is no longer bound keeps it harmlessly: [listener] answers only [webView].
   */
  private val installedOn: MutableSet<WebView> = Collections.newSetFromMap(WeakHashMap())

  /**
   * Install the listener on [target] if it is not already there. Must be called on the UI thread.
   */
  fun install(target: WebView): InstallResult {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      return InstallResult(false, FEATURE_MISSING, "web_message_listener_unsupported", false, false)
    }
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
      // Without binary payloads the only alternative is base64 over the JSON bridge, which is
      // the thing this experiment exists to avoid. Report it rather than silently degrade.
      return InstallResult(false, FEATURE_MISSING, "web_message_array_buffer_unsupported", false, false)
    }
    if (target in installedOn) {
      webView = target
      return InstallResult(true, null, null, true, false)
    }

    return try {
      WebViewCompat.addWebMessageListener(target, PORT_NAME, setOf("*"), listener)
      installedOn.add(target)
      webView = target
      // A listener registered after the document loaded does not exist inside that document.
      // One reload fixes it; the set above stops this from repeating.
      InstallResult(true, null, null, true, needsInstallReload(target.url))
    } catch (error: Throwable) {
      Log.w(TAG, "addWebMessageListener failed", error)
      InstallResult(false, FEATURE_MISSING, "listener_install_failed", false, false)
    }
  }

  /**
   * A new document invalidates the old page's credential and its reply proxy. The listener stays.
   */
  override fun rotateToken(token: String) {
    this.token = token
    replyProxy = null
  }

  /**
   * Send one frame. False when there is no authenticated consumer for the current document.
   *
   * [onSendMeasured] receives how long the runnable waited in the main looper before it ran, and
   * how long `postMessage` then took. The wait is reported separately because it is not our cost
   * to claim or to hide: a long wait means the app's UI thread was busy with something else, and
   * that is exactly the interference the experiment is looking for.
   */
  override fun send(bytes: ByteArray, onSendMeasured: (queueWaitNs: Long, postNs: Long) -> Unit): Boolean {
    val proxy = replyProxy ?: return false
    // postMessage must run on the thread that owns the WebView. Packing already happened on the
    // worker; only this hop is on the UI thread, and it is timed because "does this block the
    // UI" is one of the questions the experiment has to answer.
    val postedAtNs = System.nanoTime()
    main.post {
      val started = System.nanoTime()
      try {
        proxy.postMessage(bytes)
      } catch (error: Throwable) {
        onFailure?.invoke("send_failed", error.javaClass.simpleName)
      }
      onSendMeasured(started - postedAtNs, System.nanoTime() - started)
    }
    return true
  }

  fun isAuthenticated(): Boolean = replyProxy != null

  /** Forget the consumer as if its page had gone away. The listener and token stay. */
  override fun dropConsumer() {
    replyProxy = null
  }

  /** Unbind: forget the WebView and its consumer. The listener stays on the WebView ([installedOn]). */
  override fun destroy() {
    replyProxy = null
    token = ""
    webView = null
  }

  private val listener = WebViewCompat.WebMessageListener {
      view: WebView,
      message: WebMessageCompat,
      _: Uri,
      isMainFrame: Boolean,
      proxy: JavaScriptReplyProxy,
    ->
    // Origin is not the check. A `file://` page reports origin "null", and an iframe can claim a
    // plausible one, so identity of the WebView plus the per-document token is what decides.
    if (!isMainFrame || view !== webView) return@WebMessageListener
    val text = message.data ?: return@WebMessageListener
    handle(text, proxy)
  }

  private fun handle(text: String, proxy: JavaScriptReplyProxy) {
    val json = try {
      JSONObject(text)
    } catch (error: Throwable) {
      return
    }
    when (json.optString("t")) {
      "hello" -> {
        val supplied = json.optString("token")
        if (token.isEmpty() || supplied != token) {
          // The reason only; the token itself never reaches a log.
          onFailure?.invoke("auth_failed", if (token.isEmpty()) "no_document" else "token_mismatch")
          return
        }
        replyProxy = proxy
        onAuthenticated?.invoke()
      }
      "ack" -> onAck?.invoke(json.optInt("gen", -1), json.optInt("seq", -1))
    }
  }

  companion object {
    private const val TAG = "FRAME-PREVIEW"

    /** Injected into the page as `window.MentraFramePreviewPort`. */
    const val PORT_NAME = "MentraFramePreviewPort"

    const val FEATURE_MISSING = "webview_feature_missing"

    /**
     * Whether a page is already loaded in a WebView showing [url]. A WebView whose source the host
     * is still holding shows `about:blank`, and the page that loads next gets the listener; any
     * other URL is a real document without it. The host reloads on this answer alone, so it must
     * not guess from its own bookkeeping whether the page had loaded.
     */
    fun needsInstallReload(url: String?): Boolean = url != null && url != "about:blank"
  }
}

/**
 * The binary channel the session sends frames over. [FramePreviewPort] on Android; tests supply a
 * fake so the pipeline runs on the JVM.
 */
interface PreviewFrameTransport {
  var onAuthenticated: (() -> Unit)?
  var onAck: ((Int, Int) -> Unit)?

  /** `(reason, detail)`: `auth_failed` or `send_failed`. Never carries a token. */
  var onFailure: ((String, String) -> Unit)?

  /** A new document: drop the old consumer and accept only [token] from now on. */
  fun rotateToken(token: String)

  /** Queue one frame. False when no consumer is authenticated for the current document. */
  fun send(bytes: ByteArray, onSendMeasured: (queueWaitNs: Long, postNs: Long) -> Unit): Boolean

  fun dropConsumer()

  fun destroy()
}
