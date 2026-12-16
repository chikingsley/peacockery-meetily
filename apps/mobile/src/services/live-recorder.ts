import { Paths, Directory, File } from "expo-file-system";
import {
  createLineBuilderConfig,
  LineBuilder,
  modelSupportsLiveDiarization,
  speakerLabelsForSession,
  type CaptionTranslationMode,
  type RealtimeConnection,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  base64ToUint8Array,
  getPcmRecorderModule,
  type AudioFrameEvent,
} from "../../modules/pcm-recorder";
import {
  createMeeting,
  deleteMeeting,
  finishMeeting,
  insertTranscriptRow,
  type TranscriptRow,
} from "../db/database";
import { prefetchCommittedLine } from "./translations";
import { SpeakerAliasMap } from "./speaker-aliases";
import {
  identifyMeetingSpeakers,
  type AutoNamedSpeaker,
  type SuggestedSpeakerMatch,
} from "./voiceprints";

export type LiveSessionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "fallback"
  | "offline"
  | "stopping";

export interface LivePreviewState {
  speaker: string | null;
  text: string;
}

export interface LiveRecorderCallbacks {
  onStatusChange: (status: LiveSessionStatus, activeModel: string, message?: string | null) => void;
  onAudioLevel: (rms: number, recordingSeconds: number) => void;
  onPreview: (preview: LivePreviewState | null) => void;
  onCommittedLine: (row: TranscriptRow) => void;
  onSpeakersAutoNamed: (autoNamed: AutoNamedSpeaker[]) => void;
  onSpeakerSuggestions: (suggestions: SuggestedSpeakerMatch[]) => void;
  onError: (message: string) => void;
}

const MAX_BUFFERED_FRAMES = 300; // 30s at 100ms per frame
const NOVA_FALLBACK_MODEL = "deepgram-nova-3";

function formatLocalWallClock(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export class LiveRecordingController {
  private meetingId: string | null = null;
  private audioPath: string | null = null;
  private activeModel = "elevenlabs-scribe_v3";
  private primaryModel = "elevenlabs-scribe_v3";
  private novaFallbackEnabled = true;
  private language = "auto";
  private meLabel = "Me";
  private client: VoiceApiClient | null = null;
  private translationMode: CaptionTranslationMode = "both";

  private wsConn: RealtimeConnection | null = null;
  private lineBuilder: LineBuilder | null = null;
  private frameSub: { remove(): void } | null = null;
  private errSub: { remove(): void } | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingFrames: Uint8Array[] = [];
  private sentSeconds = 0;
  private recordingSeconds = 0;
  private sequence = 0;
  private sessionFailures = 0;
  private isPaused = false;
  private isStopping = false;
  private isRunning = false;

  private committedRows: TranscriptRow[] = [];
  private speakerAliases = new SpeakerAliasMap();
  private speakerNumberOffset = 0;
  private probedTiers = new Map<string, number>();
  private voiceprintProbeInFlight = false;
  private lastProbeCheckMs = 0;

  constructor(private readonly callbacks: LiveRecorderCallbacks) {}

  setTranslationMode(mode: CaptionTranslationMode): void {
    this.translationMode = mode;
  }

  getMeetingId(): string | null {
    return this.meetingId;
  }

  getAudioPath(): string | null {
    return this.audioPath;
  }

  getCommittedRows(): TranscriptRow[] {
    return this.committedRows;
  }

  resolveSpeaker(rawSpeaker: string | null): string | null {
    return this.speakerAliases.resolve(rawSpeaker);
  }

  updateSpeakerLocally(fromSpeaker: string, toSpeaker: string): void {
    const trimmed = this.speakerAliases.rename(fromSpeaker, toSpeaker);
    if (!trimmed) return;
    this.committedRows = this.committedRows.map((row) =>
      row.speaker === fromSpeaker ? { ...row, speaker: trimmed } : row
    );
  }

  async start(params: {
    title: string;
    client: VoiceApiClient | null;
    liveModel: string;
    novaFallback: boolean;
    language: string;
    meLabel: string;
    translationMode: CaptionTranslationMode;
  }): Promise<{ meetingId: string; audioPath: string }> {
    if (this.isRunning) {
      throw new Error("A recording is already active.");
    }

    const meetingId = `mtg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const recordingsDir = new Directory(Paths.document, "recordings");
    if (!recordingsDir.exists) {
      recordingsDir.create({ intermediates: true });
    }
    const wavFile = new File(recordingsDir, `${meetingId}.wav`);
    const audioPath = wavFile.uri;

    this.meetingId = meetingId;
    this.audioPath = audioPath;
    this.client = params.client;
    this.primaryModel = params.liveModel;
    this.activeModel = params.liveModel;
    this.novaFallbackEnabled = params.novaFallback;
    this.language = params.language;
    this.meLabel = params.meLabel;
    this.translationMode = params.translationMode;

    this.pendingFrames = [];
    this.sentSeconds = 0;
    this.recordingSeconds = 0;
    this.sequence = 0;
    this.sessionFailures = 0;
    this.isPaused = false;
    this.isStopping = false;
    this.isRunning = true;
    this.committedRows = [];
    this.speakerAliases.clear();
    this.speakerNumberOffset = 0;
    this.probedTiers.clear();
    this.voiceprintProbeInFlight = false;
    this.lastProbeCheckMs = 0;

    await createMeeting({
      id: meetingId,
      title: params.title,
      audio_path: audioPath,
      live_model: params.liveModel,
    });

    const recorder = getPcmRecorderModule();
    this.frameSub = recorder.addListener("onAudioFrame", (ev) => {
      this.handleAudioFrame(ev);
    });
    this.errSub = recorder.addListener("onRecorderError", (ev) => {
      this.callbacks.onError(ev.message);
    });

    try {
      const started = await recorder.start(audioPath, params.title);
      this.audioPath = started.filePath;
    } catch (error) {
      this.cleanupListeners();
      this.isRunning = false;
      await deleteMeeting(meetingId).catch(() => {});
      this.meetingId = null;
      this.audioPath = null;
      throw error;
    }

    if (this.client) {
      this.connectRealtime(this.activeModel, 0);
    } else {
      this.callbacks.onStatusChange(
        "offline",
        this.activeModel,
        "No API key configured. Recording audio locally."
      );
    }

    this.tickTimer = setInterval(() => {
      if (!this.isRunning || this.isStopping) return;
      if (this.lineBuilder) {
        const updates = this.lineBuilder.tick(this.sentSeconds);
        this.applyLineUpdates(updates);
      }
      this.maybeTriggerLiveVoiceprintProbe();
    }, 500);

    return { meetingId, audioPath: this.audioPath };
  }

  async pause(): Promise<void> {
    if (!this.isRunning || this.isPaused) return;
    this.isPaused = true;
    await getPcmRecorderModule().pause();
  }

  async resume(): Promise<void> {
    if (!this.isRunning || !this.isPaused) return;
    this.isPaused = false;
    await getPcmRecorderModule().resume();
  }

  async stop(finalTitle?: string): Promise<{
    meetingId: string;
    audioPath: string;
    durationSeconds: number;
  }> {
    if (!this.isRunning || !this.meetingId) {
      throw new Error("No active recording to stop.");
    }
    this.isStopping = true;
    this.callbacks.onStatusChange("stopping", this.activeModel, "Finishing transcript…");

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    const stopped = await getPcmRecorderModule().stop();
    this.cleanupListeners();

    if (this.wsConn) {
      try {
        await this.wsConn.finish(8_000);
      } catch {
        this.wsConn.close();
      }
      this.wsConn = null;
    }

    if (this.lineBuilder) {
      const remaining = this.lineBuilder.finish(this.sentSeconds);
      this.applyLineUpdates(remaining);
      this.lineBuilder = null;
    }

    const meetingId = this.meetingId;
    const audioPath = stopped.filePath || this.audioPath || "";
    const durationSeconds = stopped.durationSeconds || this.recordingSeconds;

    await finishMeeting(meetingId, durationSeconds, audioPath, finalTitle);

    this.isRunning = false;
    this.isStopping = false;
    this.isPaused = false;
    this.speakerAliases.clear();
    this.callbacks.onPreview(null);
    this.callbacks.onStatusChange("idle", this.primaryModel, null);

    return { meetingId, audioPath, durationSeconds };
  }

  async discard(): Promise<void> {
    if (!this.isRunning || !this.meetingId) return;
    this.isStopping = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    await getPcmRecorderModule().discard().catch(() => {});
    this.cleanupListeners();

    if (this.wsConn) {
      this.wsConn.close();
      this.wsConn = null;
    }
    this.lineBuilder = null;

    const meetingId = this.meetingId;
    this.meetingId = null;
    this.audioPath = null;
    this.committedRows = [];
    this.speakerAliases.clear();
    this.isRunning = false;
    this.isStopping = false;
    this.isPaused = false;

    await deleteMeeting(meetingId).catch(() => {});
    this.callbacks.onPreview(null);
    this.callbacks.onStatusChange("idle", this.primaryModel, null);
  }

  private cleanupListeners(): void {
    this.frameSub?.remove();
    this.frameSub = null;
    this.errSub?.remove();
    this.errSub = null;
  }

  private connectRealtime(model: string, sessionOffset: number): void {
    if (!this.client || !this.meetingId || this.isStopping) {
      return;
    }

    this.activeModel = model;
    const diarize = modelSupportsLiveDiarization(model);
    const speakers = speakerLabelsForSession(
      "mixed",
      "mixed",
      diarize,
      this.meLabel,
      "Them"
    );
    this.lineBuilder = new LineBuilder(
      createLineBuilderConfig("mixed", model, speakers, {
        sessionOffset,
        speakerNumberOffset: this.speakerNumberOffset,
      })
    );

    const statusKind: LiveSessionStatus =
      model !== this.primaryModel ? "fallback" : sessionOffset > 0 ? "reconnecting" : "connecting";
    this.callbacks.onStatusChange(
      statusKind,
      model,
      model !== this.primaryModel ? "Switched to Nova-3 fallback" : "Connecting live speech…"
    );

    const conn = this.client.openRealtime(
      {
        model,
        sampleRate: 16_000,
        language: this.language,
        diarize,
        clientSessionId: this.meetingId,
      },
      {
        onOpen: () => {
          if (this.wsConn !== conn) return;
          console.info(`[MeetilyLive] ws.open model=${model} diarize=${diarize}`);
          this.sessionFailures = 0;
          this.callbacks.onStatusChange(
            model !== this.primaryModel ? "fallback" : "live",
            model,
            null
          );
          this.flushPendingFrames();
        },
        onEvent: (event) => {
          if (this.wsConn !== conn || !this.lineBuilder) return;
          if (event.type === "session.started") {
            console.info(
              `[MeetilyLive] session.started model=${model} sessionId=${event.sessionId}`
            );
          } else if (event.type === "session.completed") {
            console.info(`[MeetilyLive] session.completed model=${model}`);
          } else if (event.type === "session.failed") {
            console.warn(
              `[MeetilyLive] session.failed model=${model} code=${event.error.code} message=${event.error.message}`
            );
          }
          const updates = this.lineBuilder.onEvent(event, this.sentSeconds);
          this.applyLineUpdates(updates);
          if (event.type === "session.failed") {
            this.handleRealtimeDisconnect(
              event.error.message || "Realtime session failed"
            );
          }
        },
        onError: (err) => {
          if (this.wsConn !== conn) return;
          console.warn(`[MeetilyLive] ws.error model=${model}: ${err.message}`);
          this.handleRealtimeDisconnect(err.message);
        },
        onClose: (info) => {
          if (this.wsConn !== conn) return;
          console.info(
            `[MeetilyLive] ws.close model=${model} code=${info?.code ?? 0}`
          );
          if (!this.isStopping && this.isRunning) {
            this.handleRealtimeDisconnect("Live connection interrupted");
          }
        },
      }
    );

    this.wsConn = conn;
  }

  private handleRealtimeDisconnect(reason: string): void {
    if (this.isStopping || !this.isRunning) return;

    if (this.wsConn) {
      const old = this.wsConn;
      this.wsConn = null;
      old.close();
    }
    if (this.lineBuilder) {
      const flushed = this.lineBuilder.finish(this.sentSeconds);
      this.applyLineUpdates(flushed);
      this.speakerNumberOffset += this.lineBuilder.numberedSpeakerCount();
      this.lineBuilder = null;
    }

    this.sessionFailures += 1;
    let nextModel = this.activeModel;
    if (
      this.novaFallbackEnabled &&
      this.activeModel !== NOVA_FALLBACK_MODEL &&
      this.sessionFailures >= 2
    ) {
      nextModel = NOVA_FALLBACK_MODEL;
    }

    this.callbacks.onStatusChange(
      "reconnecting",
      nextModel,
      `${reason}. Reconnecting…`
    );

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    const backoffMs = Math.min(8_000, 1_000 * this.sessionFailures);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isRunning && !this.isStopping) {
        this.connectRealtime(nextModel, this.recordingSeconds);
      }
    }, backoffMs);
  }

  private handleAudioFrame(event: AudioFrameEvent): void {
    if (!this.isRunning || this.isStopping) return;

    this.recordingSeconds = event.recordingSeconds;
    this.callbacks.onAudioLevel(event.rms, event.recordingSeconds);

    const frame = base64ToUint8Array(event.pcmBase64);
    if (frame.byteLength === 0) return;

    if (this.wsConn && this.wsConn.isOpen()) {
      this.flushPendingFrames();
      const ok = this.wsConn.sendPcm(frame);
      if (ok) {
        if (!event.paused) {
          this.sentSeconds = event.recordingSeconds;
        }
        return;
      }
    }

    // Queue while connecting/reconnecting (cap at 30s).
    if (!event.paused) {
      this.pendingFrames.push(frame);
      if (this.pendingFrames.length > MAX_BUFFERED_FRAMES) {
        this.pendingFrames.shift();
      }
    }
  }

  private flushPendingFrames(): void {
    if (!this.wsConn || !this.wsConn.isOpen()) return;
    while (this.pendingFrames.length > 0) {
      const next = this.pendingFrames[0];
      if (!this.wsConn.sendPcm(next)) {
        break;
      }
      this.pendingFrames.shift();
    }
  }

  private applyLineUpdates(
    updates: ReturnType<LineBuilder["onEvent"]>
  ): void {
    if (!this.meetingId) return;

    for (const upd of updates) {
      const resolvedSpeaker = this.resolveSpeaker(upd.speaker);
      if (upd.kind === "preview") {
        this.callbacks.onPreview(
          upd.text ? { speaker: resolvedSpeaker, text: upd.text } : null
        );
      } else {
        const seq = this.sequence++;
        const row: TranscriptRow = {
          id: `${this.meetingId}_live_${seq}`,
          meeting_id: this.meetingId,
          source: "live",
          speaker: resolvedSpeaker,
          transcript: upd.text,
          timestamp: formatLocalWallClock(),
          audio_start_time: upd.start,
          audio_end_time: upd.end,
          duration: Math.max(0, upd.end - upd.start),
          sequence: seq,
        };
        this.committedRows.push(row);
        void insertTranscriptRow(row).catch(() => {});
        prefetchCommittedLine(this.client, row.transcript, this.translationMode);
        this.callbacks.onCommittedLine(row);
      }
    }
  }

  private maybeTriggerLiveVoiceprintProbe(): void {
    if (
      this.voiceprintProbeInFlight ||
      !this.client ||
      !this.meetingId ||
      !this.audioPath ||
      this.committedRows.length === 0
    ) {
      return;
    }

    const now = Date.now();
    if (now - this.lastProbeCheckMs < 2_500) {
      return;
    }
    this.lastProbeCheckMs = now;
    this.voiceprintProbeInFlight = true;

    const meetingId = this.meetingId;
    const audioPath = this.audioPath;
    const rowsSnapshot = [...this.committedRows];

    void identifyMeetingSpeakers({
      client: this.client,
      meetingId,
      audioPath,
      rows: rowsSnapshot,
      isLiveProbe: true,
      alreadyProbedTiers: this.probedTiers,
      selfCanonical: this.meLabel,
    })
      .then((result) => {
        if (!this.isRunning || this.meetingId !== meetingId) {
          return;
        }
        for (const p of result.probedSpeakers) {
          this.probedTiers.set(p.speaker, p.tier);
        }
        if (result.autoNamed.length > 0) {
          for (const item of result.autoNamed) {
            this.updateSpeakerLocally(item.speaker, item.matchedName);
          }
          this.callbacks.onSpeakersAutoNamed(result.autoNamed);
        }
        if (result.suggestions.length > 0) {
          this.callbacks.onSpeakerSuggestions(result.suggestions);
        }
      })
      .catch(() => {
        // Live voiceprint identification is non-fatal; user can also tap Identify later.
      })
      .finally(() => {
        this.voiceprintProbeInFlight = false;
      });
  }
}
