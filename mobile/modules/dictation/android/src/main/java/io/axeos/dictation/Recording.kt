package io.axeos.dictation

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.annotation.RequiresApi

/** What the recognizer is asked for; `language` null: only what it can do. */
internal fun listening(language: String?) = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
  putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
  putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
  putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
  if (language != null) putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
    // One session over the pauses: between two of them it hears nothing for most of a second.
    putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 60_000)
  }
}

/**
 * One dictation, on the main thread. A recognizer that ends with a pause, as
 * all do before Android 13, is started again until the person stops.
 */
@RequiresApi(Build.VERSION_CODES.S)
internal class Recording(context: Context, language: String, private val send: (Map<String, Any>) -> Unit) : RecognitionListener {
  // Not createSpeechRecognizer: that one may send the audio to a server.
  private val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
  private val intent = listening(language)
  private val main = Handler(Looper.getMainLooper())
  private val audio = context.getSystemService(AudioManager::class.java)
  private val call = AudioManager.OnModeChangedListener { mode -> if (mode != AudioManager.MODE_NORMAL) end("interrupted") }
  private var begun = 0L
  /** Starts in a row that broke off at once. */
  private var broken = 0
  /** Heard, and may still change. */
  private var loose = ""
  private var stopping = false
  private var over = false

  fun start() {
    recognizer.setRecognitionListener(this)
    audio.addOnModeChangedListener({ main.post(it) }, call)
    begin()
  }

  fun stop() {
    if (stopping || over) return
    stopping = true
    recognizer.stopListening()
  }

  /** The last words may come after the recognizer says it is over. */
  private fun endSoon() {
    main.removeCallbacksAndMessages(null)
    main.postDelayed({
      keep()
      end("done")
    }, 800)
  }

  fun abort() {
    if (over) return
    over = true
    main.removeCallbacksAndMessages(null)
    audio.removeOnModeChangedListener(call)
    recognizer.cancel()
    recognizer.destroy()
  }

  private fun end(why: String) {
    if (over) return
    abort()
    send(mapOf("type" to "end", "why" to why))
  }

  private fun begin() {
    if (over) return
    if (stopping) return end("done")
    begun = SystemClock.elapsedRealtime()
    recognizer.startListening(intent)
  }

  private fun words(results: Bundle?, final: Boolean) {
    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
    if (over || text.isBlank()) return
    loose = if (final) "" else text
    send(mapOf("type" to "words", "text" to text, "final" to final))
  }

  /** It broke off without a result: what it had heard stays. */
  private fun keep() {
    if (loose.isNotEmpty()) send(mapOf("type" to "words", "text" to loose, "final" to true))
    loose = ""
  }

  override fun onPartialResults(partialResults: Bundle?) = words(partialResults, false)

  override fun onResults(results: Bundle?) {
    words(results, true)
    broken = 0
    main.post { begin() }
  }

  override fun onSegmentResults(segmentResults: Bundle) {
    words(segmentResults, true)
    if (stopping) endSoon()
  }

  override fun onEndOfSegmentedSession() {
    keep()
    main.post { begin() }
  }

  override fun onError(error: Int) {
    if (over) return
    if (stopping) return endSoon()
    keep()
    when (error) {
      SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> return end("language")
      // Nobody spoke for a while; or the last try is not quite over.
      SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT, SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> Unit
      else -> return end("failed")
    }
    broken = if (SystemClock.elapsedRealtime() - begun < 500) broken + 1 else 0
    if (broken > 4) return end("failed")
    main.postDelayed({ begin() }, if (broken > 0) 250L else 0L)
  }

  /** About -2 to 10. How often is up to the recognizer: Google's only tells where speech begins and ends. */
  override fun onRmsChanged(rmsdB: Float) {
    if (!over && !stopping) send(mapOf("type" to "level", "level" to ((rmsdB + 2) / 12).coerceIn(0f, 1f).toDouble()))
  }

  override fun onReadyForSpeech(params: Bundle?) = Unit
  override fun onBeginningOfSpeech() = Unit
  override fun onBufferReceived(buffer: ByteArray?) = Unit
  override fun onEndOfSpeech() = Unit
  override fun onEvent(eventType: Int, params: Bundle?) = Unit
}
