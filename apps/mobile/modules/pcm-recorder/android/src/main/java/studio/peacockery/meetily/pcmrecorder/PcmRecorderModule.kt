package studio.peacockery.meetily.pcmrecorder

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Process
import android.util.Base64
import androidx.core.content.ContextCompat
import androidx.core.os.bundleOf
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

class PcmRecorderModule : Module() {
  private val running = AtomicBoolean(false)
  private val paused = AtomicBoolean(false)
  private val bytesWritten = AtomicLong(0L)
  private val fileLock = Any()

  @Volatile private var captureThread: Thread? = null
  @Volatile private var activeFilePath: String? = null
  @Volatile private var activeTitle: String = "Recording meeting"
  @Volatile private var wavFile: RandomAccessFile? = null

  override fun definition() = ModuleDefinition {
    Name("PcmRecorder")

    Events("onAudioFrame", "onRecorderError")

    AsyncFunction("start") { rawFilePath: String, title: String ->
      startRecording(rawFilePath, title)
    }

    AsyncFunction("pause") {
      if (running.get()) {
        paused.set(true)
        updateServiceNotification(activeTitle, true)
      }
    }

    AsyncFunction("resume") {
      if (running.get()) {
        paused.set(false)
        updateServiceNotification(activeTitle, false)
      }
    }

    AsyncFunction("stop") {
      stopRecording(discardFile = false)
    }

    AsyncFunction("discard") {
      stopRecording(discardFile = true)
    }

    Function("isRecording") {
      running.get()
    }

    AsyncFunction("packSpeakerSegmentsWavBase64") { rawFilePath: String, speakerSegmentsJson: String ->
      packSpeakerSegments(rawFilePath, speakerSegmentsJson)
    }

    OnDestroy {
      if (running.get()) {
        runCatching { stopRecording(discardFile = false) }
      }
    }
  }

  private fun normalizePath(rawPath: String): String {
    return if (rawPath.startsWith("file://")) rawPath.removePrefix("file://") else rawPath
  }

  private fun startRecording(rawFilePath: String, title: String): Map<String, Any> {
    if (running.get()) {
      stopRecording(discardFile = false)
    }

    val context = appContext.reactContext
      ?: throw IllegalStateException("Android context unavailable")

    val hasMic = ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.RECORD_AUDIO
    ) == PackageManager.PERMISSION_GRANTED
    if (!hasMic) {
      throw SecurityException("Microphone permission (RECORD_AUDIO) is required.")
    }

    val cleanPath = normalizePath(rawFilePath)
    val outFile = File(cleanPath)
    outFile.parentFile?.mkdirs()
    if (outFile.exists()) {
      outFile.delete()
    }

    val raf = RandomAccessFile(outFile, "rw")
    raf.setLength(0L)
    raf.write(buildWavHeader(0L))

    val minBuf = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    )
    if (minBuf <= 0) {
      raf.close()
      throw IllegalStateException("AudioRecord unavailable for 16kHz mono PCM")
    }
    val bufferBytes = max(minBuf * 2, FRAME_BYTES * 8)

    val audioRecord = createAudioRecord(bufferBytes)
    if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
      audioRecord.release()
      raf.close()
      throw IllegalStateException("Failed to initialize Android AudioRecord")
    }

    synchronized(fileLock) {
      wavFile = raf
      activeFilePath = cleanPath
      activeTitle = title.ifBlank { "Recording meeting" }
      bytesWritten.set(0L)
      paused.set(false)
      running.set(true)
    }

    startForegroundServiceSafe(context, activeTitle)

    val thread = Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
      val frameBuf = ByteArray(FRAME_BYTES)
      val silenceBase64 = Base64.encodeToString(ByteArray(FRAME_BYTES), Base64.NO_WRAP)
      var seq = 0L
      var framesSinceSync = 0

      try {
        audioRecord.startRecording()
        while (running.get()) {
          var offset = 0
          while (offset < FRAME_BYTES && running.get()) {
            val read = audioRecord.read(frameBuf, offset, FRAME_BYTES - offset)
            if (read > 0) {
              offset += read
            } else if (read < 0) {
              sendEvent("onRecorderError", bundleOf("message" to "AudioRecord read error ($read)"))
              break
            }
          }
          if (!running.get()) break
          if (offset < FRAME_BYTES) continue

          seq += 1
          if (paused.get()) {
            val recSecs = bytesWritten.get().toDouble() / BYTES_PER_SECOND
            sendEvent(
              "onAudioFrame",
              bundleOf(
                "pcmBase64" to silenceBase64,
                "rms" to 0.0,
                "paused" to true,
                "recordingSeconds" to recSecs,
                "seq" to seq
              )
            )
            continue
          }

          synchronized(fileLock) {
            wavFile?.write(frameBuf, 0, FRAME_BYTES)
            framesSinceSync += 1
            if (framesSinceSync >= 10) {
              framesSinceSync = 0
              runCatching { wavFile?.fd?.sync() }
            }
          }
          val totalWritten = bytesWritten.addAndGet(FRAME_BYTES.toLong())
          val rms = computeNormalizedLevel(frameBuf, FRAME_BYTES)
          val b64 = Base64.encodeToString(frameBuf, Base64.NO_WRAP)
          val recSecs = totalWritten.toDouble() / BYTES_PER_SECOND

          sendEvent(
            "onAudioFrame",
            bundleOf(
              "pcmBase64" to b64,
              "rms" to rms,
              "paused" to false,
              "recordingSeconds" to recSecs,
              "seq" to seq
            )
          )
        }
      } catch (t: Throwable) {
        sendEvent("onRecorderError", bundleOf("message" to (t.message ?: "Audio capture error")))
      } finally {
        runCatching { audioRecord.stop() }
        runCatching { audioRecord.release() }
      }
    }, "MeetilyPcmCapture")

    captureThread = thread
    thread.start()

    return mapOf(
      "filePath" to cleanPath,
      "sampleRate" to SAMPLE_RATE
    )
  }

  private fun createAudioRecord(bufferBytes: Int): AudioRecord {
    val sources = intArrayOf(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      MediaRecorder.AudioSource.MIC
    )
    for (src in sources) {
      try {
        val rec = AudioRecord(
          src,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufferBytes
        )
        if (rec.state == AudioRecord.STATE_INITIALIZED) {
          return rec
        }
        rec.release()
      } catch (_: Throwable) {
        // Try fallback audio source.
      }
    }
    return AudioRecord(
      MediaRecorder.AudioSource.MIC,
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      bufferBytes
    )
  }

  private fun stopRecording(discardFile: Boolean): Map<String, Any> {
    running.set(false)
    paused.set(false)
    val thread = captureThread
    captureThread = null
    if (thread != null && thread != Thread.currentThread()) {
      runCatching { thread.join(3000) }
    }

    val finalPath: String
    val finalBytes: Long
    synchronized(fileLock) {
      finalPath = activeFilePath ?: ""
      finalBytes = bytesWritten.get()
      val raf = wavFile
      wavFile = null
      if (raf != null) {
        runCatching {
          if (!discardFile) {
            raf.seek(0L)
            raf.write(buildWavHeader(finalBytes))
            raf.fd.sync()
          }
        }
        runCatching { raf.close() }
      }
      if (discardFile && finalPath.isNotEmpty()) {
        runCatching { File(finalPath).delete() }
      }
      activeFilePath = null
    }

    stopForegroundServiceSafe()

    return mapOf(
      "filePath" to if (discardFile) "" else finalPath,
      "durationSeconds" to (finalBytes.toDouble() / BYTES_PER_SECOND),
      "bytesWritten" to finalBytes
    )
  }

  private fun startForegroundServiceSafe(context: Context, title: String) {
    try {
      val intent = Intent(context, PcmRecorderService::class.java).apply {
        action = PcmRecorderService.ACTION_START
        putExtra(PcmRecorderService.EXTRA_TITLE, title)
        putExtra(PcmRecorderService.EXTRA_PAUSED, false)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    } catch (_: Throwable) {
      // Capture still continues in foreground if service start is restricted.
    }
  }

  private fun updateServiceNotification(title: String, isPaused: Boolean) {
    val context = appContext.reactContext ?: return
    try {
      val intent = Intent(context, PcmRecorderService::class.java).apply {
        action = PcmRecorderService.ACTION_UPDATE
        putExtra(PcmRecorderService.EXTRA_TITLE, title)
        putExtra(PcmRecorderService.EXTRA_PAUSED, isPaused)
      }
      context.startService(intent)
    } catch (_: Throwable) {
      // Ignore notification update errors.
    }
  }

  private fun stopForegroundServiceSafe() {
    val context = appContext.reactContext ?: return
    try {
      val intent = Intent(context, PcmRecorderService::class.java).apply {
        action = PcmRecorderService.ACTION_STOP
      }
      context.startService(intent)
    } catch (_: Throwable) {
      // Ignore stop errors.
    }
  }

  /**
   * Slices clean time segments per speaker out of a 16kHz mono s16le WAV file (even while
   * recording is still active!) and packs them into one compact WAV base64 payload with
   * remapped contiguous timestamps for POST /v1/voiceprints/identify or /v1/voiceprint.
   */
  private fun packSpeakerSegments(
    rawFilePath: String,
    speakerSegmentsJson: String
  ): Map<String, Any> {
    val cleanPath = normalizePath(rawFilePath)
    val file = File(cleanPath)
    if (!file.exists()) {
      throw IllegalStateException("Audio file not found: $cleanPath")
    }

    val inputMap = JSONObject(speakerSegmentsJson)
    val remappedRoot = JSONObject()
    val pcmOut = ByteArrayOutputStream()
    var outCursorSamples = 0L

    RandomAccessFile(file, "r").use { reader ->
      val fileLen = reader.length()
      val availablePcmBytes = max(0L, fileLen - WAV_HEADER_BYTES)
      val keys = inputMap.keys()

      while (keys.hasNext()) {
        val speaker = keys.next()
        val segArray = inputMap.optJSONArray(speaker) ?: continue
        val remappedList = JSONArray()

        for (i in 0 until segArray.length()) {
          val segObj = segArray.optJSONObject(i) ?: continue
          val startSec = max(0.0, segObj.optDouble("start", 0.0))
          val endSec = max(startSec, segObj.optDouble("end", startSec))

          val startByte = ((startSec * SAMPLE_RATE).toLong() * 2L).coerceIn(0L, availablePcmBytes)
          val endByte = ((endSec * SAMPLE_RATE).toLong() * 2L).coerceIn(startByte, availablePcmBytes)
          val sliceLen = (endByte - startByte).toInt()
          if (sliceLen < 2) continue

          val buf = ByteArray(sliceLen)
          reader.seek(WAV_HEADER_BYTES + startByte)
          val read = reader.read(buf, 0, sliceLen)
          if (read < 2) continue
          val evenRead = read - (read % 2)
          pcmOut.write(buf, 0, evenRead)

          val segStartOut = outCursorSamples.toDouble() / SAMPLE_RATE.toDouble()
          outCursorSamples += (evenRead / 2).toLong()
          val segEndOut = outCursorSamples.toDouble() / SAMPLE_RATE.toDouble()

          remappedList.put(
            JSONObject()
              .put("start", segStartOut)
              .put("end", segEndOut)
          )
        }

        if (remappedList.length() > 0) {
          remappedRoot.put(speaker, remappedList)
        }
      }
    }

    val pcmBytes = pcmOut.toByteArray()
    val header = buildWavHeader(pcmBytes.size.toLong())
    val wavBytes = ByteArray(header.size + pcmBytes.size)
    System.arraycopy(header, 0, wavBytes, 0, header.size)
    System.arraycopy(pcmBytes, 0, wavBytes, header.size, pcmBytes.size)

    val wavBase64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)
    val totalSeconds = outCursorSamples.toDouble() / SAMPLE_RATE.toDouble()

    return mapOf(
      "wavBase64" to wavBase64,
      "segmentsBySpeakerJson" to remappedRoot.toString(),
      "totalSeconds" to totalSeconds
    )
  }

  companion object {
    const val SAMPLE_RATE = 16_000
    const val CHANNELS = 1
    const val BITS_PER_SAMPLE = 16
    const val BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8)
    const val FRAME_SAMPLES = 1_600 // 100 ms
    const val FRAME_BYTES = FRAME_SAMPLES * 2
    const val WAV_HEADER_BYTES = 44L

    fun buildWavHeader(dataBytes: Long): ByteArray {
      val clampedData = min(dataBytes, 0x7FFF_FFC0L).toInt()
      val riffSize = 36 + clampedData
      val bb = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
      bb.put("RIFF".toByteArray(Charsets.US_ASCII))
      bb.putInt(riffSize)
      bb.put("WAVE".toByteArray(Charsets.US_ASCII))
      bb.put("fmt ".toByteArray(Charsets.US_ASCII))
      bb.putInt(16) // PCM chunk size
      bb.putShort(1) // PCM format
      bb.putShort(CHANNELS.toShort())
      bb.putInt(SAMPLE_RATE)
      bb.putInt(BYTES_PER_SECOND)
      bb.putShort((CHANNELS * (BITS_PER_SAMPLE / 8)).toShort())
      bb.putShort(BITS_PER_SAMPLE.toShort())
      bb.put("data".toByteArray(Charsets.US_ASCII))
      bb.putInt(clampedData)
      return bb.array()
    }

    fun computeNormalizedLevel(pcm: ByteArray, length: Int): Double {
      val samples = length / 2
      if (samples <= 0) return 0.0
      var sumSq = 0.0
      var i = 0
      while (i + 1 < length) {
        val lo = pcm[i].toInt() and 0xFF
        val hi = pcm[i + 1].toInt()
        val s = ((hi shl 8) or lo).toDouble() / 32768.0
        sumSq += s * s
        i += 2
      }
      val rms = sqrt(sumSq / samples)
      if (rms <= 1e-6) return 0.0
      val db = 20.0 * log10(rms)
      // Map [-60 dBFS .. 0 dBFS] -> [0 .. 1] (matches desktop ARCHITECTURE.md §9)
      return ((db + 60.0) / 60.0).coerceIn(0.0, 1.0)
    }
  }
}
