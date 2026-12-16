import AVFoundation
import ExpoModulesCore
import Foundation

public final class PcmRecorderModule: Module {
  private let sampleRate: Double = 16_000
  private let frameSamples: Int = 1_600
  private let frameBytes: Int = 3_200
  private let bytesPerSecond: Double = 32_000
  private let wavHeaderBytes: UInt64 = 44

  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var fileHandle: FileHandle?
  private var activeFilePath: String?
  private var running: Bool = false
  private var paused: Bool = false
  private var bytesWritten: UInt64 = 0
  private var seq: Int = 0
  private var pendingPcm = Data()
  private var pauseTimer: DispatchSourceTimer?

  public func definition() -> ModuleDefinition {
    Name("PcmRecorder")

    Events("onAudioFrame", "onRecorderError")

    AsyncFunction("start") { (rawFilePath: String, title: String) -> [String: Any] in
      try self.startRecording(rawFilePath: rawFilePath, title: title)
    }

    AsyncFunction("pause") {
      self.lock.lock()
      if self.running {
        self.paused = true
      }
      self.lock.unlock()
    }

    AsyncFunction("resume") {
      self.lock.lock()
      if self.running {
        self.paused = false
      }
      self.lock.unlock()
    }

    AsyncFunction("stop") { () -> [String: Any] in
      self.stopRecording(discardFile: false)
    }

    AsyncFunction("discard") { () -> [String: Any] in
      self.stopRecording(discardFile: true)
    }

    Function("isRecording") { () -> Bool in
      self.lock.lock()
      defer { self.lock.unlock() }
      return self.running
    }

    AsyncFunction("packSpeakerSegmentsWavBase64") {
      (rawFilePath: String, speakerSegmentsJson: String) -> [String: Any] in
      try self.packSpeakerSegments(rawFilePath: rawFilePath, speakerSegmentsJson: speakerSegmentsJson)
    }

    OnDestroy {
      _ = self.stopRecording(discardFile: false)
    }
  }

  private func normalizePath(_ rawPath: String) -> String {
    if rawPath.hasPrefix("file://") {
      return URL(string: rawPath)?.path ?? String(rawPath.dropFirst("file://".count))
    }
    return rawPath
  }

  private func startRecording(rawFilePath: String, title _: String) throws -> [String: Any] {
    _ = stopRecording(discardFile: false)

    let cleanPath = normalizePath(rawFilePath)
    let fileURL = URL(fileURLWithPath: cleanPath)
    try FileManager.default.createDirectory(
      at: fileURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    if FileManager.default.fileExists(atPath: cleanPath) {
      try FileManager.default.removeItem(atPath: cleanPath)
    }
    FileManager.default.createFile(atPath: cleanPath, contents: buildWavHeader(dataBytes: 0))
    let handle = try FileHandle(forUpdating: fileURL)
    handle.seekToEndOfFile()

    let session = AVAudioSession.sharedInstance()
    try session.setCategory(
      .playAndRecord,
      mode: .measurement,
      options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .mixWithOthers]
    )
    try session.setActive(true)

    let audioEngine = AVAudioEngine()
    let inputNode = audioEngine.inputNode
    let inputFormat = inputNode.outputFormat(forBus: 0)

    guard let targetFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: sampleRate,
      channels: 1,
      interleaved: true
    ) else {
      handle.closeFile()
      throw NSError(domain: "PcmRecorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create 16kHz mono format"])
    }

    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      handle.closeFile()
      throw NSError(domain: "PcmRecorder", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create AVAudioConverter"])
    }

    lock.lock()
    engine = audioEngine
    fileHandle = handle
    activeFilePath = cleanPath
    bytesWritten = 0
    seq = 0
    pendingPcm.removeAll(keepingCapacity: true)
    paused = false
    running = true
    lock.unlock()

    let silenceB64 = Data(count: frameBytes).base64EncodedString()

    inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
      guard let self = self else { return }

      self.lock.lock()
      let isRunning = self.running
      let isPaused = self.paused
      self.lock.unlock()
      if !isRunning { return }

      let ratio = self.sampleRate / max(1.0, inputFormat.sampleRate)
      let outCapacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 64
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else {
        return
      }

      var provided = false
      var convError: NSError?
      let status = converter.convert(to: converted, error: &convError) { _, outStatus in
        if provided {
          outStatus.pointee = .noDataNow
          return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return buffer
      }

      if status == .error || convError != nil {
        return
      }

      let frameLen = Int(converted.frameLength)
      guard frameLen > 0, let int16Ptr = converted.int16ChannelData?[0] else { return }
      let byteCount = frameLen * MemoryLayout<Int16>.size
      let chunk = Data(bytes: int16Ptr, count: byteCount)

      self.lock.lock()
      if !self.running {
        self.lock.unlock()
        return
      }
      self.pendingPcm.append(chunk)
      var framesToEmit: [(Data, Double, Bool, Double, Int)] = []

      while self.pendingPcm.count >= self.frameBytes {
        let frame = self.pendingPcm.subdata(in: 0..<self.frameBytes)
        self.pendingPcm.removeSubrange(0..<self.frameBytes)
        self.seq += 1
        if isPaused {
          let recSecs = Double(self.bytesWritten) / self.bytesPerSecond
          framesToEmit.append((Data(), 0.0, true, recSecs, self.seq))
        } else {
          self.fileHandle?.write(frame)
          self.bytesWritten += UInt64(self.frameBytes)
          let recSecs = Double(self.bytesWritten) / self.bytesPerSecond
          let rms = self.computeNormalizedLevel(frame)
          framesToEmit.append((frame, rms, false, recSecs, self.seq))
        }
      }
      self.lock.unlock()

      for (frameData, rms, framePaused, recSecs, frameSeq) in framesToEmit {
        let b64 = framePaused ? silenceB64 : frameData.base64EncodedString()
        self.sendEvent("onAudioFrame", [
          "pcmBase64": b64,
          "rms": rms,
          "paused": framePaused,
          "recordingSeconds": recSecs,
          "seq": frameSeq
        ])
      }
    }

    audioEngine.prepare()
    try audioEngine.start()

    return [
      "filePath": cleanPath,
      "sampleRate": Int(sampleRate)
    ]
  }

  private func stopRecording(discardFile: Bool) -> [String: Any] {
    lock.lock()
    let wasRunning = running
    running = false
    paused = false
    let audioEngine = engine
    engine = nil
    let handle = fileHandle
    fileHandle = nil
    let finalPath = activeFilePath ?? ""
    activeFilePath = nil
    let finalBytes = bytesWritten
    pendingPcm.removeAll()
    pauseTimer?.cancel()
    pauseTimer = nil
    lock.unlock()

    if let audioEngine = audioEngine {
      audioEngine.inputNode.removeTap(onBus: 0)
      audioEngine.stop()
    }

    if let handle = handle {
      if !discardFile && wasRunning {
        handle.seek(toFileOffset: 0)
        handle.write(buildWavHeader(dataBytes: finalBytes))
        try? handle.synchronize()
      }
      handle.closeFile()
    }

    if discardFile && !finalPath.isEmpty {
      try? FileManager.default.removeItem(atPath: finalPath)
    }

    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

    return [
      "filePath": discardFile ? "" : finalPath,
      "durationSeconds": Double(finalBytes) / bytesPerSecond,
      "bytesWritten": Int(finalBytes)
    ]
  }

  private func packSpeakerSegments(
    rawFilePath: String,
    speakerSegmentsJson: String
  ) throws -> [String: Any] {
    let cleanPath = normalizePath(rawFilePath)
    let url = URL(fileURLWithPath: cleanPath)
    let reader = try FileHandle(forReadingFrom: url)
    defer { reader.closeFile() }

    let attrs = try FileManager.default.attributesOfItem(atPath: cleanPath)
    let fileLen = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
    let availablePcmBytes = fileLen > wavHeaderBytes ? fileLen - wavHeaderBytes : 0

    guard let jsonData = speakerSegmentsJson.data(using: .utf8),
          let inputMap = try JSONSerialization.jsonObject(with: jsonData) as? [String: [[String: Any]]] else {
      throw NSError(domain: "PcmRecorder", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid speakerSegmentsJson"])
    }

    var remapped: [String: [[String: Double]]] = [:]
    var pcmOut = Data()
    var outCursorSamples: UInt64 = 0

    for (speaker, segments) in inputMap {
      var speakerRemapped: [[String: Double]] = []
      for seg in segments {
        let startSec = max(0.0, (seg["start"] as? Double) ?? 0.0)
        let endSec = max(startSec, (seg["end"] as? Double) ?? startSec)
        let startByte = min(UInt64(startSec * sampleRate) * 2, availablePcmBytes)
        let endByte = min(max(startByte, UInt64(endSec * sampleRate) * 2), availablePcmBytes)
        let sliceLen = Int(endByte - startByte)
        if sliceLen < 2 { continue }

        try reader.seek(toOffset: wavHeaderBytes + startByte)
        let readData = reader.readData(ofLength: sliceLen)
        let evenLen = readData.count - (readData.count % 2)
        if evenLen < 2 { continue }
        pcmOut.append(readData.prefix(evenLen))

        let segStartOut = Double(outCursorSamples) / sampleRate
        outCursorSamples += UInt64(evenLen / 2)
        let segEndOut = Double(outCursorSamples) / sampleRate
        speakerRemapped.append(["start": segStartOut, "end": segEndOut])
      }
      if !speakerRemapped.isEmpty {
        remapped[speaker] = speakerRemapped
      }
    }

    var wav = buildWavHeader(dataBytes: UInt64(pcmOut.count))
    wav.append(pcmOut)
    let remappedJsonData = try JSONSerialization.data(withJSONObject: remapped)
    let remappedJson = String(data: remappedJsonData, encoding: .utf8) ?? "{}"

    return [
      "wavBase64": wav.base64EncodedString(),
      "segmentsBySpeakerJson": remappedJson,
      "totalSeconds": Double(outCursorSamples) / sampleRate
    ]
  }

  private func buildWavHeader(dataBytes: UInt64) -> Data {
    let clamped = UInt32(min(dataBytes, UInt64(UInt32.max - 36)))
    var data = Data()
    data.append("RIFF".data(using: .ascii)!)
    var riffSize = (36 + clamped).littleEndian
    data.append(Data(bytes: &riffSize, count: 4))
    data.append("WAVE".data(using: .ascii)!)
    data.append("fmt ".data(using: .ascii)!)
    var fmtSize = UInt32(16).littleEndian
    data.append(Data(bytes: &fmtSize, count: 4))
    var audioFormat = UInt16(1).littleEndian
    data.append(Data(bytes: &audioFormat, count: 2))
    var numChannels = UInt16(1).littleEndian
    data.append(Data(bytes: &numChannels, count: 2))
    var sr = UInt32(16_000).littleEndian
    data.append(Data(bytes: &sr, count: 4))
    var byteRate = UInt32(32_000).littleEndian
    data.append(Data(bytes: &byteRate, count: 4))
    var blockAlign = UInt16(2).littleEndian
    data.append(Data(bytes: &blockAlign, count: 2))
    var bitsPerSample = UInt16(16).littleEndian
    data.append(Data(bytes: &bitsPerSample, count: 2))
    data.append("data".data(using: .ascii)!)
    var dataSize = clamped.littleEndian
    data.append(Data(bytes: &dataSize, count: 4))
    return data
  }

  private func computeNormalizedLevel(_ pcm: Data) -> Double {
    let sampleCount = pcm.count / 2
    guard sampleCount > 0 else { return 0.0 }
    var sumSq: Double = 0.0
    pcm.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<sampleCount {
        let s = Double(samples[i]) / 32768.0
        sumSq += s * s
      }
    }
    let rms = sqrt(sumSq / Double(sampleCount))
    if rms <= 1e-6 { return 0.0 }
    let db = 20.0 * log10(rms)
    return min(1.0, max(0.0, (db + 60.0) / 60.0))
  }
}
