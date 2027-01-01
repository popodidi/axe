package io.axeos.fold

import android.content.Context
import android.graphics.Rect
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class FoldModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("Fold")
    View(FoldView::class) { Events("onFold") }
  }
}

class FoldView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onFold by EventDispatcher<Map<String, Any>>()
  private var watch: Job? = null

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    val activity = appContext.currentActivity ?: return
    watch = CoroutineScope(Dispatchers.Main.immediate).launch {
      WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity).collect { info ->
        val fold = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull {
          it.isSeparating || it.occlusionType == FoldingFeature.OcclusionType.FULL
        }
        val bounds = fold?.bounds ?: Rect()
        val scale = resources.displayMetrics.density
        onFold(mapOf("x" to bounds.left / scale, "y" to bounds.top / scale,
                     "width" to bounds.width() / scale, "height" to bounds.height() / scale))
      }
    }
  }

  override fun onDetachedFromWindow() {
    watch?.cancel()
    super.onDetachedFromWindow()
  }
}
