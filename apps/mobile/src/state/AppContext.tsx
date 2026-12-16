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
import {
  LiveInterimTranslator,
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
  audioLevel: number;
  sessionStatus: LiveSessionStatus;
  activeModel: string;
  statusMessage: string | null;
  lines: TranscriptRow[];
  preview: LivePreviewState | null;
  interimTranslations: InterimTranslationItem[];
  suggestions: SuggestedSpeakerMatch[];
  lastAutoNamedBanner: string | null;
}

interface AppContextValue {
  ready: boolean;
  settings: MobileSettings;
  keyStatus: { configured: boolean; masked: string | null };
  voiceClient: VoiceApiClient | null;
  voiceprints: VoiceprintLibraryStats;
  meetings: MeetingListSummary[];
  recording: LiveRecordingState;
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
    meetingTitle: defaultMeetingTitle(),
    audioPath: null,
    recordingSeconds: 0,
    audioLevel: 0,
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

  const interimTranslatorRef = useRef<LiveInterimTranslator | null>(null);
  if (!interimTranslatorRef.current) {
    interimTranslatorRef.current = new LiveInterimTranslator((items) => {
      setRecording((prev) => ({ ...prev, interimTranslations: items }));
    });
  }

  const controllerRef = useRef<LiveRecordingController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new LiveRecordingController({
      onStatusChange: (status, activeModel, message) => {
        setRecording((prev) => ({
          ...prev,
          sessionStatus: status,
          activeModel,
          statusMessage: message ?? null,
        }));
      },
      onAudioLevel: (rms, secs) => {
        setRecording((prev) => ({
          ...prev,
          audioLevel: rms,
          recordingSeconds: secs,
        }));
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
            settingsRef.current.translateLiveInterim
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
          .map((a) => `${a.speaker} → ${a.matchedName} (${Math.round(a.score * 100)}%)`)
          .join(" • ");
        setRecording((prev) => ({
          ...prev,
          lines: prev.lines.map((line) =>
            line.speaker && renamedMap.has(line.speaker)
              ? { ...line, speaker: renamedMap.get(line.speaker)! }
              : line
          ),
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
      const title =
        (titleArg ?? recording.meetingTitle).trim() || defaultMeetingTitle();

      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(
        () => {}
      );
      await activateKeepAwakeAsync("meetily-live-recording").catch(() => {});

      const started = await controllerRef.current!.start({
        title,
        client: voiceClientRef.current,
        liveModel: settingsRef.current.liveModel,
        novaFallback: settingsRef.current.novaFallback,
        language: settingsRef.current.language,
        meLabel: settingsRef.current.meLabel,
        translationMode: settingsRef.current.captionTranslationMode,
      });

      setRecording({
        isRecording: true,
        isPaused: false,
        isStopping: false,
        meetingId: started.meetingId,
        meetingTitle: title,
        audioPath: started.audioPath,
        recordingSeconds: 0,
        audioLevel: 0,
        sessionStatus: voiceClientRef.current ? "connecting" : "offline",
        activeModel: settingsRef.current.liveModel,
        statusMessage: voiceClientRef.current
          ? "Connecting live speech…"
          : "Offline local recording",
        lines: [],
        preview: null,
        interimTranslations: [],
        suggestions: [],
        lastAutoNamedBanner: null,
      });
    },
    [recording.meetingTitle]
  );

  const pauseRecording = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await controllerRef.current!.pause();
    setRecording((prev) => ({ ...prev, isPaused: true, audioLevel: 0 }));
  }, []);

  const resumeRecording = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await controllerRef.current!.resume();
    setRecording((prev) => ({ ...prev, isPaused: false }));
  }, []);

  const stopRecording = useCallback(async (): Promise<string | null> => {
    if (!recording.isRecording) return null;
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Success
    ).catch(() => {});
    setRecording((prev) => ({ ...prev, isStopping: true }));
    try {
      const result = await controllerRef.current!.stop(
        recording.meetingTitle.trim() || defaultMeetingTitle()
      );
      await deactivateKeepAwake("meetily-live-recording").catch(() => {});
      interimTranslatorRef.current?.reset();
      await refreshMeetings();
      setRecording({
        isRecording: false,
        isPaused: false,
        isStopping: false,
        meetingId: null,
        meetingTitle: defaultMeetingTitle(),
        audioPath: null,
        recordingSeconds: 0,
        audioLevel: 0,
        sessionStatus: "idle",
        activeModel: settingsRef.current.liveModel,
        statusMessage: null,
        lines: [],
        preview: null,
        interimTranslations: [],
        suggestions: [],
        lastAutoNamedBanner: null,
      });
      return result.meetingId;
    } catch (error) {
      setRecording((prev) => ({ ...prev, isStopping: false }));
      throw error;
    }
  }, [recording.isRecording, recording.meetingTitle, refreshMeetings]);

  const discardRecording = useCallback(async () => {
    if (!recording.isRecording) return;
    void Haptics.notificationAsync(
      Haptics.NotificationFeedbackType.Warning
    ).catch(() => {});
    await controllerRef.current!.discard();
    await deactivateKeepAwake("meetily-live-recording").catch(() => {});
    interimTranslatorRef.current?.reset();
    await refreshMeetings();
    setRecording({
      isRecording: false,
      isPaused: false,
      isStopping: false,
      meetingId: null,
      meetingTitle: defaultMeetingTitle(),
      audioPath: null,
      recordingSeconds: 0,
      audioLevel: 0,
      sessionStatus: "idle",
      activeModel: settingsRef.current.liveModel,
      statusMessage: null,
      lines: [],
      preview: null,
      interimTranslations: [],
      suggestions: [],
      lastAutoNamedBanner: null,
    });
  }, [recording.isRecording, refreshMeetings]);

  const renameLiveSpeaker = useCallback(
    async (fromSpeaker: string, toSpeaker: string) => {
      const nextName = toSpeaker.trim();
      const meetingId = controllerRef.current?.getMeetingId();
      const audioPath = controllerRef.current?.getAudioPath();
      if (!meetingId || !nextName) return;

      await renameSpeakerInMeeting(meetingId, fromSpeaker, nextName);
      controllerRef.current?.updateSpeakerLocally(fromSpeaker, nextName);

      setRecording((prev) => ({
        ...prev,
        lines: prev.lines.map((line) =>
          line.speaker === fromSpeaker ? { ...line, speaker: nextName } : line
        ),
        suggestions: prev.suggestions.filter((s) => s.speaker !== fromSpeaker),
      }));

      // Passively enroll the speaker's voiceprint in the background!
      const client = voiceClientRef.current;
      if (client && audioPath) {
        const rows = controllerRef.current?.getCommittedRows() ?? [];
        void passivelyEnrollSpeaker({
          client,
          meetingId,
          audioPath,
          speakerName: nextName,
          rows,
          selfCanonical: settingsRef.current.meLabel,
        })
          .then((res) => {
            if (res.enrolled) {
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

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      settings,
      keyStatus,
      voiceClient,
      voiceprints,
      meetings,
      recording,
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
    }),
    [
      ready,
      settings,
      keyStatus,
      voiceClient,
      voiceprints,
      meetings,
      recording,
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
