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
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

class PcmRecorderModule : Module() {
  private val running = AtomicBoolean(false)
  private val paused = AtomicBoolean(false)
  private val writerRunning = AtomicBoolean(false)
  private val capturedBytes = AtomicLong(0L)
  private val droppedFrames = AtomicLong(0L)
  private val lifecycleLock = Any()
  private val fileLock = Any()

  @Volatile private var captureThread: Thread? = null
  @Volatile private var writerThread: Thread? = null
  @Volatile private var writeQueue: LinkedBlockingQueue<ByteArray>? = null
  @Volatile private var activeFilePath: String? = null
  @Volatile private var activeTitle: String = "Recording meeting"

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
      running.get() || captureThread?.isAlive == true || writerThread?.isAlive == true
    }

    AsyncFunction("packSpeakerSegmentsWavBase64") { rawFilePath: String, speakerSegmentsJson: String ->
      packSpeakerSegments(rawFilePath, speakerSegmentsJson)
    }

    OnDestroy {
      if (running.get() || captureThread?.isAlive == true || writerThread?.isAlive == true) {
        runCatching { stopRecording(discardFile = false) }
      }
    }
  }

  private fun normalizePath(rawPath: String): String {
    return if (rawPath.startsWith("file://")) rawPath.removePrefix("file://") else rawPath
  }

  private fun startRecording(rawFilePath: String, title: String): Map<String, Any> {
    synchronized(lifecycleLock) {
      if (
        running.get() ||
        captureThread?.isAlive == true ||
        writerThread?.isAlive == true ||
        activeFilePath != null
      ) {
        stopRecordingLocked(discardFile = false)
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

      val minBuf = AudioRecord.getMinBufferSize(
        CAPTURE_SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      if (minBuf <= 0) {
        throw IllegalStateException("AudioRecord unavailable for 48kHz mono PCM")
      }
      val bufferBytes = max(minBuf * 4, CAPTURE_FRAME_BYTES * 8)

      val audioRecord = createAudioRecord(bufferBytes)
      if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
        audioRecord.release()
        throw IllegalStateException("Failed to initialize Android AudioRecord")
      }

      val fos = FileOutputStream(outFile)
      val bos = BufferedOutputStream(fos, FILE_BUFFER_BYTES)
      try {
        // Flush the initial 48 kHz RIFF header into page cache immediately so live
        // voiceprint probing can read the sample rate while recording is active.
        bos.write(buildWavHeader(0L, CAPTURE_SAMPLE_RATE, CHANNELS))
        bos.flush()
      } catch (t: Throwable) {
        runCatching { bos.close() }
        audioRecord.release()
        throw t
      }

      val queue = LinkedBlockingQueue<ByteArray>(WRITER_QUEUE_CAPACITY)
      synchronized(fileLock) {
        activeFilePath = cleanPath
        activeTitle = title.ifBlank { "Recording meeting" }
        writeQueue = queue
        capturedBytes.set(0L)
        droppedFrames.set(0L)
        paused.set(false)
        writerRunning.set(true)
        running.set(true)
      }

      startForegroundServiceSafe(context, activeTitle)

      val wThread = Thread({
        Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
        try {
          while (writerRunning.get() || queue.isNotEmpty()) {
            val chunk = queue.poll(100, TimeUnit.MILLISECONDS) ?: continue
            if (chunk.isEmpty()) {
              break
            }
            bos.write(chunk)
            // Flush buffered bytes to OS page cache once caught up (no fsync stall).
            if (queue.isEmpty()) {
              bos.flush()
            }
          }
          bos.flush()
        } catch (t: Throwable) {
          sendEvent("onRecorderError", bundleOf("message" to (t.message ?: "Audio write error")))
        } finally {
          runCatching { bos.close() }
        }
      }, "MeetilyWavWriter")

      val cThread = Thread({
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val captureBuf = ByteArray(CAPTURE_FRAME_BYTES)
        val streamBuf = ByteArray(STREAM_FRAME_BYTES)
        val silenceBase64 = Base64.encodeToString(ByteArray(STREAM_FRAME_BYTES), Base64.NO_WRAP)
        val decimator = Decimator3x()
        var seq = 0L
        var wasPaused = false

        try {
          audioRecord.startRecording()
          while (running.get()) {
            var offset = 0
            while (offset < CAPTURE_FRAME_BYTES && running.get()) {
              val read = audioRecord.read(captureBuf, offset, CAPTURE_FRAME_BYTES - offset)
              if (read > 0) {
                offset += read
              } else if (read < 0) {
                sendEvent("onRecorderError", bundleOf("message" to "AudioRecord read error ($read)"))
                break
              }
            }
            if (!running.get()) break
            if (offset < CAPTURE_FRAME_BYTES) continue

            seq += 1
            if (paused.get()) {
              if (!wasPaused) {
                decimator.reset()
                wasPaused = true
              }
              val recSecs = capturedBytes.get().toDouble() / BYTES_PER_SECOND_FILE.toDouble()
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
            wasPaused = false

            // Hand off full-band 48 kHz PCM to the non-blocking background writer queue.
            // If the writer queue is full, skip emitting the frame to the realtime stream
            // as well so provider timestamps stay 1:1 synchronized with the WAV on disk.
            val enqueued = queue.offer(captureBuf.copyOf())
            if (!enqueued) {
              val dropped = droppedFrames.incrementAndGet()
              decimator.reset()
              if (dropped == 1L || dropped % 10L == 0L) {
                sendEvent(
                  "onRecorderError",
                  bundleOf("message" to "Audio disk writer dropped $dropped frames")
                )
              }
              continue
            }
            val totalWritten = capturedBytes.addAndGet(CAPTURE_FRAME_BYTES.toLong())

            // Anti-aliased 3:1 decimation (48 kHz -> 16 kHz) for realtime ASR streaming.
            val streamBytes = decimator.downsamplePcm16(captureBuf, CAPTURE_FRAME_BYTES, streamBuf)
            val rms = computeNormalizedLevel(streamBuf, streamBytes)
            val b64 = Base64.encodeToString(streamBuf, 0, streamBytes, Base64.NO_WRAP)
            val recSecs = totalWritten.toDouble() / BYTES_PER_SECOND_FILE.toDouble()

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

      writerThread = wThread
      captureThread = cThread
      wThread.start()
      cThread.start()

      return mapOf(
        "filePath" to cleanPath,
        "sampleRate" to CAPTURE_SAMPLE_RATE
      )
    }
  }

  private fun createAudioRecord(bufferBytes: Int): AudioRecord {
    val sources = intArrayOf(
      MediaRecorder.AudioSource.MIC,
      MediaRecorder.AudioSource.CAMCORDER,
      MediaRecorder.AudioSource.VOICE_RECOGNITION
    )
    for (src in sources) {
      try {
        val rec = AudioRecord(
          src,
          CAPTURE_SAMPLE_RATE,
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
      CAPTURE_SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      bufferBytes
    )
  }

  private fun awaitThreadExit(
    thread: Thread?,
    initialWaitMs: Long,
    interruptRetries: Int = 2,
    retryWaitMs: Long = 1500L
  ): Boolean {
    if (thread == null || thread == Thread.currentThread() || !thread.isAlive) {
      return true
    }
    runCatching { thread.join(initialWaitMs) }
    var attempts = 0
    while (thread.isAlive && attempts < interruptRetries) {
      thread.interrupt()
      runCatching { thread.join(retryWaitMs) }
      attempts += 1
    }
    return !thread.isAlive
  }

  private fun stopRecording(discardFile: Boolean): Map<String, Any> {
    synchronized(lifecycleLock) {
      return stopRecordingLocked(discardFile)
    }
  }

  private fun stopRecordingLocked(discardFile: Boolean): Map<String, Any> {
    running.set(false)
    paused.set(false)

    val cThread = captureThread
    val captureExited = awaitThreadExit(
      cThread,
      initialWaitMs = 5000L,
      interruptRetries = 2,
      retryWaitMs = 1500L
    )
    if (captureExited) {
      captureThread = null
    }

    writerRunning.set(false)
    if (captureExited) {
      runCatching { writeQueue?.offer(ByteArray(0), 1000, TimeUnit.MILLISECONDS) }
    }
    val wThread = writerThread
    val writerExited = if (captureExited) {
      awaitThreadExit(
        wThread,
        initialWaitMs = 10000L,
        interruptRetries = 2,
        retryWaitMs = 1500L
      )
    } else {
      wThread == null || !wThread.isAlive
    }
    if (writerExited) {
      writerThread = null
    }

    if (!captureExited || !writerExited) {
      val msg = "Audio recorder thread timed out during stop"
      sendEvent("onRecorderError", bundleOf("message" to msg))
      throw IllegalStateException(msg)
    }

    val finalPath: String
    var verifiedBytes = 0L
    val finalDropped: Long
    synchronized(fileLock) {
      finalPath = activeFilePath ?: ""
      writeQueue = null
      activeFilePath = null
      finalDropped = droppedFrames.get()

      if (finalPath.isNotEmpty()) {
        val file = File(finalPath)
        if (discardFile) {
          runCatching { file.delete() }
        } else if (file.exists()) {
          runCatching {
            RandomAccessFile(file, "rw").use { raf ->
              val actualDataBytes = max(0L, raf.length() - WAV_HEADER_BYTES)
              val alignedDataBytes = actualDataBytes - (actualDataBytes % 2L)
              raf.seek(0L)
              raf.write(buildWavHeader(alignedDataBytes, CAPTURE_SAMPLE_RATE, CHANNELS))
              raf.fd.sync()
              verifiedBytes = alignedDataBytes
            }
          }.onFailure { err ->
            sendEvent(
              "onRecorderError",
              bundleOf("message" to (err.message ?: "Failed to finalize WAV header"))
            )
          }
        }
      }
    }

    stopForegroundServiceSafe()

    return mapOf(
      "filePath" to if (discardFile) "" else finalPath,
      "durationSeconds" to (verifiedBytes.toDouble() / BYTES_PER_SECOND_FILE.toDouble()),
      "bytesWritten" to verifiedBytes,
      "droppedFrames" to finalDropped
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
   * Slices clean time segments per speaker out of a mono or stereo s16le WAV file
   * (48 kHz or legacy 16 kHz, even while recording is active) and packs them into
   * one compact 16 kHz mono WAV base64 payload with remapped contiguous timestamps
   * for POST /v1/voiceprints/identify or /v1/voiceprint.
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

      var fileSampleRate = STREAM_SAMPLE_RATE
      var fileChannels = CHANNELS
      if (fileLen >= WAV_HEADER_BYTES) {
        val hdr = ByteArray(WAV_HEADER_BYTES.toInt())
        reader.seek(0L)
        val hdrRead = reader.read(hdr)
        if (hdrRead >= 28 &&
          hdr[0] == 'R'.code.toByte() && hdr[1] == 'I'.code.toByte() &&
          hdr[2] == 'F'.code.toByte() && hdr[3] == 'F'.code.toByte() &&
          hdr[8] == 'W'.code.toByte() && hdr[9] == 'A'.code.toByte() &&
          hdr[10] == 'V'.code.toByte() && hdr[11] == 'E'.code.toByte()
        ) {
          val bb = ByteBuffer.wrap(hdr).order(ByteOrder.LITTLE_ENDIAN)
          val parsedChannels = bb.getShort(22).toInt() and 0xFFFF
          val parsedRate = bb.getInt(24)
          if (parsedChannels in 1..2) {
            fileChannels = parsedChannels
          }
          if (parsedRate in 8_000..192_000) {
            fileSampleRate = parsedRate
          }
        }
      }

      val bytesPerFrame = fileChannels * 2L
      val keys = inputMap.keys()

      while (keys.hasNext()) {
        val speaker = keys.next()
        val segArray = inputMap.optJSONArray(speaker) ?: continue
        val remappedList = JSONArray()

        for (i in 0 until segArray.length()) {
          val segObj = segArray.optJSONObject(i) ?: continue
          val startSec = max(0.0, segObj.optDouble("start", 0.0))
          val endSec = max(startSec, segObj.optDouble("end", startSec))

          val rawStartByte = (startSec * fileSampleRate).toLong() * bytesPerFrame
          val rawEndByte = (endSec * fileSampleRate).toLong() * bytesPerFrame
          val startByte = (rawStartByte - (rawStartByte % bytesPerFrame)).coerceIn(0L, availablePcmBytes)
          val endByte = (rawEndByte - (rawEndByte % bytesPerFrame)).coerceIn(startByte, availablePcmBytes)
          val sliceLen = (endByte - startByte).toInt()
          if (sliceLen < bytesPerFrame.toInt()) continue

          val buf = ByteArray(sliceLen)
          reader.seek(WAV_HEADER_BYTES + startByte)
          var read = 0
          while (read < sliceLen) {
            val n = reader.read(buf, read, sliceLen - read)
            if (n <= 0) break
            read += n
          }
          if (read < bytesPerFrame.toInt()) continue
          val alignedRead = read - (read % bytesPerFrame.toInt())

          val monoBytes = if (fileChannels == 1) {
            if (alignedRead == buf.size) buf else buf.copyOf(alignedRead)
          } else {
            mixToMonoPcm16(buf, alignedRead, fileChannels)
          }

          val out16kBytes = when (fileSampleRate) {
            STREAM_SAMPLE_RATE -> monoBytes
            CAPTURE_SAMPLE_RATE -> {
              val dec = Decimator3x()
              val outBuf = ByteArray((monoBytes.size / 6) * 2)
              val written = dec.downsamplePcm16(monoBytes, monoBytes.size, outBuf)
              if (written == outBuf.size) outBuf else outBuf.copyOf(written)
            }
            else -> resampleMonoLinearPcm16(monoBytes, fileSampleRate, STREAM_SAMPLE_RATE)
          }

          if (out16kBytes.size < 2) continue
          pcmOut.write(out16kBytes, 0, out16kBytes.size)

          val segStartOut = outCursorSamples.toDouble() / STREAM_SAMPLE_RATE.toDouble()
          outCursorSamples += (out16kBytes.size / 2).toLong()
          val segEndOut = outCursorSamples.toDouble() / STREAM_SAMPLE_RATE.toDouble()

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
    val header = buildWavHeader(pcmBytes.size.toLong(), STREAM_SAMPLE_RATE, CHANNELS)
    val wavBytes = ByteArray(header.size + pcmBytes.size)
    System.arraycopy(header, 0, wavBytes, 0, header.size)
    System.arraycopy(pcmBytes, 0, wavBytes, header.size, pcmBytes.size)

    val wavBase64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)
    val totalSeconds = outCursorSamples.toDouble() / STREAM_SAMPLE_RATE.toDouble()

    return mapOf(
      "wavBase64" to wavBase64,
      "segmentsBySpeakerJson" to remappedRoot.toString(),
      "totalSeconds" to totalSeconds
    )
  }

  /**
   * Anti-aliased 3:1 decimator (48 kHz -> 16 kHz) using a 15-tap symmetric
   * Hamming-windowed sinc low-pass FIR filter (fc = 7200 Hz at fs = 48000 Hz).
   * Preserves overlap history across frame boundaries for click-free streaming.
   */
  internal class Decimator3x {
    private val history = FloatArray(HISTORY_LEN)

    fun reset() {
      history.fill(0f)
    }

    fun downsamplePcm16(input: ByteArray, inputLenBytes: Int, output: ByteArray): Int {
      val inSamples = inputLenBytes / 2
      val outSamples = inSamples / DECIMATION_FACTOR
      if (outSamples <= 0) {
        return 0
      }

      val work = FloatArray(HISTORY_LEN + inSamples)
      System.arraycopy(history, 0, work, 0, HISTORY_LEN)

      var byteIdx = 0
      for (i in 0 until inSamples) {
        val lo = input[byteIdx].toInt() and 0xFF
        val hi = input[byteIdx + 1].toInt()
        work[HISTORY_LEN + i] = ((hi shl 8) or lo).toFloat()
        byteIdx += 2
      }

      var outByteIdx = 0
      for (j in 0 until outSamples) {
        val endIdx = HISTORY_LEN + j * DECIMATION_FACTOR
        var acc = 0.0
        for (k in 0 until FIR_TAPS) {
          acc += FIR_COEFFS[k] * work[endIdx - k]
        }
        val clamped = acc.roundToInt().coerceIn(-32768, 32767)
        output[outByteIdx] = (clamped and 0xFF).toByte()
        output[outByteIdx + 1] = ((clamped shr 8) and 0xFF).toByte()
        outByteIdx += 2
      }

      System.arraycopy(work, inSamples, history, 0, HISTORY_LEN)
      return outByteIdx
    }

    companion object {
      private const val FIR_TAPS = 15
      private const val HISTORY_LEN = FIR_TAPS - 1
      private val FIR_COEFFS: DoubleArray = buildLowPassSincCoeffs(
        taps = FIR_TAPS,
        cutoffHz = 7_200.0,
        sampleRateHz = CAPTURE_SAMPLE_RATE.toDouble()
      )

      private fun buildLowPassSincCoeffs(
        taps: Int,
        cutoffHz: Double,
        sampleRateHz: Double
      ): DoubleArray {
        val fc = cutoffHz / sampleRateHz
        val half = (taps - 1) / 2
        val raw = DoubleArray(taps)
        var sum = 0.0
        for (k in 0 until taps) {
          val m = k - half
          val sinc = if (m == 0) {
            2.0 * fc
          } else {
            sin(2.0 * PI * fc * m) / (PI * m)
          }
          val window = 0.54 - 0.46 * cos(2.0 * PI * k / (taps - 1))
          val v = sinc * window
          raw[k] = v
          sum += v
        }
        for (k in 0 until taps) {
          raw[k] /= sum
        }
        return raw
      }
    }
  }

  companion object {
    const val CAPTURE_SAMPLE_RATE = 48_000
    const val STREAM_SAMPLE_RATE = 16_000
    const val DECIMATION_FACTOR = 3
    const val CHANNELS = 1
    const val BITS_PER_SAMPLE = 16
    const val BYTES_PER_SECOND_FILE = CAPTURE_SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8)
    const val CAPTURE_FRAME_SAMPLES = 4_800 // 100 ms at 48 kHz
    const val CAPTURE_FRAME_BYTES = CAPTURE_FRAME_SAMPLES * 2
    const val STREAM_FRAME_SAMPLES = 1_600 // 100 ms at 16 kHz
    const val STREAM_FRAME_BYTES = STREAM_FRAME_SAMPLES * 2
    const val FILE_BUFFER_BYTES = 32 * 1024
    const val WRITER_QUEUE_CAPACITY = 640 // 64 s of 48 kHz mono PCM (~6.1 MB max burst)
    const val WAV_HEADER_BYTES = 44L

    fun buildWavHeader(
      dataBytes: Long,
      sampleRate: Int = CAPTURE_SAMPLE_RATE,
      channels: Int = CHANNELS
    ): ByteArray {
      val clampedData = min(dataBytes, 0x7FFF_FFC0L).toInt()
      val riffSize = 36 + clampedData
      val blockAlign = channels * (BITS_PER_SAMPLE / 8)
      val byteRate = sampleRate * blockAlign
      val bb = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
      bb.put("RIFF".toByteArray(Charsets.US_ASCII))
      bb.putInt(riffSize)
      bb.put("WAVE".toByteArray(Charsets.US_ASCII))
      bb.put("fmt ".toByteArray(Charsets.US_ASCII))
      bb.putInt(16) // PCM chunk size
      bb.putShort(1) // PCM format
      bb.putShort(channels.toShort())
      bb.putInt(sampleRate)
      bb.putInt(byteRate)
      bb.putShort(blockAlign.toShort())
      bb.putShort(BITS_PER_SAMPLE.toShort())
      bb.put("data".toByteArray(Charsets.US_ASCII))
      bb.putInt(clampedData)
      return bb.array()
    }

    fun mixToMonoPcm16(input: ByteArray, lengthBytes: Int, channels: Int): ByteArray {
      val frameBytes = channels * 2
      val frames = lengthBytes / frameBytes
      val out = ByteArray(frames * 2)
      var inIdx = 0
      var outIdx = 0
      for (f in 0 until frames) {
        var sum = 0
        for (ch in 0 until channels) {
          val lo = input[inIdx].toInt() and 0xFF
          val hi = input[inIdx + 1].toInt()
          sum += (hi shl 8) or lo
          inIdx += 2
        }
        val avg = (sum / channels).coerceIn(-32768, 32767)
        out[outIdx] = (avg and 0xFF).toByte()
        out[outIdx + 1] = ((avg shr 8) and 0xFF).toByte()
        outIdx += 2
      }
      return out
    }

    fun resampleMonoLinearPcm16(input: ByteArray, srcRate: Int, dstRate: Int): ByteArray {
      val inSamples = input.size / 2
      if (inSamples < 2 || srcRate <= 0 || dstRate <= 0) return ByteArray(0)
      val outSamples = ((inSamples.toLong() * dstRate.toLong()) / srcRate.toLong()).toInt()
      if (outSamples <= 0) return ByteArray(0)
      val out = ByteArray(outSamples * 2)
      val ratio = srcRate.toDouble() / dstRate.toDouble()
      for (j in 0 until outSamples) {
        val pos = j * ratio
        val idx = pos.toInt().coerceIn(0, inSamples - 2)
        val frac = pos - idx
        val s0 = ((input[idx * 2 + 1].toInt() shl 8) or (input[idx * 2].toInt() and 0xFF)).toDouble()
        val s1 = ((input[(idx + 1) * 2 + 1].toInt() shl 8) or (input[(idx + 1) * 2].toInt() and 0xFF)).toDouble()
        val interp = (s0 + (s1 - s0) * frac).roundToInt().coerceIn(-32768, 32767)
        out[j * 2] = (interp and 0xFF).toByte()
        out[j * 2 + 1] = ((interp shr 8) and 0xFF).toByte()
      }
      return out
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
      // Map [-60 dBFS .. 0 dBFS] -> [0 .. 1] (matches desktop ARCHITECTURE.md section 9)
      return ((db + 60.0) / 60.0).coerceIn(0.0, 1.0)
    }
  }
}
