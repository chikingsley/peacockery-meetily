import { NativeModule, requireNativeModule } from "expo";
import type { VoiceprintSegment } from "@peacockery-meetily/shared";

export interface AudioFrameEvent {
  pcmBase64: string;
  rms: number;
  paused: boolean;
  recordingSeconds: number;
  seq: number;
}

export interface RecorderErrorEvent {
  message: string;
}

export interface StartRecordingResult {
  filePath: string;
  sampleRate: number;
}

export interface StopRecordingResult {
  filePath: string;
  durationSeconds: number;
  bytesWritten: number;
  droppedFrames?: number;
}

export interface PackedSpeakerSegmentsResult {
  wavBase64: string;
  segmentsBySpeaker: Record<string, VoiceprintSegment[]>;
  totalSeconds: number;
}

type PcmRecorderEvents = {
  onAudioFrame: (event: AudioFrameEvent) => void;
  onRecorderError: (event: RecorderErrorEvent) => void;
};

declare class NativePcmRecorderModule extends NativeModule<PcmRecorderEvents> {
  start(filePath: string, title: string): Promise<StartRecordingResult>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<StopRecordingResult>;
  discard(): Promise<StopRecordingResult>;
  isRecording(): boolean;
  packSpeakerSegmentsWavBase64(
    filePath: string,
    speakerSegmentsJson: string
  ): Promise<{
    wavBase64: string;
    segmentsBySpeakerJson: string;
    totalSeconds: number;
  }>;
}

let cachedModule: NativePcmRecorderModule | null = null;

export function getPcmRecorderModule(): NativePcmRecorderModule {
  if (!cachedModule) {
    cachedModule = requireNativeModule<NativePcmRecorderModule>("PcmRecorder");
  }
  return cachedModule;
}

export async function packSpeakerSegmentsWavBase64(
  filePath: string,
  segmentsBySpeaker: Record<string, VoiceprintSegment[]>
): Promise<PackedSpeakerSegmentsResult> {
  const mod = getPcmRecorderModule();
  const res = await mod.packSpeakerSegmentsWavBase64(
    filePath,
    JSON.stringify(segmentsBySpeaker)
  );
  const parsed = JSON.parse(
    res.segmentsBySpeakerJson || "{}"
  ) as Record<string, VoiceprintSegment[]>;
  return {
    wavBase64: res.wavBase64,
    segmentsBySpeaker: parsed,
    totalSeconds: res.totalSeconds,
  };
}

export { base64ToUint8Array } from "./base64";
