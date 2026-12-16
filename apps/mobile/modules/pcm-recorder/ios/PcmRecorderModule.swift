import AVFoundation
import ExpoModulesCore
import Foundation

public final class PcmRecorderModule: Module {
  private let captureSampleRate: Double = 48_000
  private let streamSampleRate: Double = 16_000
  private let decimationFactor: Int = 3
  private let captureFrameSamples: Int = 4_800
  private let captureFrameBytes: Int = 9_600
  private let streamFrameBytes: Int = 3_200
  private let fileBytesPerSecond: Double = 96_000
  private let wavHeaderBytes: UInt64 = 44

  private let lock = NSLock()
  private let writerQueue = DispatchQueue(label: "studio.peacockery.meetily.wavWriter", qos: .utility)
  private var engine: AVAudioEngine?
  private var fileHandle: FileHandle?
  private var activeFilePath: String?
  private var running: Bool = false
  private var paused: Bool = false
  private var captureGeneration: UInt64 = 0
  private var writerGeneration: UInt64 = 0
  private var bytesWritten: UInt64 = 0
  private var writeErrorReported: Bool = false
  private var seq: Int = 0
  private var pendingPcm = Data()
  private var pausedAccumBytes: Int = 0
  private var decimator = Decimator3x()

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
        self.pendingPcm.removeAll(keepingCapacity: true)
        self.pausedAccumBytes = 0
        self.decimator.reset()
      }
      self.lock.unlock()
    }

    AsyncFunction("resume") {
      self.lock.lock()
      if self.running {
        self.paused = false
        self.pendingPcm.removeAll(keepingCapacity: true)
        self.pausedAccumBytes = 0
        self.decimator.reset()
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
    let initialHeader = buildWavHeader(dataBytes: 0, sampleRate: UInt32(captureSampleRate), channels: 1)
    FileManager.default.createFile(atPath: cleanPath, contents: initialHeader)
    let handle = try FileHandle(forUpdating: fileURL)
    handle.seekToEndOfFile()

    let session = AVAudioSession.sharedInstance()
    try session.setCategory(
      .playAndRecord,
      mode: .measurement,
      options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .mixWithOthers]
    )
    try? session.setPreferredSampleRate(captureSampleRate)
    try session.setActive(true)

    let audioEngine = AVAudioEngine()
    let inputNode = audioEngine.inputNode
    let inputFormat = inputNode.outputFormat(forBus: 0)

    guard let targetFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: captureSampleRate,
      channels: 1,
      interleaved: true
    ) else {
      handle.closeFile()
      throw NSError(domain: "PcmRecorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create 48kHz mono format"])
    }

    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      handle.closeFile()
      throw NSError(domain: "PcmRecorder", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create AVAudioConverter"])
    }

    lock.lock()
    captureGeneration &+= 1
    let tapGeneration = captureGeneration
    engine = audioEngine
    fileHandle = handle
    activeFilePath = cleanPath
    bytesWritten = 0
    seq = 0
    pendingPcm.removeAll(keepingCapacity: true)
    pausedAccumBytes = 0
    decimator.reset()
    paused = false
    running = true
    lock.unlock()

    writerQueue.sync {
      self.writerGeneration = tapGeneration
      self.writeErrorReported = false
    }

    let silenceB64 = Data(count: streamFrameBytes).base64EncodedString()

    inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
      guard let self = self else { return }

      self.lock.lock()
      let isActive = self.running && self.captureGeneration == tapGeneration
      self.lock.unlock()
      if !isActive { return }

      let ratio = self.captureSampleRate / max(1.0, inputFormat.sampleRate)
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
      if !self.running || self.captureGeneration != tapGeneration {
        self.lock.unlock()
        return
      }
      let currentlyPaused = self.paused
      var framesToEmit: [(Data, Double, Bool, Double, Int)] = []
      var framesToWrite: [Data] = []
      let currentHandle = self.fileHandle

      if currentlyPaused {
        self.pausedAccumBytes += chunk.count
        while self.pausedAccumBytes >= self.captureFrameBytes {
          self.pausedAccumBytes -= self.captureFrameBytes
          self.seq += 1
          let recSecs = Double(self.bytesWritten) / self.fileBytesPerSecond
          framesToEmit.append((Data(), 0.0, true, recSecs, self.seq))
        }
      } else {
        self.pendingPcm.append(chunk)
        while self.pendingPcm.count >= self.captureFrameBytes {
          let frame48k = self.pendingPcm.subdata(in: 0..<self.captureFrameBytes)
          self.pendingPcm.removeSubrange(0..<self.captureFrameBytes)
          self.seq += 1
          framesToWrite.append(frame48k)
          self.bytesWritten += UInt64(self.captureFrameBytes)
          let recSecs = Double(self.bytesWritten) / self.fileBytesPerSecond
          let frame16k = self.decimator.downsamplePcm16(frame48k)
          let rms = self.computeNormalizedLevel(frame16k)
          framesToEmit.append((frame16k, rms, false, recSecs, self.seq))
        }
      }
      self.lock.unlock()

      if !framesToWrite.isEmpty, let fh = currentHandle {
        self.writerQueue.async {
          guard self.writerGeneration == tapGeneration else { return }
          for f in framesToWrite {
            do {
              try fh.write(contentsOf: f)
            } catch {
              if !self.writeErrorReported {
                self.writeErrorReported = true
                self.sendEvent("onRecorderError", [
                  "message": "Audio disk write failed: \(error.localizedDescription)"
                ])
              }
              break
            }
          }
        }
      }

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
      "sampleRate": Int(captureSampleRate)
    ]
  }

  private func stopRecording(discardFile: Bool) -> [String: Any] {
    lock.lock()
    let wasRunning = running
    running = false
    paused = false
    captureGeneration &+= 1
    let audioEngine = engine
    engine = nil
    let handle = fileHandle
    fileHandle = nil
    let finalPath = activeFilePath ?? ""
    activeFilePath = nil
    pendingPcm.removeAll()
    pausedAccumBytes = 0
    decimator.reset()
    lock.unlock()

    if let audioEngine = audioEngine {
      audioEngine.inputNode.removeTap(onBus: 0)
      audioEngine.stop()
    }

    writerQueue.sync {
      self.writerGeneration &+= 1
    }

    var verifiedBytes: UInt64 = 0
    if let handle = handle {
      if !discardFile && wasRunning {
        let fileLen = handle.seekToEndOfFile()
        let rawDataBytes = fileLen > wavHeaderBytes ? (fileLen - wavHeaderBytes) : 0
        verifiedBytes = rawDataBytes - (rawDataBytes % 2)
        try? handle.seek(toOffset: 0)
        try? handle.write(
          contentsOf: buildWavHeader(dataBytes: verifiedBytes, sampleRate: UInt32(captureSampleRate), channels: 1)
        )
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
      "durationSeconds": Double(verifiedBytes) / fileBytesPerSecond,
      "bytesWritten": Int(verifiedBytes),
      "droppedFrames": 0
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

    var fileSampleRate: Double = streamSampleRate
    var fileChannels: Int = 1
    if fileLen >= wavHeaderBytes {
      try reader.seek(toOffset: 0)
      let hdr = reader.readData(ofLength: Int(wavHeaderBytes))
      if hdr.count >= 28,
         String(data: hdr.subdata(in: 0..<4), encoding: .ascii) == "RIFF",
         String(data: hdr.subdata(in: 8..<12), encoding: .ascii) == "WAVE" {
        let ch = hdr.withUnsafeBytes { raw -> UInt16 in
          raw.load(fromByteOffset: 22, as: UInt16.self).littleEndian
        }
        let sr = hdr.withUnsafeBytes { raw -> UInt32 in
          raw.load(fromByteOffset: 24, as: UInt32.self).littleEndian
        }
        if ch >= 1 && ch <= 2 {
          fileChannels = Int(ch)
        }
        if sr >= 8_000 && sr <= 192_000 {
          fileSampleRate = Double(sr)
        }
      }
    }

    guard let jsonData = speakerSegmentsJson.data(using: .utf8),
          let inputMap = try JSONSerialization.jsonObject(with: jsonData) as? [String: [[String: Any]]] else {
      throw NSError(domain: "PcmRecorder", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid speakerSegmentsJson"])
    }

    let bytesPerFrame = UInt64(fileChannels * 2)
    var remapped: [String: [[String: Double]]] = [:]
    var pcmOut = Data()
    var outCursorSamples: UInt64 = 0

    for (speaker, segments) in inputMap {
      var speakerRemapped: [[String: Double]] = []
      for seg in segments {
        let startSec = max(0.0, (seg["start"] as? Double) ?? 0.0)
        let endSec = max(startSec, (seg["end"] as? Double) ?? startSec)
        let rawStart = UInt64(startSec * fileSampleRate) * bytesPerFrame
        let rawEnd = UInt64(endSec * fileSampleRate) * bytesPerFrame
        let startByte = min(rawStart - (rawStart % bytesPerFrame), availablePcmBytes)
        let endByte = min(max(startByte, rawEnd - (rawEnd % bytesPerFrame)), availablePcmBytes)
        let sliceLen = Int(endByte - startByte)
        if sliceLen < Int(bytesPerFrame) { continue }

        try reader.seek(toOffset: wavHeaderBytes + startByte)
        let readData = reader.readData(ofLength: sliceLen)
        let alignedLen = readData.count - (readData.count % Int(bytesPerFrame))
        if alignedLen < Int(bytesPerFrame) { continue }

        let alignedData = readData.prefix(alignedLen)
        let monoData = fileChannels == 1 ? Data(alignedData) : mixToMonoPcm16(Data(alignedData), channels: fileChannels)

        let out16k: Data
        if Int(fileSampleRate) == Int(streamSampleRate) {
          out16k = monoData
        } else if Int(fileSampleRate) == Int(captureSampleRate) {
          var dec = Decimator3x()
          out16k = dec.downsamplePcm16(monoData)
        } else {
          out16k = resampleMonoLinearPcm16(monoData, srcRate: fileSampleRate, dstRate: streamSampleRate)
        }

        if out16k.count < 2 { continue }
        pcmOut.append(out16k)

        let segStartOut = Double(outCursorSamples) / streamSampleRate
        outCursorSamples += UInt64(out16k.count / 2)
        let segEndOut = Double(outCursorSamples) / streamSampleRate
        speakerRemapped.append(["start": segStartOut, "end": segEndOut])
      }
      if !speakerRemapped.isEmpty {
        remapped[speaker] = speakerRemapped
      }
    }

    var wav = buildWavHeader(dataBytes: UInt64(pcmOut.count), sampleRate: UInt32(streamSampleRate), channels: 1)
    wav.append(pcmOut)
    let remappedJsonData = try JSONSerialization.data(withJSONObject: remapped)
    let remappedJson = String(data: remappedJsonData, encoding: .utf8) ?? "{}"

    return [
      "wavBase64": wav.base64EncodedString(),
      "segmentsBySpeakerJson": remappedJson,
      "totalSeconds": Double(outCursorSamples) / streamSampleRate
    ]
  }

  private func buildWavHeader(dataBytes: UInt64, sampleRate: UInt32, channels: UInt16) -> Data {
    let clamped = UInt32(min(dataBytes, UInt64(UInt32.max - 36)))
    let blockAlign = channels * 2
    let byteRate = sampleRate * UInt32(blockAlign)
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
    var numChannels = channels.littleEndian
    data.append(Data(bytes: &numChannels, count: 2))
    var sr = sampleRate.littleEndian
    data.append(Data(bytes: &sr, count: 4))
    var br = byteRate.littleEndian
    data.append(Data(bytes: &br, count: 4))
    var ba = blockAlign.littleEndian
    data.append(Data(bytes: &ba, count: 2))
    var bitsPerSample = UInt16(16).littleEndian
    data.append(Data(bytes: &bitsPerSample, count: 2))
    data.append("data".data(using: .ascii)!)
    var dataSize = clamped.littleEndian
    data.append(Data(bytes: &dataSize, count: 4))
    return data
  }

  private func mixToMonoPcm16(_ input: Data, channels: Int) -> Data {
    let frameBytes = channels * 2
    let frames = input.count / frameBytes
    var out = Data(count: frames * 2)
    input.withUnsafeBytes { rawIn in
      out.withUnsafeMutableBytes { rawOut in
        let src = rawIn.bindMemory(to: Int16.self)
        let dst = rawOut.bindMemory(to: Int16.self)
        for f in 0..<frames {
          var sum = 0
          for ch in 0..<channels {
            sum += Int(src[f * channels + ch])
          }
          dst[f] = Int16(clamping: sum / channels)
        }
      }
    }
    return out
  }

  private func resampleMonoLinearPcm16(_ input: Data, srcRate: Double, dstRate: Double) -> Data {
    let inSamples = input.count / 2
    guard inSamples >= 2, srcRate > 0, dstRate > 0 else { return Data() }
    let outSamples = Int((Double(inSamples) * dstRate) / srcRate)
    guard outSamples > 0 else { return Data() }
    var out = Data(count: outSamples * 2)
    let ratio = srcRate / dstRate
    input.withUnsafeBytes { rawIn in
      out.withUnsafeMutableBytes { rawOut in
        let src = rawIn.bindMemory(to: Int16.self)
        let dst = rawOut.bindMemory(to: Int16.self)
        for j in 0..<outSamples {
          let pos = Double(j) * ratio
          let idx = min(inSamples - 2, max(0, Int(pos)))
          let frac = pos - Double(idx)
          let s0 = Double(src[idx])
          let s1 = Double(src[idx + 1])
          dst[j] = Int16(clamping: Int((s0 + (s1 - s0) * frac).rounded()))
        }
      }
    }
    return out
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

  private struct Decimator3x {
    private static let taps = 15
    private static let historyLen = taps - 1
    private static let coeffs: [Double] = {
      let fc = 7_200.0 / 48_000.0
      let half = (taps - 1) / 2
      var raw = [Double](repeating: 0.0, count: taps)
      var sum = 0.0
      for k in 0..<taps {
        let m = k - half
        let sinc = m == 0 ? 2.0 * fc : sin(2.0 * Double.pi * fc * Double(m)) / (Double.pi * Double(m))
        let window = 0.54 - 0.46 * cos(2.0 * Double.pi * Double(k) / Double(taps - 1))
        let v = sinc * window
        raw[k] = v
        sum += v
      }
      return raw.map { $0 / sum }
    }()

    private var history = [Float](repeating: 0, count: Decimator3x.historyLen)

    mutating func reset() {
      for i in 0..<history.count {
        history[i] = 0
      }
    }

    mutating func downsamplePcm16(_ input: Data) -> Data {
      let inSamples = input.count / 2
      let outSamples = inSamples / 3
      guard outSamples > 0 else { return Data() }

      var work = [Float](repeating: 0, count: Decimator3x.historyLen + inSamples)
      for i in 0..<Decimator3x.historyLen {
        work[i] = history[i]
      }

      input.withUnsafeBytes { raw in
        let src = raw.bindMemory(to: Int16.self)
        for i in 0..<inSamples {
          work[Decimator3x.historyLen + i] = Float(Int16(littleEndian: src[i]))
        }
      }

      var out = Data(count: outSamples * 2)
      out.withUnsafeMutableBytes { rawOut in
        let dst = rawOut.bindMemory(to: Int16.self)
        for j in 0..<outSamples {
          let endIdx = Decimator3x.historyLen + j * 3
          var acc = 0.0
          for k in 0..<Decimator3x.taps {
            acc += Decimator3x.coeffs[k] * Double(work[endIdx - k])
          }
          let clamped = Int16(clamping: Int(acc.rounded()))
          dst[j] = clamped.littleEndian
        }
      }

      for i in 0..<Decimator3x.historyLen {
        history[i] = work[inSamples + i]
      }
      return out
    }
  }
}
