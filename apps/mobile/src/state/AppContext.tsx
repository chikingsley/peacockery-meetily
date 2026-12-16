import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { PermissionsAndroid, Platform } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import * as Haptics from "expo-haptics";
import {
  defaultMeetingTitle,
  type CaptionTranslationMode,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  listMeetings,
  listVoiceprintSummaries,
  renameSpeakerInMeeting,
  type MeetingListSummary,
  type TranscriptRow,
  type VoiceprintSummary,
} from "../db/database";
import {
  createVoiceClient,
  DEFAULT_MOBILE_SETTINGS,
  getApiKeyStatus,
  loadMobileSettings,
  saveMobileSettingsPatch,
  type MobileSettings,
} from "../services/credentials";
import {
  LiveRecordingController,
  type LivePreviewState,
  type LiveSessionStatus,
} from "../services/live-recorder";
import { remapPreviewSpeaker } from "../services/speaker-aliases";
import {
  clearLiveTranslationsForMeeting,
  isMeetingDiscarded,
  LiveInterimTranslator,
  rememberTranslatedCaption,
  type InterimTranslationItem,
} from "../services/translations";
import {
  bootstrapSeededVoiceprints,
  passivelyEnrollSpeaker,
  type SuggestedSpeakerMatch,
} from "../services/voiceprints";

export interface VoiceprintLibraryStats {
  totalSamples: number;
  speakerCount: number;
  seededCount: number;
  localCount: number;
  updatedAt: string | null;
  speakers: VoiceprintSummary[];
}

export interface LiveRecordingState {
  isRecording: boolean;
  isPaused: boolean;
  isStopping: boolean;
  meetingId: string | null;
  meetingTitle: string;
  audioPath: string | null;
  recordingSeconds: number;
  sessionStatus: LiveSessionStatus;
  activeModel: string;
  statusMessage: string | null;
  lines: TranscriptRow[];
  preview: LivePreviewState | null;
  interimTranslations: InterimTranslationItem[];
  suggestions: SuggestedSpeakerMatch[];
  lastAutoNamedBanner: string | null;
}

export type AudioLevelListener = (rms: number) => void;

interface AppContextValue {
  ready: boolean;
  settings: MobileSettings;
  keyStatus: { configured: boolean; masked: string | null };
  voiceClient: VoiceApiClient | null;
  voiceprints: VoiceprintLibraryStats;
  meetings: MeetingListSummary[];
  recording: LiveRecordingState;
  subscribeAudioLevel: (listener: AudioLevelListener) => () => void;
  updateSettings: (patch: Partial<MobileSettings>) => Promise<void>;
  setTranslationMode: (mode: CaptionTranslationMode) => Promise<void>;
  refreshCredentials: () => Promise<void>;
  refreshVoiceprints: () => Promise<void>;
  refreshMeetings: (query?: string) => Promise<void>;
  setMeetingTitleDraft: (title: string) => void;
  startRecording: (title?: string) => Promise<void>;
  pauseRecording: () => Promise<void>;
  resumeRecording: () => Promise<void>;
  stopRecording: () => Promise<string | null>;
  discardRecording: () => Promise<void>;
  renameLiveSpeaker: (fromSpeaker: string, toSpeaker: string) => Promise<void>;
  dismissSuggestion: (speaker: string) => void;
  dismissStatusMessage: () => void;
}

const AppContext = createContext<AppContextValue | null>(null);

async function requestMobileRecordingPermissions(): Promise<void> {
  if (Platform.OS === "android") {
    const permissions: (typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS][] =
      [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
    if (Platform.Version >= 33) {
      permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }
    const results = await PermissionsAndroid.requestMultiple(permissions);
    if (
      results[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] !==
      PermissionsAndroid.RESULTS.GRANTED
    ) {
      throw new Error(
        "Microphone permission is required to record meetings."
      );
    }
  }
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<MobileSettings>(
    DEFAULT_MOBILE_SETTINGS
  );
  const [keyStatus, setKeyStatus] = useState<{
    configured: boolean;
    masked: string | null;
  }>({ configured: false, masked: null });
  const [voiceClient, setVoiceClient] = useState<VoiceApiClient | null>(null);
  const [voiceprints, setVoiceprints] = useState<VoiceprintLibraryStats>({
    totalSamples: 0,
    speakerCount: 0,
    seededCount: 0,
    localCount: 0,
    updatedAt: null,
    speakers: [],
  });
  const [meetings, setMeetings] = useState<MeetingListSummary[]>([]);

  const [recording, setRecording] = useState<LiveRecordingState>({
    isRecording: false,
    isPaused: false,
    isStopping: false,
    meetingId: null,
    meetingTitle: "",
    audioPath: null,
    recordingSeconds: 0,
    sessionStatus: "idle",
    activeModel: DEFAULT_MOBILE_SETTINGS.liveModel,
    statusMessage: null,
    lines: [],
    preview: null,
    interimTranslations: [],
    suggestions: [],
    lastAutoNamedBanner: null,
  });

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const voiceClientRef = useRef(voiceClient);
  voiceClientRef.current = voiceClient;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const uiSessionGenRef = useRef(0);
  const discardedMeetingIdsRef = useRef<Set<string>>(new Set());
  const pendingOpErrorRef = useRef<string | null>(null);

  // High-frequency 10 Hz audio level bus isolated from React state.
  const audioLevelListenersRef = useRef<Set<AudioLevelListener>>(new Set());
  const lastWholeSecondRef = useRef<number>(-1);

  const emitAudioLevel = useCallback((rms: number) => {
    for (const listener of audioLevelListenersRef.current) {
      listener(rms);
    }
  }, []);

  const subscribeAudioLevel = useCallback((listener: AudioLevelListener) => {
    audioLevelListenersRef.current.add(listener);
    return () => {
      audioLevelListenersRef.current.delete(listener);
    };
  }, []);

  const interimTranslatorRef = useRef<LiveInterimTranslator | null>(null);
  if (!interimTranslatorRef.current) {
    interimTranslatorRef.current = new LiveInterimTranslator(
      (items) => {
        setRecording((prev) => ({ ...prev, interimTranslations: items }));
      },
      (req, translated, meetingId) => {
        const trimmedId = meetingId?.trim();
        if (
          !trimmedId ||
          trimmedId !== controllerRef.current?.getMeetingId() ||
          discardedMeetingIdsRef.current.has(trimmedId) ||
          isMeetingDiscarded(trimmedId)
        ) {
          return;
        }
        rememberTranslatedCaption(req, translated, trimmedId);
      }
    );
  }

  const controllerRef = useRef<LiveRecordingController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new LiveRecordingController({
      onStatusChange: (status, activeModel, message) => {
        setRecording((prev) => ({
          ...prev,
          sessionStatus: status,
          activeModel,
          statusMessage:
            status === "idle"
              ? (message ?? pendingOpErrorRef.current ?? null)
              : (message ?? null),
        }));
      },
      onAudioLevel: (rms, secs) => {
        for (const listener of audioLevelListenersRef.current) {
          listener(rms);
        }
        const whole = Math.floor(secs);
        if (whole !== lastWholeSecondRef.current) {
          lastWholeSecondRef.current = whole;
          setRecording((prev) =>
            prev.recordingSeconds === whole
              ? prev
              : { ...prev, recordingSeconds: whole }
          );
        }
      },
      onPreview: (preview) => {
        setRecording((prev) => ({ ...prev, preview }));
        if (!preview || !preview.text) {
          interimTranslatorRef.current?.reset();
        } else {
          interimTranslatorRef.current?.update(
            voiceClientRef.current,
            preview.text,
            settingsRef.current.captionTranslationMode,
            settingsRef.current.translateLiveInterim,
            controllerRef.current?.getMeetingId() ?? null
          );
        }
      },
      onCommittedLine: (row) => {
        interimTranslatorRef.current?.reset();
        setRecording((prev) => ({
          ...prev,
          lines: [...prev.lines, row],
        }));
      },
      onSpeakersAutoNamed: (autoNamed) => {
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success
        ).catch(() => {});
        const renamedMap = new Map(
          autoNamed.map((a) => [a.speaker, a.matchedName])
        );
        const bannerText = autoNamed
          .map(
            (a) =>
              `${a.speaker} → ${a.matchedName} (${Math.round(a.score * 100)}%)`
          )
          .join(" · ");
        setRecording((prev) => ({
          ...prev,
          lines: prev.lines.map((line) =>
            line.speaker && renamedMap.has(line.speaker)
              ? { ...line, speaker: renamedMap.get(line.speaker)! }
              : line
          ),
          preview: remapPreviewSpeaker(prev.preview, renamedMap),
          suggestions: prev.suggestions.filter(
            (s) => !renamedMap.has(s.speaker)
          ),
          lastAutoNamedBanner: bannerText,
        }));
      },
      onSpeakerSuggestions: (suggestions) => {
        setRecording((prev) => {
          const map = new Map(prev.suggestions.map((s) => [s.speaker, s]));
          for (const item of suggestions) {
            map.set(item.speaker, item);
          }
          return { ...prev, suggestions: [...map.values()] };
        });
      },
      onError: (message) => {
        pendingOpErrorRef.current = message;
        setRecording((prev) => ({ ...prev, statusMessage: message }));
      },
    });
  }

  const refreshVoiceprints = useCallback(async () => {
    const summary = await listVoiceprintSummaries();
    setVoiceprints((prev) => ({
      ...prev,
      ...summary,
    }));
  }, []);

  const refreshMeetings = useCallback(async (query?: string) => {
    const rows = await listMeetings(query);
    setMeetings(rows);
  }, []);

  const refreshCredentials = useCallback(async () => {
    const loaded = await loadMobileSettings();
    const status = await getApiKeyStatus();
    const client = await createVoiceClient(loaded);
    setSettings(loaded);
    setKeyStatus(status);
    setVoiceClient(client);
    controllerRef.current?.setTranslationMode(loaded.captionTranslationMode);
  }, []);

  useEffect(() => {
    let mounted = true;
    const bootstrap = async () => {
      try {
        const loaded = await loadMobileSettings();
        const [status, client, vpSeed, meetingRows] = await Promise.all([
          getApiKeyStatus(),
          createVoiceClient(loaded),
          bootstrapSeededVoiceprints(),
          listMeetings(),
        ]);
        const vpSummary = await listVoiceprintSummaries();

        if (!mounted) return;
        setSettings(loaded);
        setKeyStatus(status);
        setVoiceClient(client);
        setVoiceprints({
          ...vpSummary,
          updatedAt: vpSeed.updatedAt,
        });
        setMeetings(meetingRows);
        setRecording((prev) => ({
          ...prev,
          activeModel: loaded.liveModel,
        }));
        controllerRef.current?.setTranslationMode(
          loaded.captionTranslationMode
        );
      } finally {
        if (mounted) {
          setReady(true);
        }
      }
    };
    void bootstrap();
    return () => {
      mounted = false;
    };
  }, []);

  const updateSettings = useCallback(
    async (patch: Partial<MobileSettings>) => {
      const updated = await saveMobileSettingsPatch(patch);
      setSettings(updated);
      controllerRef.current?.setTranslationMode(updated.captionTranslationMode);
      if (patch.baseUrl !== undefined) {
        const client = await createVoiceClient(updated);
        setVoiceClient(client);
      }
      if (patch.liveModel !== undefined) {
        setRecording((prev) =>
          prev.isRecording ? prev : { ...prev, activeModel: updated.liveModel }
        );
      }
    },
    []
  );

  const setTranslationMode = useCallback(
    async (mode: CaptionTranslationMode) => {
      void Haptics.selectionAsync().catch(() => {});
      await updateSettings({ captionTranslationMode: mode });
    },
    [updateSettings]
  );

  const setMeetingTitleDraft = useCallback((title: string) => {
    setRecording((prev) => ({ ...prev, meetingTitle: title }));
  }, []);

  const startRecording = useCallback(
    async (titleArg?: string) => {
      await requestMobileRecordingPermissions();
      const rawTitle = (titleArg ?? recordingRef.current.meetingTitle).trim();
      const title = rawTitle || defaultMeetingTitle();
      const uiGen = ++uiSessionGenRef.current;
      pendingOpErrorRef.current = null;
      setRecording((prev) =>
        prev.statusMessage === null ? prev : { ...prev, statusMessage: null }
      );

      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(
        () => {}
      );
      await activateKeepAwakeAsync("meetily-live-recording").catch(() => {});
      lastWholeSecondRef.current = 0;
      emitAudioLevel(0);

      let started: { meetingId: string; audioPath: string };
      try {
        started = await controllerRef.current!.start({
          title,
          client: voiceClientRef.current,
          liveModel: settingsRef.current.liveModel,
          novaFallback: settingsRef.current.novaFallback,
          language: settingsRef.current.language,
          meLabel: settingsRef.current.meLabel,
          translationMode: settingsRef.current.captionTranslationMode,
        });
      } catch (error) {
        await deactivateKeepAwake("meetily-live-recording").catch(() => {});
        throw error;
      }

      if (uiGen !== uiSessionGenRef.current) {
        return;
      }

      setRecording((prev) => ({
        isRecording: true,
        isPaused: false,
        isStopping: false,
        meetingId: started.meetingId,
        meetingTitle: title,
        audioPath: started.audioPath,
        recordingSeconds: 0,
        sessionStatus:
          prev.sessionStatus === "live" ||
          prev.sessionStatus === "fallback" ||
          prev.sessionStatus === "reconnecting"
            ? prev.sessionStatus
            : voiceClientRef.current
              ? "connecting"
              : "offline",
        activeModel: settingsRef.current.liveModel,
        statusMessage:
          pendingOpErrorRef.current ??
          (prev.sessionStatus === "live" ||
          prev.sessionStatus === "fallback" ||
          prev.sessionStatus === "reconnecting"
            ? prev.statusMessage
            : voiceClientRef.current
              ? "Connecting live speech..."
              : "Offline local recording"),
        lines: [],
        preview: null,
        interimTranslations: [],
        suggestions: [],
        lastAutoNamedBanner: null,
      }));
    },
    [emitAudioLevel]
  );

  const pauseRecording = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await controllerRef.current!.pause();
    emitAudioLevel(0);
    setRecording((prev) => ({ ...prev, isPaused: true }));
  }, [emitAudioLevel]);

  const resumeRecording = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await controllerRef.current!.resume();
    setRecording((prev) => ({ ...prev, isPaused: false }));
  }, []);

  const stopRecording = useCallback(async (): Promise<string | null> => {
    if (!recordingRef.current.isRecording || recordingRef.current.isStopping) {
      return null;
    }
    const uiGen = ++uiSessionGenRef.current;
    pendingOpErrorRef.current = null;
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Success
    ).catch(() => {});
    setRecording((prev) => ({ ...prev, isStopping: true }));
    try {
      const result = await controllerRef.current!.stop(
        recordingRef.current.meetingTitle.trim() || defaultMeetingTitle()
      );
      await deactivateKeepAwake("meetily-live-recording").catch(() => {});
      interimTranslatorRef.current?.reset();
      lastWholeSecondRef.current = -1;
      emitAudioLevel(0);
      await refreshMeetings();
      if (uiGen === uiSessionGenRef.current) {
        const partialWarning =
          result.failedTranscriptCount > 0
            ? `Recording saved with ${result.failedTranscriptCount} unsaved transcript line(s).`
            : null;
        const opError = pendingOpErrorRef.current;
        pendingOpErrorRef.current = null;
        setRecording((prev) => ({
          isRecording: false,
          isPaused: false,
          isStopping: false,
          meetingId: null,
          meetingTitle: "",
          audioPath: null,
          recordingSeconds: 0,
          sessionStatus: "idle",
          activeModel: settingsRef.current.liveModel,
          statusMessage:
            partialWarning ??
            opError ??
            (prev.sessionStatus === "idle" ? prev.statusMessage : null),
          lines: [],
          preview: null,
          interimTranslations: [],
          suggestions: [],
          lastAutoNamedBanner: null,
        }));
      }
      return result.meetingId;
    } catch (error) {
      const stillActive = controllerRef.current?.isActive() ?? false;
      if (!stillActive) {
        await deactivateKeepAwake("meetily-live-recording").catch(() => {});
        interimTranslatorRef.current?.reset();
        lastWholeSecondRef.current = -1;
        emitAudioLevel(0);
      }
      if (uiGen === uiSessionGenRef.current) {
        const detail = error instanceof Error ? error.message : String(error);
        const opError = pendingOpErrorRef.current;
        pendingOpErrorRef.current = null;
        setRecording((prev) => ({
          ...prev,
          isRecording: stillActive,
          isStopping: false,
          ...(stillActive
            ? {}
            : {
                isPaused: false,
                meetingId: null,
                meetingTitle: "",
                audioPath: null,
                recordingSeconds: 0,
                sessionStatus: "idle" as const,
                lines: [],
                preview: null,
                interimTranslations: [],
                suggestions: [],
                lastAutoNamedBanner: null,
              }),
          statusMessage: prev.statusMessage ?? opError ?? detail,
        }));
      }
      throw error;
    }
  }, [refreshMeetings, emitAudioLevel]);

  const discardRecording = useCallback(async () => {
    if (!recordingRef.current.isRecording) return;
    const uiGen = ++uiSessionGenRef.current;
    pendingOpErrorRef.current = null;
    const discardedId =
      controllerRef.current?.getMeetingId() ?? recordingRef.current.meetingId;
    const discardedTexts = recordingRef.current.lines.map(
      (line) => line.transcript
    );
    if (discardedId) {
      discardedMeetingIdsRef.current.add(discardedId);
      clearLiveTranslationsForMeeting(discardedId, discardedTexts);
    }
    interimTranslatorRef.current?.reset();
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Warning
    ).catch(() => {});
    setRecording((prev) => ({ ...prev, isStopping: true }));
    const discardResult = await controllerRef.current!.discard();
    await deactivateKeepAwake("meetily-live-recording").catch(() => {});
    interimTranslatorRef.current?.reset();
    lastWholeSecondRef.current = -1;
    emitAudioLevel(0);
    await Promise.all([refreshMeetings(), refreshVoiceprints()]);
    if (uiGen === uiSessionGenRef.current) {
      const fallbackDiscardWarning = !discardResult.remoteConfirmed
        ? discardResult.pendingSessionIds.length > 0
          ? `Remote session cleanup unconfirmed for: ${discardResult.pendingSessionIds.join(", ")}`
          : "Remote session discard was not confirmed by server."
        : null;
      const opError = pendingOpErrorRef.current;
      pendingOpErrorRef.current = null;
      setRecording((prev) => ({
        isRecording: false,
        isPaused: false,
        isStopping: false,
        meetingId: null,
        meetingTitle: "",
        audioPath: null,
        recordingSeconds: 0,
        sessionStatus: "idle",
        activeModel: settingsRef.current.liveModel,
        statusMessage:
          (prev.sessionStatus === "idle" ? prev.statusMessage : null) ??
          opError ??
          fallbackDiscardWarning,
        lines: [],
        preview: null,
        interimTranslations: [],
        suggestions: [],
        lastAutoNamedBanner: null,
      }));
    }
  }, [refreshMeetings, refreshVoiceprints, emitAudioLevel]);

  const renameLiveSpeaker = useCallback(
    async (fromSpeaker: string, toSpeaker: string) => {
      const nextName = toSpeaker.trim();
      const controller = controllerRef.current;
      const meetingId = controller?.getMeetingId();
      const audioPath = controller?.getAudioPath();
      const sessionGen = controller?.getSessionGeneration();
      if (!controller || !meetingId || !nextName || sessionGen === undefined) {
        return;
      }
      if (discardedMeetingIdsRef.current.has(meetingId)) {
        return;
      }

      await renameSpeakerInMeeting(meetingId, fromSpeaker, nextName);

      // Re-verify session identity after async DB write so a discarded or
      // superseded recording is never mutated by a late rename.
      if (
        discardedMeetingIdsRef.current.has(meetingId) ||
        controller.getMeetingId() !== meetingId ||
        controller.getSessionGeneration() !== sessionGen
      ) {
        return;
      }

      controller.updateSpeakerLocally(fromSpeaker, nextName);

      const renamedMap = new Map([[fromSpeaker, nextName]]);
      setRecording((prev) =>
        prev.meetingId !== meetingId
          ? prev
          : {
              ...prev,
              lines: prev.lines.map((line) =>
                line.speaker === fromSpeaker ? { ...line, speaker: nextName } : line
              ),
              preview: remapPreviewSpeaker(prev.preview, renamedMap),
              suggestions: prev.suggestions.filter(
                (s) => s.speaker !== fromSpeaker
              ),
            }
      );

      // Passively enroll the speaker's voiceprint in the background, guarded
      // against persisting if this meeting is discarded while enrollment is in flight.
      const client = voiceClientRef.current;
      if (client && audioPath) {
        const rows = controller.getCommittedRows();
        void passivelyEnrollSpeaker({
          client,
          meetingId,
          audioPath,
          speakerName: nextName,
          rows,
          selfCanonical: settingsRef.current.meLabel,
          shouldPersist: () => !discardedMeetingIdsRef.current.has(meetingId),
        })
          .then((res) => {
            if (res.enrolled && !discardedMeetingIdsRef.current.has(meetingId)) {
              void refreshVoiceprints();
            }
          })
          .catch(() => {});
      }
    },
    [refreshVoiceprints]
  );

  const dismissSuggestion = useCallback((speaker: string) => {
    setRecording((prev) => ({
      ...prev,
      suggestions: prev.suggestions.filter((s) => s.speaker !== speaker),
    }));
  }, []);

  const dismissStatusMessage = useCallback(() => {
    pendingOpErrorRef.current = null;
    setRecording((prev) =>
      prev.statusMessage === null ? prev : { ...prev, statusMessage: null }
    );
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      settings,
      keyStatus,
      voiceClient,
      voiceprints,
      meetings,
      recording,
      subscribeAudioLevel,
      updateSettings,
      setTranslationMode,
      refreshCredentials,
      refreshVoiceprints,
      refreshMeetings,
      setMeetingTitleDraft,
      startRecording,
      pauseRecording,
      resumeRecording,
      stopRecording,
      discardRecording,
      renameLiveSpeaker,
      dismissSuggestion,
      dismissStatusMessage,
    }),
    [
      ready,
      settings,
      keyStatus,
      voiceClient,
      voiceprints,
      meetings,
      recording,
      subscribeAudioLevel,
      updateSettings,
      setTranslationMode,
      refreshCredentials,
      refreshVoiceprints,
      refreshMeetings,
      setMeetingTitleDraft,
      startRecording,
      pauseRecording,
      resumeRecording,
      stopRecording,
      discardRecording,
      renameLiveSpeaker,
      dismissSuggestion,
      dismissStatusMessage,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error("useApp must be used inside AppProvider");
  }
  return ctx;
}
