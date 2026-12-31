package io.axeos.closedwebview

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.os.SystemClock
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeProvider
import android.webkit.ClientCertRequest
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.net.http.SslError
import androidx.coordinatorlayout.widget.CoordinatorLayout
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.bottomsheet.BottomSheetBehavior
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream

/** All a page is made of. Nothing else is ever answered. */
class ClosedPage : Record {
  @Field val html: String = ""
  @Field val css: String = ""
  @Field val script: String = ""
  /** Runs first, in the page and in every frame it makes. */
  @Field val before: String = ""
  @Field val csp: String = ""
}

/** An address that cannot exist (RFC 2606): the page has one, and nobody answers at it. */
private const val ORIGIN = "https://widget.invalid"
/** The first message, which carries the page's port. */
private const val PORT = "__axe_widget_port__"

/** More messages than this in a row, or a longer one, and the page is stopped. They refill by RATE a second. */
private const val BURST = 600.0
private const val RATE = 100.0
private const val LONGEST = 256 * 1024

/**
 * A page of somebody else's code, closed off: it has only what the app gives
 * it, and no way out but short messages to the app. Every limit is held here
 * and not in the page. It is made for one page and is gone with it.
 */
@SuppressLint("ViewConstructor", "SetJavaScriptEnabled")
class ClosedWebView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onMessage by EventDispatcher<Map<String, Any>>()
  private val onTap by EventDispatcher<Map<String, Any>>()
  private val onClosed by EventDispatcher<Map<String, Any>>()
  private val onDrawn by EventDispatcher<Unit>()
  private val onHeight by EventDispatcher<Map<String, Any>>()

  private var web: Page? = null
  private var page: ClosedPage? = null
  private var port: WebMessagePort? = null
  /** The page itself is answered once: a second time it would be a reload, without its host. */
  @Volatile private var served = false
  private var paused = false
  private var left = BURST
  private var leftAt = SystemClock.uptimeMillis()

  fun show(next: ClosedPage) {
    if (page != null) return
    page = next
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return stop("too_old")
    val view = try {
      Page(context)
    } catch (_: Exception) {
      // No web view on this phone, or it is being updated.
      return stop("too_old")
    }
    web = view
    WebViewCompat.addDocumentStartJavaScript(view, next.before, setOf("*"))
    addView(view, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    if (paused) view.onPause()
    view.loadUrl("$ORIGIN/")
    look(view)
  }

  /**
   * Says once that the page is on the screen. Its text is there before its
   * pixels, so these are looked at themselves: something is drawn when they
   * are not all of one colour.
   */
  private fun look(view: Page) {
    if (web !== view) return
    if (paused || !isAttachedToWindow || !view.hasDrawn()) {
      postDelayed({ look(view) }, 100)
      return
    }
    // What is there now is in the next frame.
    view.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
      override fun onComplete(id: Long) {
        view.invalidate()
        view.postOnAnimation {
          view.postOnAnimation {
            if (web !== view) return@postOnAnimation
            onDrawn(Unit)
            view.sayChanged()
            // What a screen reader gets of the page can come after its pixels.
            view.postDelayed({ if (web === view) view.sayChanged() }, 1000)
          }
        }
      }
    })
  }

  /** Raises the lower stop of the sheet this is in: react-native-screens reads new ones only when it opens. */
  fun raiseSheet(height: Double) {
    var at: View? = this
    while (at != null) {
      val sheet = (at.layoutParams as? CoordinatorLayout.LayoutParams)?.behavior as? BottomSheetBehavior<*>
      if (sheet != null) return sheet.setPeekHeight((height * resources.displayMetrics.density).toInt(), true)
      at = at.parent as? View
    }
  }

  fun setPaused(next: Boolean) {
    if (next == paused) return
    paused = next
    if (next) web?.onPause() else web?.onResume()
  }

  fun post(message: String) {
    try {
      port?.postMessage(WebMessage(message))
    } catch (_: IllegalStateException) {
      // The page is gone.
    }
  }

  /** Frees the web view and everything the page had. */
  fun close() {
    port?.close()
    port = null
    web?.let {
      web = null
      removeView(it)
      it.stopLoading()
      it.destroy()
    }
  }

  private fun stop(why: String) {
    close()
    onClosed(mapOf("why" to why))
  }

  private fun connect(view: WebView) {
    if (port != null || view !== web) return
    val (ours, theirs) = view.createWebMessageChannel()
    port = ours
    ours.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
      override fun onMessage(from: WebMessagePort, message: WebMessage) = received(message.data)
    })
    view.postWebMessage(WebMessage(PORT, arrayOf(theirs)), Uri.parse("*"))
  }

  private fun received(data: String?) {
    if (port == null || data == null) return
    val now = SystemClock.uptimeMillis()
    left = minOf(BURST, left + (now - leftAt) * RATE / 1000) - 1
    leftAt = now
    if (left < 0 || data.length > LONGEST) return stop("flood")
    onMessage(mapOf("data" to data, "at" to now.toDouble()))
  }

  private fun tapped() = onTap(mapOf("at" to SystemClock.uptimeMillis().toDouble()))

  private fun answer(url: Uri, method: String): WebResourceResponse {
    val page = page
    val own = page != null && method == "GET" && url.scheme == "https" && url.encodedAuthority == "widget.invalid" && url.query == null
    val (type, body) = when (if (own) url.path else null) {
      "/" -> if (served) null to null else { served = true; "text/html" to page!!.html }
      "/tokens.css" -> "text/css" to page!!.css
      "/bootstrap.js" -> "text/javascript" to page!!.script
      else -> null to null
    }
    val headers = mapOf(
      "Content-Security-Policy" to (page?.csp ?: "default-src 'none'; sandbox"),
      "Referrer-Policy" to "no-referrer",
      "X-DNS-Prefetch-Control" to "off",
      "X-Content-Type-Options" to "nosniff",
      "Cache-Control" to "no-store",
      "Permissions-Policy" to DENIED,
    )
    if (type == null || body == null) return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", headers, ByteArrayInputStream(ByteArray(0)))
    return WebResourceResponse(type, "utf-8", 200, "OK", headers, ByteArrayInputStream(body.toByteArray()))
  }

  private inner class Page(context: Context) : WebView(context) {
    private val taps = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
      override fun onSingleTapUp(e: MotionEvent): Boolean {
        tapped()
        return false
      }
    })
    private var tall = 0
    private var turns = 0
    private var nodes: Pair<AccessibilityNodeProvider, AccessibilityNodeProvider>? = null

    init {
      settings.apply {
        javaScriptEnabled = true
        javaScriptCanOpenWindowsAutomatically = false
        // Asked for a window, the app says no; without this the page itself would go there.
        setSupportMultipleWindows(true)
        blockNetworkLoads = true
        allowFileAccess = false
        allowContentAccess = false
        domStorageEnabled = false
        setGeolocationEnabled(false)
        mediaPlaybackRequiresUserGesture = true
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        cacheMode = WebSettings.LOAD_NO_CACHE
        safeBrowsingEnabled = false
        setSupportZoom(false)
        useWideViewPort = true
        // The text's size comes with the page's styles.
        textZoom = 100
      }
      if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false)
      setBackgroundColor(Color.TRANSPARENT)
      importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      // Holding text offers a search and other apps.
      isLongClickable = false
      setOnLongClickListener { true }
      isHapticFeedbackEnabled = false
      setDownloadListener { _, _, _, _, _ -> }
      webViewClient = Client()
      webChromeClient = Chrome()
    }

    /**
     * Has a screen reader read the page anew. It keeps what it read, and Chromium
     * does not always say that an empty page has got its first content.
     */
    fun sayChanged() {
      if (context.getSystemService(AccessibilityManager::class.java)?.isEnabled != true) return
      val event = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED)
      event.contentChangeTypes = AccessibilityEvent.CONTENT_CHANGE_TYPE_SUBTREE
      sendAccessibilityEventUnchecked(event)
    }

    fun hasDrawn(): Boolean {
      if (width < 2 || height < 2) return false
      val small = Bitmap.createBitmap(width / 2, height / 2, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(small)
      canvas.scale(0.5f, 0.5f)
      canvas.translate(-scrollX.toFloat(), -scrollY.toFloat())
      draw(canvas)
      val pixels = IntArray(small.width * small.height)
      small.getPixels(pixels, 0, small.width, 0, 0, small.width, small.height)
      small.recycle()
      return pixels.any { it != pixels[0] }
    }

    /** Each change of the page's height comes with a new frame. */
    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val now = computeVerticalScrollRange()
      if (now == tall) return
      tall = now
      measure()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
      super.onSizeChanged(w, h, oldw, oldh)
      measure()
    }

    /**
     * Says how high the page is once it is laid out for the size its view has
     * now: until then a page in a view that got lower is as high as the view was.
     */
    private fun measure() {
      val turn = ++turns
      postVisualStateCallback(0, object : VisualStateCallback() {
        override fun onComplete(id: Long) {
          postOnAnimation {
            postOnAnimation {
              if (turn != turns || web !== this@Page) return@postOnAnimation
              val density = resources.displayMetrics.density.toDouble()
              onHeight(mapOf("height" to computeVerticalScrollRange() / density, "view" to height / density))
            }
          }
        }
      })
    }

    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
      // In a sheet, which would take the drag for itself.
      if (e.actionMasked == MotionEvent.ACTION_DOWN && (canScrollVertically(1) || canScrollVertically(-1) || canScrollHorizontally(1) || canScrollHorizontally(-1))) requestDisallowInterceptTouchEvent(true)
      taps.onTouchEvent(e)
      return super.dispatchTouchEvent(e)
    }

    override fun dispatchKeyEvent(e: KeyEvent): Boolean {
      if (e.repeatCount == 0 && (e.keyCode == KeyEvent.KEYCODE_ENTER || e.keyCode == KeyEvent.KEYCODE_SPACE || e.keyCode == KeyEvent.KEYCODE_DPAD_CENTER)) tapped()
      return super.dispatchKeyEvent(e)
    }

    /** A screen reader presses without a touch. */
    override fun getAccessibilityNodeProvider(): AccessibilityNodeProvider? {
      val own = super.getAccessibilityNodeProvider() ?: return null
      nodes?.let { (of, seen) -> if (of === own) return seen }
      val seen = object : AccessibilityNodeProvider() {
        override fun createAccessibilityNodeInfo(id: Int) = own.createAccessibilityNodeInfo(id)
        override fun addExtraDataToAccessibilityNodeInfo(id: Int, info: AccessibilityNodeInfo, key: String, args: Bundle?) = own.addExtraDataToAccessibilityNodeInfo(id, info, key, args)
        override fun findAccessibilityNodeInfosByText(text: String, id: Int) = own.findAccessibilityNodeInfosByText(text, id)
        override fun findFocus(focus: Int) = own.findFocus(focus)
        override fun performAction(id: Int, action: Int, args: Bundle?): Boolean {
          if (action == AccessibilityNodeInfo.ACTION_CLICK) tapped()
          return own.performAction(id, action, args)
        }
      }
      nodes = own to seen
      return seen
    }
  }

  private inner class Client : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = answer(request.url, request.method)
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
      if (url != "$ORIGIN/" || port != null) stop("left")
    }

    override fun onPageFinished(view: WebView, url: String) = connect(view)

    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) = handler.cancel()
    override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String, realm: String) = handler.cancel()
    override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) = request.cancel()

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      if (view === web) stop("crashed")
      return true
    }
  }

  private inner class Chrome : WebChromeClient() {
    override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, result: Message) = false
    override fun onPermissionRequest(request: PermissionRequest) = request.deny()
    override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) = callback.invoke(origin, false, false)
    override fun onShowFileChooser(view: WebView, files: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
      files.onReceiveValue(null)
      return true
    }
    override fun onShowCustomView(view: View, callback: CustomViewCallback) = callback.onCustomViewHidden()
    override fun onJsAlert(view: WebView, url: String, message: String?, result: JsResult) = no(result)
    override fun onJsConfirm(view: WebView, url: String, message: String?, result: JsResult) = no(result)
    override fun onJsPrompt(view: WebView, url: String, message: String?, value: String?, result: JsPromptResult) = no(result)
    override fun onJsBeforeUnload(view: WebView, url: String, message: String?, result: JsResult) = no(result)
    // What a widget prints is not for the phone's log.
    override fun onConsoleMessage(message: ConsoleMessage) = true

    private fun no(result: JsResult): Boolean {
      result.cancel()
      return true
    }
  }
}

private val DENIED = listOf(
  "accelerometer", "ambient-light-sensor", "autoplay", "bluetooth", "camera", "clipboard-read", "clipboard-write", "display-capture",
  "encrypted-media", "fullscreen", "gamepad", "geolocation", "gyroscope", "hid", "identity-credentials-get", "idle-detection", "local-fonts",
  "magnetometer", "microphone", "midi", "otp-credentials", "payment", "picture-in-picture", "publickey-credentials-create",
  "publickey-credentials-get", "screen-wake-lock", "serial", "storage-access", "usb", "web-share", "window-management", "xr-spatial-tracking",
).joinToString(", ") { "$it=()" }
