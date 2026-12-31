package io.axeos.dictation

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.SpeechRecognizer
import android.view.WindowManager
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

class DictationModule : Module() {
  private var recording: Recording? = null
  private val context: Context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("Dictation")
    Events("onSpeech")

    AsyncFunction("languages") { promise: Promise ->
      val on = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
      val answer = { all: List<String>?, more: List<String> ->
        promise.resolve(mapOf("on" to on, "phone" to named(Locale.getDefault().toLanguageTag()), "all" to all?.map(::named), "more" to more.map(::named)))
      }
      if (on && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) support(answer) else answer(null, emptyList())
    }.runOnQueue(Queues.MAIN)

    /** The phone's recognizer fetches a language, and may ask the person first. */
    AsyncFunction("download") { language: String ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        SpeechRecognizer.createOnDeviceSpeechRecognizer(context).run {
          triggerModelDownload(listening(language))
          // It needs its connection until the request is through.
          Handler(Looper.getMainLooper()).postDelayed({ destroy() }, 5000)
        }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("start") { id: Int, language: String ->
      abort()
      // The one recognizer that never uses a service is there from Android 12 on; `languages` said so.
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
        sendEvent("onSpeech", mapOf("id" to id, "type" to "end", "why" to "language"))
        return@AsyncFunction
      }
      awake(true)
      recording = Recording(context, language) { event ->
        if (event["type"] == "end") awake(false)
        sendEvent("onSpeech", event + ("id" to id))
      }.also { it.start() }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stop") { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) recording?.stop() }.runOnQueue(Queues.MAIN)
    AsyncFunction("abort") { abort() }.runOnQueue(Queues.MAIN)
    OnDestroy { Handler(Looper.getMainLooper()).post { abort() } }
  }

  private fun abort() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) recording?.abort()
    if (recording != null) awake(false)
    recording = null
  }

  /** Nobody touches the phone while talking to it. */
  private fun awake(on: Boolean) {
    val window = appContext.currentActivity?.window ?: return
    if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
  }

  /** The languages ready on the phone, null when its recognizer does not tell, and those it can fetch. */
  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun support(answer: (List<String>?, List<String>) -> Unit) {
    val main = Handler(Looper.getMainLooper())
    val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
    var told = false
    val tell = { all: List<String>?, more: List<String> ->
      if (!told) {
        told = true
        recognizer.destroy()
        answer(all, more)
      }
    }
    recognizer.checkRecognitionSupport(
      listening(null),
      { main.post(it) },
      object : RecognitionSupportCallback {
        override fun onSupportResult(support: RecognitionSupport) = tell(support.installedOnDeviceLanguages, support.supportedOnDeviceLanguages + support.pendingOnDeviceLanguages)
        override fun onError(error: Int) = tell(null, emptyList())
      },
    )
    main.postDelayed({ tell(null, emptyList()) }, 3000)
  }

  private fun named(id: String): Map<String, String> {
    val locale = Locale.forLanguageTag(id.replace('_', '-'))
    return mapOf("id" to locale.toLanguageTag(), "name" to locale.displayName)
  }
}
