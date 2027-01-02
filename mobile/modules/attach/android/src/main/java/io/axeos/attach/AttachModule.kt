package io.axeos.attach

import android.content.pm.PackageManager
import android.net.Uri
import android.provider.OpenableColumns
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AttachModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("Attach")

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
