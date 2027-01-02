package io.axeos.attach

import android.content.pm.PackageManager
import android.net.Uri
import android.view.WindowManager
import expo.modules.kotlin.functions.Queues
import android.provider.OpenableColumns
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AttachModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("Attach")

    // Keep private fields out of Recents even before JS sees background.
    AsyncFunction("privateSheet") { showing: Boolean ->
      val window = appContext.currentActivity?.window
      val flag = WindowManager.LayoutParams.FLAG_SECURE
      if (showing) window?.addFlags(flag) else window?.clearFlags(flag)
      Unit
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("hasCamera") { appContext.reactContext?.packageManager?.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) == true }

    // What the picker calls the file: its address is often a number only.
    AsyncFunction("nameOf") { uri: Uri ->
      appContext.reactContext?.contentResolver?.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
    }

    View(PasteView::class) {
      Events("onPasted")
      Prop("longText") { view: PasteView, characters: Int -> view.longText = characters }
    }
  }
}
