package io.axeos.closedwebview

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Uint8Array
import java.nio.ByteBuffer
import java.security.MessageDigest

class ClosedWebViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ClosedWebView")

    /** SHA-256 of `bytes`, in hex. Not async: `bytes` may be read on the thread of the script only. */
    Function("sha256") { bytes: Uint8Array ->
      val copy = ByteArray(bytes.byteLength)
      bytes.read(copy, 0, copy.size)
      MessageDigest.getInstance("SHA-256").digest(copy).joinToString("") { "%02x".format(it) }
    }

    View(ClosedWebView::class) {
      Events("onMessage", "onTap", "onClosed", "onDrawn", "onHeight")

      Prop("page") { view: ClosedWebView, page: ClosedPage -> view.show(page) }
      Prop("paused") { view: ClosedWebView, paused: Boolean -> view.setPaused(paused) }

      AsyncFunction("post") { view: ClosedWebView, message: String -> view.post(message) }
      AsyncFunction("raiseSheet") { view: ClosedWebView, height: Double -> view.raiseSheet(height) }

      OnViewDestroys { view: ClosedWebView -> view.close() }
    }
  }
}
