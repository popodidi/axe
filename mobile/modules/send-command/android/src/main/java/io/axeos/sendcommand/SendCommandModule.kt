package io.axeos.sendcommand

import android.content.Context
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class SendCommandModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SendCommand")

    View(SendCommandView::class) {
      Events("onSendCommand")
    }
  }
}

class SendCommandView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onSendCommand by EventDispatcher<Unit>()

  // React Native places what is inside. Android's own pass would set it side by side, as the LinearLayout this is.
  override fun onMeasure(width: Int, height: Int) = setMeasuredDimension(MeasureSpec.getSize(width), MeasureSpec.getSize(height))
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val enter = event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER
    if (!enter || !event.hasModifiers(KeyEvent.META_CTRL_ON)) return super.dispatchKeyEvent(event)
    val field = findFocus() as? EditText ?: return super.dispatchKeyEvent(event)
    // Take repeats and the release too, even while the input method has unfinished words.
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 &&
      BaseInputConnection.getComposingSpanStart(field.text) == -1) {
      onSendCommand(Unit)
    }
    return true
  }

  // The thread button stands partly in the padding, outside its row. React Native's own views cut off neither.
  init {
    clipChildren = false
    clipToPadding = false
  }
}
