package io.axeos.attach

import android.content.ClipData
import android.content.Context
import android.net.Uri
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.widget.EditText
import androidx.core.view.ContentInfoCompat
import androidx.core.view.OnReceiveContentListener
import androidx.core.view.ViewCompat
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread

/** Takes what is pasted into the text field inside it, from the menu or by a keyboard. */
class PasteView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onPasted by EventDispatcher<Map<String, Any?>>()
  var longText = Int.MAX_VALUE

  // React Native places what is inside. Android's own pass would set it side by side, as the LinearLayout this is.
  override fun onMeasure(width: Int, height: Int) = setMeasuredDimension(MeasureSpec.getSize(width), MeasureSpec.getSize(height))
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    val input = field(child) ?: return
    ViewCompat.setOnReceiveContentListener(input, arrayOf("image/*", "text/*"), OnReceiveContentListener { _, content -> take(content).also { if (it == null) putAwayMenu(input) } })
  }

  /** The menu goes when a paste changes the text, and these do not: an empty one takes its place and ends. */
  private fun putAwayMenu(input: EditText) = post {
    val empty = object : ActionMode.Callback {
      override fun onCreateActionMode(mode: ActionMode, menu: Menu) = true
      override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false
      override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
      override fun onDestroyActionMode(mode: ActionMode) = Unit
    }
    input.startActionMode(empty, ActionMode.TYPE_FLOATING)?.finish()
  }

  private fun field(view: View): EditText? =
    view as? EditText ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { field(group.getChildAt(it)) } }

  /** What it leaves goes into the field as usual. */
  private fun take(content: ContentInfoCompat): ContentInfoCompat? {
    val parts = content.partition { item: ClipData.Item -> mimeOf(item, content.clip) != null }
    parts.first?.let { pictures ->
      // Read from `pictures` itself: the right to read them lasts as long as it does.
      thread {
        val found = (0 until pictures.clip.itemCount).map(pictures.clip::getItemAt)
        val files = found.mapNotNull { item -> mimeOf(item, pictures.clip)?.let { copy(item.uri, it) } }
        post { onPasted(mapOf("files" to files, "failed" to (files.size < found.size))) }
      }
    }
    val rest = parts.second ?: return null
    val text = (0 until rest.clip.itemCount).joinToString("\n") { rest.clip.getItemAt(it).coerceToText(context) }
    if (text.length < longText) return rest
    onPasted(mapOf("text" to text))
    return null
  }

  /** The type of a picture; null for anything else. */
  private fun mimeOf(item: ClipData.Item, clip: ClipData): String? {
    val uri = item.uri?.takeIf { it.scheme == "content" } ?: return null
    val types = listOfNotNull(runCatching { context.contentResolver.getType(uri) }.getOrNull()) + (0 until clip.description.mimeTypeCount).map(clip.description::getMimeType)
    return types.firstOrNull { it.startsWith("image/") }
  }

  private fun copy(uri: Uri, mime: String): Map<String, String>? = runCatching {
    val end = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: "img"
    val file = File(context.cacheDir, "${UUID.randomUUID()}.$end")
    context.contentResolver.openInputStream(uri)!!.use { from -> file.outputStream().use { from.copyTo(it) } }
    mapOf("uri" to Uri.fromFile(file).toString(), "mime" to mime)
  }.getOrNull()
}
