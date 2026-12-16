import {
  createLineBuilderConfig,
  LineBuilder,
  modelSupportsLiveDiarization,
  speakerLabelsForSession,
  type CaptionTranslationMode,
  type LiveSegment,
  type RealtimeConnection,
  type RealtimeEvent,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import { base64ToUint8Array } from "../../modules/pcm-recorder/base64";
import type {
  AudioFrameEvent,
  RecorderErrorEvent,
  StartRecordingResult,
  StopRecordingResult,
} from "../../modules/pcm-recorder";
import type { TranscriptRow } from "../db/database";
import { SpeakerAliasMap } from "./speaker-aliases";
import type {
  AutoNamedSpeaker,
  IdentifySpeakersResult,
  SuggestedSpeakerMatch,
} from "./voiceprint-matcher";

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

export interface StopLiveRecordingResult {
  meetingId: string;
  audioPath: string;
  durationSeconds: number;
  failedTranscriptCount: number;
}

export interface DiscardLiveRecordingResult {
  remoteConfirmed: boolean;
  pendingSessionIds: string[];
  failedCloudSampleIds?: string[];
}

export interface LiveRecorderCallbacks {
  onStatusChange: (
    status: LiveSessionStatus,
    activeModel: string,
    message?: string | null
  ) => void;
  onAudioLevel: (rms: number, recordingSeconds: number) => void;
  onPreview: (preview: LivePreviewState | null) => void;
  onCommittedLine: (row: TranscriptRow) => void;
  onSpeakersAutoNamed: (autoNamed: AutoNamedSpeaker[]) => void;
  onSpeakerSuggestions: (suggestions: SuggestedSpeakerMatch[]) => void;
  onError: (message: string) => void;
}

export interface PcmRecorderLike {
  start(filePath: string, title: string): Promise<StartRecordingResult>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<StopRecordingResult>;
  discard(): Promise<StopRecordingResult>;
  addListener(
    eventName: "onAudioFrame",
    listener: (event: AudioFrameEvent) => void
  ): { remove(): void };
  addListener(
    eventName: "onRecorderError",
    listener: (event: RecorderErrorEvent) => void
  ): { remove(): void };
}

export interface LiveRecorderDeps {
  prepareAudioPath: (meetingId: string) => string;
  deleteAudioFile: (audioPath: string) => Promise<void>;
  getRecorder: () => PcmRecorderLike;
  createMeeting: (input: {
    id: string;
    title: string;
    audio_path: string;
    live_model: string;
  }) => Promise<unknown>;
  finishMeeting: (
    id: string,
    durationSeconds: number,
    audioPath: string | null,
    title?: string
  ) => Promise<void>;
  deleteMeeting: (id: string) => Promise<void>;
  insertTranscriptRow: (row: TranscriptRow) => Promise<void>;
  prefetchCommittedLine: (
    client: VoiceApiClient | null,
    text: string,
    mode: CaptionTranslationMode,
    meetingId?: string
  ) => void;
  clearLiveTranslationsForMeeting?: (
    meetingId: string,
    texts?: readonly string[]
  ) => void;
  cleanupDiscardedVoiceprints?: (
    meetingId: string,
    client: VoiceApiClient | null
  ) => Promise<unknown>;
  identifyMeetingSpeakers: (params: {
    client: VoiceApiClient;
    meetingId: string;
    audioPath: string;
    rows: readonly TranscriptRow[];
    isLiveProbe: boolean;
    alreadyProbedTiers?: Map<string, number>;
    selfCanonical?: string | null;
    extraPriorLabels?: readonly string[];
    shouldPersist?: () => boolean;
  }) => Promise<IdentifySpeakersResult>;
  reconnectBackoffMs?: (attempt: number) => number;
  wsFinishTimeoutMs?: number;
  wsDiscardTimeoutMs?: number;
  tickIntervalMs?: number;
  probeCooldownMs?: number;
  dbRetryDelayMs?: number;
}

export const FRAME_DURATION_SECONDS = 0.1; // 100 ms per 16 kHz / 1600-sample frame
const MAX_BUFFERED_FRAMES = 300; // 30 s at 100 ms per frame
const NOVA_FALLBACK_MODEL = "deepgram-nova-3";
const DEFAULT_WS_FINISH_TIMEOUT_MS = 8_000;
const DEFAULT_WS_DISCARD_TIMEOUT_MS = 2_000;
const DEFAULT_TICK_INTERVAL_MS = 500;
const DEFAULT_PROBE_COOLDOWN_MS = 2_500;
const DEFAULT_DB_RETRY_DELAY_MS = 150;

const TRANSIENT_SQLITE_RE =
  /sqlite_busy|sqlite_locked|database is locked|database table is locked|\bbusy\b|\blocked\b|eagain/i;

function isTransientSqliteError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return TRANSIENT_SQLITE_RE.test(text);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatLocalWallClock(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

interface PauseWindow {
  streamStart: number;
  frames: number;
}

export class LiveRecordingControllerCore {
  private sessionGeneration = 0;
  private recorderReleasePromise: Promise<void> | null = null;
  private dbWriteChain: Promise<void> = Promise.resolve();

  private meetingId: string | null = null;
  private audioPath: string | null = null;
  private activeModel = "elevenlabs-scribe_v3";
  private primaryModel = "elevenlabs-scribe_v3";
  private novaFallbackEnabled = true;
  private language = "auto";
  private meLabel = "Me";
  private keyterms: string[] = [];
  private extraPriorLabels: string[] = [];
  private client: VoiceApiClient | null = null;
  private translationMode: CaptionTranslationMode = "both";

  private wsConn: RealtimeConnection | null = null;
  private wsHadOpened = false;
  private wsClosedWhileStopping = false;
  private activeWsSentAudio = false;
  private activeWsHasSessionId = false;
  private hasUnidentifiedRemoteSession = false;
  private sessionStatus: LiveSessionStatus = "idle";
  private pendingReconnectModel: string | null = null;
  private activeStopError: string | null = null;
  private lineBuilder: LineBuilder | null = null;
  private frameSub: { remove(): void } | null = null;
  private errSub: { remove(): void } | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingFrames: Uint8Array[] = [];
  private pendingOverflowedWhileConnecting = false;
  private sentSeconds = 0;
  private recordingSeconds = 0;
  private currentSessionOffset = 0;
  private pausedFramesSent = 0;
  private pauseWindows: PauseWindow[] = [];
  private activePauseWindow: PauseWindow | null = null;
  private sequence = 0;
  private sessionFailures = 0;
  private isPaused = false;
  private isStopping = false;
  private isRunning = false;

  private committedRows: TranscriptRow[] = [];
  private failedTranscriptRows: { row: TranscriptRow; error: string }[] = [];
  private serverSessionIds = new Set<string>();
  private activeServerSessionId: string | null = null;
  private discardedServerSessionIds = new Set<string>();
  private speakerAliases = new SpeakerAliasMap();
  private speakerNumberOffset = 0;
  private probedTiers = new Map<string, number>();
  private voiceprintProbeInFlight = false;
  private lastProbeCheckMs = 0;

  constructor(
    private readonly callbacks: LiveRecorderCallbacks,
    private readonly deps: LiveRecorderDeps
  ) {}

  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  isActive(): boolean {
    return this.isRunning;
  }

  getPausedStreamSeconds(): number {
    return this.pausedFramesSent * FRAME_DURATION_SECONDS;
  }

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
    keyterms?: readonly string[];
    extraPriorLabels?: readonly string[];
  }): Promise<{ meetingId: string; audioPath: string }> {
    if (this.isRunning) {
      throw new Error("A recording is already active.");
    }

    const gen = ++this.sessionGeneration;

    if (this.recorderReleasePromise) {
      await this.recorderReleasePromise.catch(() => {});
      if (gen !== this.sessionGeneration) {
        throw new Error("Recording cancelled before start.");
      }
    }

    const meetingId = `mtg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const audioPath = this.deps.prepareAudioPath(meetingId);

    this.meetingId = meetingId;
    this.audioPath = audioPath;
    this.client = params.client;
    this.primaryModel = params.liveModel;
    this.activeModel = params.liveModel;
    this.novaFallbackEnabled = params.novaFallback;
    this.language = params.language;
    this.meLabel = params.meLabel;
    this.keyterms = [...(params.keyterms ?? [])];
    this.extraPriorLabels = [...(params.extraPriorLabels ?? [])];
    this.translationMode = params.translationMode;

    this.pendingFrames = [];
    this.pendingOverflowedWhileConnecting = false;
    this.sentSeconds = 0;
    this.recordingSeconds = 0;
    this.currentSessionOffset = 0;
    this.pausedFramesSent = 0;
    this.pauseWindows = [];
    this.activePauseWindow = null;
    this.sequence = 0;
    this.sessionFailures = 0;
    this.isPaused = false;
    this.isStopping = false;
    this.isRunning = true;
    this.committedRows = [];
    this.failedTranscriptRows = [];
    this.serverSessionIds.clear();
    this.activeServerSessionId = null;
    this.discardedServerSessionIds.clear();
    this.wsHadOpened = false;
    this.wsClosedWhileStopping = false;
    this.activeWsSentAudio = false;
    this.activeWsHasSessionId = false;
    this.hasUnidentifiedRemoteSession = false;
    this.sessionStatus = "idle";
    this.pendingReconnectModel = null;
    this.activeStopError = null;
    this.speakerAliases.clear();
    this.speakerNumberOffset = 0;
    this.probedTiers.clear();
    this.voiceprintProbeInFlight = false;
    this.lastProbeCheckMs = 0;
    this.dbWriteChain = Promise.resolve();

    let meetingCreated = false;
    let recorderStarted = false;
    let startedFilePath = audioPath;

    try {
      await this.deps.createMeeting({
        id: meetingId,
        title: params.title,
        audio_path: audioPath,
        live_model: params.liveModel,
      });
      meetingCreated = true;

      if (gen !== this.sessionGeneration) {
        throw new Error("Recording cancelled before start.");
      }

      const recorder = this.deps.getRecorder();
      this.frameSub = recorder.addListener("onAudioFrame", (ev) => {
        if (gen !== this.sessionGeneration) return;
        this.handleAudioFrame(ev, gen);
      });
      this.errSub = recorder.addListener("onRecorderError", (ev) => {
        if (gen !== this.sessionGeneration) return;
        if (this.isStopping && !this.activeStopError) {
          this.activeStopError = ev.message;
        }
        this.callbacks.onError(ev.message);
      });

      const started = await recorder.start(audioPath, params.title);
      recorderStarted = true;
      startedFilePath = started.filePath || audioPath;

      if (gen !== this.sessionGeneration) {
        throw new Error("Recording cancelled before start.");
      }

      this.audioPath = startedFilePath;

      if (this.client) {
        this.connectRealtime(this.activeModel, 0, gen);
      } else {
        this.emitStatus(
          "offline",
          this.activeModel,
          "No API key configured. Recording audio locally."
        );
      }

      this.startTickTimer(gen);

      return { meetingId, audioPath: this.audioPath };
    } catch (error) {
      if (gen === this.sessionGeneration) {
        this.clearTimers();
        this.cleanupListeners();
        if (this.wsConn) {
          this.wsConn.close();
          this.wsConn = null;
        }
        this.resetSessionState({ clearCommittedRows: true });
      }
      if (recorderStarted) {
        await this.deps.getRecorder().discard().catch(() => {});
        await this.deps.deleteAudioFile(startedFilePath).catch(() => {});
      }
      if (meetingCreated) {
        await this.deps.deleteMeeting(meetingId).catch(() => {});
      }
      throw error;
    }
  }

  async pause(): Promise<void> {
    if (!this.isRunning || this.isPaused) return;
    this.isPaused = true;
    await this.deps.getRecorder().pause();
  }

  async resume(): Promise<void> {
    if (!this.isRunning || !this.isPaused) return;
    this.isPaused = false;
    await this.deps.getRecorder().resume();
  }

  async stop(finalTitle?: string): Promise<StopLiveRecordingResult> {
    if (!this.isRunning || !this.meetingId || this.isStopping) {
      throw new Error("No active recording to stop.");
    }
    const stopGen = this.sessionGeneration;
    let endGen = stopGen;
    let recorderStopped = false;
    const hadPendingReconnect =
      this.reconnectTimer !== null || this.sessionStatus === "reconnecting";
    const reconnectModel = this.pendingReconnectModel ?? this.activeModel;

    this.isStopping = true;
    this.wsClosedWhileStopping = false;
    this.activeStopError = null;
    this.emitStatus("stopping", this.activeModel, "Finishing transcript...");

    this.clearTimers();

    try {
      const stopped = await this.deps.getRecorder().stop();
      recorderStopped = true;
      if (this.sessionGeneration !== stopGen) {
        throw new Error("Recording was superseded while stopping.");
      }
      this.cleanupListeners();

      const wsConn = this.wsConn;
      if (wsConn) {
        if (this.wsClosedWhileStopping) {
          wsConn.close();
        } else {
          try {
            const terminal = await wsConn.finish(
              this.deps.wsFinishTimeoutMs ?? DEFAULT_WS_FINISH_TIMEOUT_MS
            );
            if (terminal === null) {
              console.warn(
                `[MeetilyLive] ws.finish timed out for model=${this.activeModel}; keeping ${this.committedRows.length} committed turns`
              );
            } else if (terminal.type === "session.failed") {
              console.warn(
                `[MeetilyLive] ws.finish ended with session.failed (${terminal.error.code}): ${terminal.error.message}`
              );
            } else if (terminal.type === "session.completed") {
              console.info(
                `[MeetilyLive] ws.finish completed sessionId=${terminal.sessionId}`
              );
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            console.warn(`[MeetilyLive] ws.finish error: ${detail}`);
            wsConn.close();
          }
        }
        if (this.sessionGeneration !== stopGen) {
          throw new Error("Recording was superseded while stopping.");
        }
        this.wsConn = null;
        this.wsHadOpened = false;
        this.wsClosedWhileStopping = false;
        this.activeWsSentAudio = false;
        this.activeWsHasSessionId = false;
      }

      if (this.lineBuilder) {
        const remaining = this.lineBuilder.finish(this.sentSeconds);
        this.applyLineUpdates(remaining, stopGen);
        this.lineBuilder = null;
      }

      const meetingId = this.meetingId;
      const audioPath = stopped.filePath || this.audioPath || "";
      const durationSeconds =
        typeof stopped.durationSeconds === "number" &&
        Number.isFinite(stopped.durationSeconds) &&
        stopped.durationSeconds >= 0
          ? stopped.durationSeconds
          : this.recordingSeconds;

      // Drain all SQLite transcript writes BEFORE invalidating sessionGeneration
      // so delayed write errors during stop can retry and surface via onError.
      await this.dbWriteChain;
      if (this.sessionGeneration !== stopGen) {
        throw new Error("Recording was superseded while stopping.");
      }

      const failedTranscriptCount = this.failedTranscriptRows.length;
      let partialWarning: string | null = null;
      if (failedTranscriptCount > 0) {
        partialWarning = `Recording saved with ${failedTranscriptCount} unsaved transcript line(s).`;
        console.warn(`[MeetilyLive] ${partialWarning}`);
        this.callbacks.onError(partialWarning);
      }

      const stopWarning = partialWarning ?? this.activeStopError;

      // Advance generation so no late callbacks from this session can fire
      // while finalizing the meeting row.
      endGen = ++this.sessionGeneration;

      await this.deps.finishMeeting(
        meetingId,
        durationSeconds,
        audioPath,
        finalTitle
      );

      if (this.sessionGeneration === endGen) {
        this.resetSessionState({ clearCommittedRows: false });
        this.callbacks.onPreview(null);
        this.emitStatus("idle", this.primaryModel, stopWarning);
      }

      return { meetingId, audioPath, durationSeconds, failedTranscriptCount };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (this.sessionGeneration === stopGen || this.sessionGeneration === endGen) {
        if (!recorderStopped) {
          // Native recorder did not stop: roll back isStopping so user can retry stop or discard.
          this.isStopping = false;
          this.startTickTimer(stopGen);
          let wsDiedDuringStop = false;
          let nextReconnectModel = reconnectModel;
          if (
            this.wsConn &&
            (this.wsClosedWhileStopping ||
              (!this.wsConn.isOpen() && this.wsHadOpened))
          ) {
            const dead = this.wsConn;
            if (
              (this.activeWsSentAudio || dead.bytesSent() > 0) &&
              !this.activeWsHasSessionId
            ) {
              this.hasUnidentifiedRemoteSession = true;
            }
            this.wsConn = null;
            this.wsHadOpened = false;
            this.wsClosedWhileStopping = false;
            this.activeWsSentAudio = false;
            this.activeWsHasSessionId = false;
            this.activeServerSessionId = null;
            if (this.lineBuilder) {
              const flushed = this.lineBuilder.finish(this.sentSeconds);
              this.applyLineUpdates(flushed, stopGen);
              this.speakerNumberOffset += this.lineBuilder.numberedSpeakerCount();
              this.lineBuilder = null;
            }
            this.sessionFailures += 1;
            if (
              this.novaFallbackEnabled &&
              this.activeModel !== NOVA_FALLBACK_MODEL &&
              this.sessionFailures >= 2
            ) {
              nextReconnectModel = NOVA_FALLBACK_MODEL;
            }
            wsDiedDuringStop = true;
            dead.close();
          } else {
            this.wsClosedWhileStopping = false;
          }
          const shouldResumeReconnect =
            this.isRunning &&
            !this.wsConn &&
            Boolean(this.client) &&
            (hadPendingReconnect || wsDiedDuringStop);
          const restoredStatus: LiveSessionStatus = this.wsConn?.isOpen()
            ? this.activeModel !== this.primaryModel
              ? "fallback"
              : "live"
            : this.wsConn
              ? this.activeModel !== this.primaryModel
                ? "fallback"
                : "connecting"
              : this.client
                ? "reconnecting"
                : "offline";
          if (shouldResumeReconnect) {
            this.scheduleReconnect(nextReconnectModel, stopGen);
          }
          this.emitStatus(
            restoredStatus,
            shouldResumeReconnect ? nextReconnectModel : this.activeModel,
            `Failed to stop recording: ${detail}`
          );
        } else {
          // Native recorder already stopped: tear down cleanly so isRunning/isStopping never strand.
          this.cleanupListeners();
          if (this.wsConn) {
            this.wsConn.close();
            this.wsConn = null;
          }
          this.resetSessionState({ clearCommittedRows: false });
          this.callbacks.onPreview(null);
          this.emitStatus(
            "idle",
            this.primaryModel,
            `Failed to finalize recording: ${detail}`
          );
        }
      }
      throw error;
    }
  }

  async discard(
    clientOverride?: VoiceApiClient | null
  ): Promise<DiscardLiveRecordingResult> {
    if (!this.isRunning || !this.meetingId) {
      return { remoteConfirmed: true, pendingSessionIds: [] };
    }
    const discardGen = ++this.sessionGeneration;

    this.clearTimers();
    this.cleanupListeners();

    const meetingId = this.meetingId;
    const audioPath = this.audioPath;
    const wsConn = this.wsConn;
    const wsWasOpen = this.wsHadOpened;
    const wsSentAudio =
      this.activeWsSentAudio || Boolean(wsConn && wsConn.bytesSent() > 0);
    const hadPriorUnidentifiedRemoteSession = this.hasUnidentifiedRemoteSession;
    const client = clientOverride ?? this.client;
    const pendingDbWrites = this.dbWriteChain;
    const trackedSessionIds = new Set(this.serverSessionIds);
    const activeSessionId = this.activeServerSessionId;
    const confirmedSessionIds = new Set(this.discardedServerSessionIds);
    const committedTexts = this.committedRows.map((row) => row.transcript);

    this.wsConn = null;
    this.resetSessionState({ clearCommittedRows: true });

    this.deps.clearLiveTranslationsForMeeting?.(meetingId, committedTexts);

    const localErrors: string[] = [];

    // 1. Native recorder discard + local audio file deletion (tracked so a rapid
    //    subsequent start() waits for native mic release before reopening AudioRecord).
    const releasePromise = (async () => {
      try {
        await this.deps.getRecorder().discard();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        localErrors.push(`Failed to discard native recording: ${detail}`);
      }
      if (audioPath) {
        try {
          await this.deps.deleteAudioFile(audioPath);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          localErrors.push(`Failed to delete discarded audio file: ${detail}`);
        }
      }
    })();
    this.recorderReleasePromise = releasePromise;

    // 2. Remote server discard fired IMMEDIATELY in parallel with native discard:
    //    WS discard for active connection + HTTP DELETE for prior reconnected sessions
    //    (and HTTP DELETE fallback if WS discard is not explicitly confirmed).
    const remoteDiscardPromise = (async (): Promise<DiscardLiveRecordingResult> => {
      const priorSessionIds = [...trackedSessionIds].filter(
        (id) => id !== activeSessionId && !confirmedSessionIds.has(id)
      );

      const deleteSession = async (sessionId: string): Promise<void> => {
        if (!client) return;
        try {
          const res = await client.deleteRealtimeSession(sessionId);
          if (res.deleted) {
            confirmedSessionIds.add(sessionId);
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          console.warn(
            `[MeetilyLive] Failed to delete remote session ${sessionId}: ${detail}`
          );
        }
      };

      const wsDiscardTask = (async (): Promise<boolean> => {
        if (!wsConn) {
          return true;
        }
        let confirmed = false;
        try {
          const res = await wsConn.discard(
            this.deps.wsDiscardTimeoutMs ?? DEFAULT_WS_DISCARD_TIMEOUT_MS
          );
          confirmed = res.confirmed;
        } catch {
          wsConn.close();
          confirmed = false;
        }
        if (confirmed && activeSessionId) {
          confirmedSessionIds.add(activeSessionId);
        } else if (
          !confirmed &&
          activeSessionId &&
          !confirmedSessionIds.has(activeSessionId)
        ) {
          await deleteSession(activeSessionId);
        }
        return confirmed;
      })();

      const [wsConfirmed] = await Promise.all([
        wsDiscardTask,
        ...priorSessionIds.map((sessionId) => deleteSession(sessionId)),
      ]);

      const pendingSessionIds = [...trackedSessionIds].filter(
        (id) => !confirmedSessionIds.has(id)
      );
      const unconfirmedUnknownWs = Boolean(
        wsConn &&
          !wsConfirmed &&
          !activeSessionId &&
          (wsWasOpen || wsSentAudio)
      );
      const remoteConfirmed =
        pendingSessionIds.length === 0 &&
        !unconfirmedUnknownWs &&
        !hadPriorUnidentifiedRemoteSession;
      return { remoteConfirmed, pendingSessionIds };
    })();

    // 3. Local SQLite + voiceprint cleanup (drains pending transcript writes,
    //    deletes any pending enrollment intents and any cloud voiceprint samples
    //    for this meeting, then deletes the meeting row).
    const failedCloudSampleIds: string[] = [];
    let voiceprintCleanupErrored = false;
    const dbCleanupPromise = (async () => {
      await pendingDbWrites;
      if (this.deps.cleanupDiscardedVoiceprints) {
        try {
          const vpCleanup = await this.deps.cleanupDiscardedVoiceprints(
            meetingId,
            client
          );
          if (
            vpCleanup &&
            typeof vpCleanup === "object" &&
            "failedCloudSampleIds" in vpCleanup &&
            Array.isArray(
              (vpCleanup as { failedCloudSampleIds?: unknown })
                .failedCloudSampleIds
            )
          ) {
            for (const rawId of (
              vpCleanup as { failedCloudSampleIds: unknown[] }
            ).failedCloudSampleIds) {
              if (typeof rawId === "string" && rawId.trim().length > 0) {
                failedCloudSampleIds.push(rawId.trim());
              }
            }
          }
        } catch (err) {
          voiceprintCleanupErrored = true;
          const detail = err instanceof Error ? err.message : String(err);
          localErrors.push(
            `Failed to clean up discarded meeting voiceprints: ${detail}`
          );
        }
      }
      try {
        await this.deps.deleteMeeting(meetingId);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        localErrors.push(`Failed to delete discarded meeting from SQLite: ${detail}`);
      }
    })();

    const [, sessionRemoteResult] = await Promise.all([
      releasePromise,
      remoteDiscardPromise,
      dbCleanupPromise,
    ]);

    if (this.recorderReleasePromise === releasePromise) {
      this.recorderReleasePromise = null;
    }

    const remoteConfirmed =
      sessionRemoteResult.remoteConfirmed &&
      failedCloudSampleIds.length === 0 &&
      !voiceprintCleanupErrored;
    const remoteResult: DiscardLiveRecordingResult = {
      remoteConfirmed,
      pendingSessionIds: sessionRemoteResult.pendingSessionIds,
      ...(failedCloudSampleIds.length > 0 ? { failedCloudSampleIds } : {}),
    };

    const warningParts: string[] = [];
    if (!sessionRemoteResult.remoteConfirmed) {
      if (hadPriorUnidentifiedRemoteSession) {
        warningParts.push(
          sessionRemoteResult.pendingSessionIds.length > 0
            ? `Remote cleanup could not be confirmed for an earlier connection (pending: ${sessionRemoteResult.pendingSessionIds.join(", ")})`
            : "Remote cleanup could not be confirmed for an earlier connection"
        );
      } else {
        warningParts.push(
          sessionRemoteResult.pendingSessionIds.length > 0
            ? `Remote session cleanup unconfirmed for: ${sessionRemoteResult.pendingSessionIds.join(", ")}`
            : "Remote session discard was not confirmed by server."
        );
      }
    }
    if (failedCloudSampleIds.length > 0) {
      warningParts.push(
        `Remote voiceprint sample cleanup pending retry for: ${failedCloudSampleIds.join(", ")}`
      );
    } else if (voiceprintCleanupErrored) {
      warningParts.push("Remote voiceprint cleanup could not be confirmed.");
    }
    const remoteWarning: string | null =
      warningParts.length > 0 ? warningParts.join(" ") : null;
    if (remoteWarning) {
      console.warn(`[MeetilyLive] ${remoteWarning}`);
    }

    for (const msg of localErrors) {
      console.warn(`[MeetilyLive] ${msg}`);
    }

    if (this.sessionGeneration === discardGen) {
      if (remoteWarning) {
        this.callbacks.onError(remoteWarning);
      }
      for (const msg of localErrors) {
        this.callbacks.onError(msg);
      }
      this.callbacks.onPreview(null);
      this.emitStatus(
        "idle",
        this.primaryModel,
        remoteWarning ?? localErrors[0] ?? null
      );
    }

    return remoteResult;
  }

  private resetSessionState(options?: { clearCommittedRows?: boolean }): void {
    this.lineBuilder = null;
    this.meetingId = null;
    this.audioPath = null;
    this.pendingFrames = [];
    this.pendingOverflowedWhileConnecting = false;
    this.currentSessionOffset = 0;
    this.pausedFramesSent = 0;
    this.pauseWindows = [];
    this.activePauseWindow = null;
    if (options?.clearCommittedRows) {
      this.committedRows = [];
    }
    this.failedTranscriptRows = [];
    this.serverSessionIds.clear();
    this.activeServerSessionId = null;
    this.discardedServerSessionIds.clear();
    this.wsHadOpened = false;
    this.wsClosedWhileStopping = false;
    this.activeWsSentAudio = false;
    this.activeWsHasSessionId = false;
    this.hasUnidentifiedRemoteSession = false;
    this.sessionStatus = "idle";
    this.pendingReconnectModel = null;
    this.activeStopError = null;
    this.speakerAliases.clear();
    this.keyterms = [];
    this.extraPriorLabels = [];
    this.probedTiers.clear();
    this.voiceprintProbeInFlight = false;
    this.isRunning = false;
    this.isStopping = false;
    this.isPaused = false;
  }

  private startTickTimer(gen: number): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
    }
    this.tickTimer = setInterval(() => {
      if (
        gen !== this.sessionGeneration ||
        !this.isRunning ||
        this.isStopping
      ) {
        return;
      }
      if (this.lineBuilder) {
        const updates = this.lineBuilder.tick(this.sentSeconds);
        this.applyLineUpdates(updates, gen);
      }
      this.maybeTriggerLiveVoiceprintProbe(gen);
    }, this.deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
  }

  private emitStatus(
    status: LiveSessionStatus,
    activeModel: string,
    message?: string | null
  ): void {
    this.sessionStatus = status;
    this.callbacks.onStatusChange(status, activeModel, message);
  }

  private scheduleReconnect(model: string, gen: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.pendingReconnectModel = model;
    const backoffMs = this.deps.reconnectBackoffMs
      ? this.deps.reconnectBackoffMs(Math.max(1, this.sessionFailures))
      : Math.min(8_000, 1_000 * Math.max(1, this.sessionFailures));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.pendingReconnectModel = null;
      if (
        gen !== this.sessionGeneration ||
        !this.isRunning ||
        this.isStopping
      ) {
        return;
      }
      const backlogSeconds =
        this.pendingFrames.length * FRAME_DURATION_SECONDS;
      const sessionOffset = Math.max(0, this.recordingSeconds - backlogSeconds);
      this.connectRealtime(model, sessionOffset, gen);
    }, backoffMs);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private cleanupListeners(): void {
    this.frameSub?.remove();
    this.frameSub = null;
    this.errSub?.remove();
    this.errSub = null;
  }

  private resetPauseTimeline(sessionOffset: number): void {
    this.currentSessionOffset = sessionOffset;
    this.pausedFramesSent = 0;
    this.pauseWindows = [];
    this.activePauseWindow = null;
  }

  private subtractPauseOffset(providerSeconds: number): number {
    if (this.pauseWindows.length === 0 || !Number.isFinite(providerSeconds)) {
      return providerSeconds;
    }
    let subtracted = 0;
    for (const win of this.pauseWindows) {
      if (providerSeconds <= win.streamStart) {
        break;
      }
      const dur = win.frames * FRAME_DURATION_SECONDS;
      subtracted += Math.min(dur, providerSeconds - win.streamStart);
    }
    return Math.max(0, providerSeconds - subtracted);
  }

  private adjustSegmentsForPausedStream(
    segments: readonly LiveSegment[]
  ): LiveSegment[] {
    if (segments.length === 0) {
      return [];
    }
    return segments.map((seg) => {
      const startSeconds =
        seg.startSeconds !== null
          ? this.subtractPauseOffset(seg.startSeconds)
          : null;
      const rawEnd =
        seg.endSeconds !== null
          ? this.subtractPauseOffset(seg.endSeconds)
          : null;
      const endSeconds =
        rawEnd !== null && startSeconds !== null
          ? Math.max(startSeconds, rawEnd)
          : rawEnd;
      return {
        ...seg,
        startSeconds,
        endSeconds,
      };
    });
  }

  private adjustEventForPausedStream(event: RealtimeEvent): RealtimeEvent {
    if (this.pausedFramesSent === 0) {
      return event;
    }
    if (
      event.type === "transcript.interim" ||
      event.type === "transcript.delta" ||
      event.type === "transcript.committed"
    ) {
      return {
        ...event,
        payload: {
          ...event.payload,
          segments: this.adjustSegmentsForPausedStream(event.payload.segments),
          speakerTurns: this.adjustSegmentsForPausedStream(
            event.payload.speakerTurns
          ),
          words: this.adjustSegmentsForPausedStream(event.payload.words),
        },
      };
    }
    return event;
  }

  private createBuilder(model: string, sessionOffset: number): LineBuilder {
    const diarize = modelSupportsLiveDiarization(model);
    const speakers = speakerLabelsForSession(
      "mixed",
      "mixed",
      diarize,
      this.meLabel,
      "Them"
    );
    return new LineBuilder(
      createLineBuilderConfig("mixed", model, speakers, {
        sessionOffset,
        speakerNumberOffset: this.speakerNumberOffset,
      })
    );
  }

  private connectRealtime(
    model: string,
    sessionOffset: number,
    gen: number
  ): void {
    if (
      gen !== this.sessionGeneration ||
      !this.client ||
      !this.meetingId ||
      this.isStopping
    ) {
      return;
    }

    this.activeModel = model;
    this.pendingReconnectModel = null;
    this.pendingOverflowedWhileConnecting = false;
    this.wsHadOpened = false;
    this.wsClosedWhileStopping = false;
    this.activeWsSentAudio = false;
    this.activeWsHasSessionId = false;
    this.activeServerSessionId = null;
    this.resetPauseTimeline(sessionOffset);
    const diarize = modelSupportsLiveDiarization(model);
    this.lineBuilder = this.createBuilder(model, sessionOffset);

    const statusKind: LiveSessionStatus =
      model !== this.primaryModel
        ? "fallback"
        : sessionOffset > 0
          ? "reconnecting"
          : "connecting";
    this.emitStatus(
      statusKind,
      model,
      model !== this.primaryModel
        ? "Switched to Nova-3 fallback"
        : "Connecting live speech..."
    );

    const conn = this.client.openRealtime(
      {
        model,
        sampleRate: 16_000,
        language: this.language,
        diarize,
        ...(this.keyterms.length > 0 ? { keyterms: this.keyterms } : {}),
        clientSessionId: this.meetingId,
      },
      {
        onOpen: () => {
          if (gen !== this.sessionGeneration || this.wsConn !== conn) return;
          this.wsHadOpened = true;
          if (this.pendingOverflowedWhileConnecting) {
            const refreshedOffset = Math.max(
              0,
              this.recordingSeconds -
                this.pendingFrames.length * FRAME_DURATION_SECONDS
            );
            this.resetPauseTimeline(refreshedOffset);
            this.lineBuilder = this.createBuilder(model, refreshedOffset);
            this.pendingOverflowedWhileConnecting = false;
          }
          console.info(
            `[MeetilyLive] ws.open model=${model} diarize=${diarize}`
          );
          this.sessionFailures = 0;
          if (!this.isStopping) {
            this.emitStatus(
              model !== this.primaryModel ? "fallback" : "live",
              model,
              null
            );
          }
          this.flushPendingFrames();
        },
        onEvent: (event) => {
          if (
            gen !== this.sessionGeneration ||
            this.wsConn !== conn ||
            !this.lineBuilder
          ) {
            return;
          }
          if (event.type === "session.started") {
            const sid = event.sessionId.trim();
            if (sid) {
              this.serverSessionIds.add(sid);
              this.activeServerSessionId = sid;
              this.activeWsHasSessionId = true;
            }
            console.info(
              `[MeetilyLive] session.started model=${model} sessionId=${event.sessionId}`
            );
          } else if (event.type === "session.completed") {
            const sid = event.sessionId.trim();
            if (sid) {
              this.serverSessionIds.add(sid);
              this.activeWsHasSessionId = true;
            }
            console.info(`[MeetilyLive] session.completed model=${model}`);
          } else if (event.type === "session.failed") {
            const sid = event.sessionId.trim();
            if (sid) {
              this.serverSessionIds.add(sid);
              this.activeWsHasSessionId = true;
            }
            console.warn(
              `[MeetilyLive] session.failed model=${model} code=${event.error.code} message=${event.error.message}`
            );
          } else if (event.type === "session.discarded") {
            const sid = event.sessionId.trim();
            if (sid) {
              this.serverSessionIds.add(sid);
              this.discardedServerSessionIds.add(sid);
              this.activeWsHasSessionId = true;
            }
          }
          const adjusted = this.adjustEventForPausedStream(event);
          const updates = this.lineBuilder.onEvent(adjusted, this.sentSeconds);
          this.applyLineUpdates(updates, gen);
          if (event.type === "session.failed") {
            if (this.isStopping) {
              this.wsClosedWhileStopping = true;
            } else {
              this.handleRealtimeDisconnect(
                event.error.message || "Realtime session failed",
                gen
              );
            }
          }
        },
        onError: (err) => {
          if (gen !== this.sessionGeneration || this.wsConn !== conn) return;
          console.warn(
            `[MeetilyLive] ws.error model=${model}: ${err.message}`
          );
          if (this.isStopping) {
            this.wsClosedWhileStopping = true;
          } else {
            this.handleRealtimeDisconnect(err.message, gen);
          }
        },
        onClose: (info) => {
          if (gen !== this.sessionGeneration || this.wsConn !== conn) return;
          console.info(
            `[MeetilyLive] ws.close model=${model} code=${info?.code ?? 0}`
          );
          if (this.isStopping) {
            this.wsClosedWhileStopping = true;
          } else if (this.isRunning) {
            this.handleRealtimeDisconnect("Live connection interrupted", gen);
          }
        },
      }
    );

    this.wsConn = conn;
  }

  private handleRealtimeDisconnect(reason: string, gen: number): void {
    if (gen !== this.sessionGeneration || this.isStopping || !this.isRunning) {
      return;
    }

    if (this.wsConn) {
      const old = this.wsConn;
      if (
        (this.activeWsSentAudio || old.bytesSent() > 0) &&
        !this.activeWsHasSessionId
      ) {
        this.hasUnidentifiedRemoteSession = true;
      }
      this.wsConn = null;
      this.wsHadOpened = false;
      this.activeWsSentAudio = false;
      this.activeWsHasSessionId = false;
      this.activeServerSessionId = null;
      old.close();
    }
    if (this.lineBuilder) {
      const flushed = this.lineBuilder.finish(this.sentSeconds);
      this.applyLineUpdates(flushed, gen);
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

    this.emitStatus("reconnecting", nextModel, `${reason}. Reconnecting...`);
    this.scheduleReconnect(nextModel, gen);
  }

  private handleAudioFrame(event: AudioFrameEvent, gen: number): void {
    if (gen !== this.sessionGeneration || !this.isRunning || this.isStopping) {
      return;
    }

    this.recordingSeconds = event.recordingSeconds;
    this.callbacks.onAudioLevel(event.rms, event.recordingSeconds);

    const frame = base64ToUint8Array(event.pcmBase64);
    if (frame.byteLength === 0) return;

    if (this.wsConn && this.wsConn.isOpen()) {
      this.flushPendingFrames();
      const ok = this.wsConn.sendPcm(frame);
      if (ok) {
        this.activeWsSentAudio = true;
        if (event.paused) {
          if (!this.activePauseWindow) {
            const streamStart =
              Math.max(0, this.sentSeconds - this.currentSessionOffset) +
              this.getPausedStreamSeconds();
            this.activePauseWindow = { streamStart, frames: 0 };
            this.pauseWindows.push(this.activePauseWindow);
          }
          this.activePauseWindow.frames += 1;
          this.pausedFramesSent += 1;
        } else {
          this.activePauseWindow = null;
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
        this.pendingOverflowedWhileConnecting = true;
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
      this.activeWsSentAudio = true;
      this.pendingFrames.shift();
      this.activePauseWindow = null;
      const flushedAt = Math.max(
        0,
        this.recordingSeconds -
          this.pendingFrames.length * FRAME_DURATION_SECONDS
      );
      this.sentSeconds = Math.max(this.sentSeconds, flushedAt);
    }
  }

  private enqueueDbWrite(gen: number, row: TranscriptRow): void {
    this.dbWriteChain = this.dbWriteChain.then(async () => {
      try {
        await this.deps.insertTranscriptRow(row);
        return;
      } catch (firstErr) {
        let finalErr: unknown = firstErr;
        if (isTransientSqliteError(firstErr)) {
          await delayMs(this.deps.dbRetryDelayMs ?? DEFAULT_DB_RETRY_DELAY_MS);
          try {
            await this.deps.insertTranscriptRow(row);
            return;
          } catch (retryErr) {
            finalErr = retryErr;
          }
        }
        const detail =
          finalErr instanceof Error ? finalErr.message : String(finalErr);
        console.warn(
          `[MeetilyLive] Failed to persist transcript row ${row.id}: ${detail}`
        );
        if (gen === this.sessionGeneration) {
          this.failedTranscriptRows.push({ row, error: detail });
          this.callbacks.onError(`Failed to save transcript line: ${detail}`);
        }
      }
    });
  }

  private applyLineUpdates(
    updates: ReturnType<LineBuilder["onEvent"]>,
    gen: number
  ): void {
    if (gen !== this.sessionGeneration || !this.meetingId) return;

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
          raw_speaker: upd.speaker,
          transcript: upd.text,
          timestamp: formatLocalWallClock(),
          audio_start_time: upd.start,
          audio_end_time: upd.end,
          duration: Math.max(0, upd.end - upd.start),
          sequence: seq,
        };
        this.committedRows.push(row);
        this.enqueueDbWrite(gen, row);
        this.deps.prefetchCommittedLine(
          this.client,
          row.transcript,
          this.translationMode,
          this.meetingId
        );
        this.callbacks.onCommittedLine(row);
      }
    }
  }

  private maybeTriggerLiveVoiceprintProbe(gen: number): void {
    if (
      gen !== this.sessionGeneration ||
      this.voiceprintProbeInFlight ||
      !this.client ||
      !this.meetingId ||
      !this.audioPath ||
      this.committedRows.length === 0
    ) {
      return;
    }

    const now = Date.now();
    if (
      now - this.lastProbeCheckMs <
      (this.deps.probeCooldownMs ?? DEFAULT_PROBE_COOLDOWN_MS)
    ) {
      return;
    }
    this.lastProbeCheckMs = now;
    this.voiceprintProbeInFlight = true;

    const meetingId = this.meetingId;
    const audioPath = this.audioPath;
    const rowsSnapshot = [...this.committedRows];

    void this.deps
      .identifyMeetingSpeakers({
        client: this.client,
        meetingId,
        audioPath,
        rows: rowsSnapshot,
        isLiveProbe: true,
        alreadyProbedTiers: this.probedTiers,
        selfCanonical: this.meLabel,
        extraPriorLabels:
          this.extraPriorLabels.length > 0 ? this.extraPriorLabels : undefined,
        shouldPersist: () =>
          gen === this.sessionGeneration &&
          this.isRunning &&
          this.meetingId === meetingId,
      })
      .then((result) => {
        if (
          gen !== this.sessionGeneration ||
          !this.isRunning ||
          this.meetingId !== meetingId
        ) {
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
        if (gen === this.sessionGeneration) {
          this.voiceprintProbeInFlight = false;
        }
      });
  }
}
