import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, PermissionsAndroid, Platform } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import * as Haptics from "expo-haptics";
import {
  defaultMeetingTitle,
  type CaptionTranslationMode,
  type VoiceApiClient,
  type WorkspaceAgendaEvent,
  type WorkspaceApiClient,
  type WorkspaceStatusResponse,
} from "@peacockery-meetily/shared";

import {
  getVoiceprintSyncState,
  listMeetings,
  listVoiceprintSummaries,
  renameSpeakerInMeeting,
  type MeetingListSummary,
  type TranscriptRow,
  type VoiceprintSummary,
} from "../db/database";
import {
  createVoiceClient,
  createWorkspaceClient,
  DEFAULT_MOBILE_SETTINGS,
  disconnectWorkspaceCredentials,
  getApiKeyStatus,
  getWorkspaceTokenStatus,
  loadMobileSettings,
  readWorkspaceToken,
  saveMobileSettingsPatch,
  storeWorkspaceToken,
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
  enrollSpeakerFromMeeting,
  syncCloudVoiceprints,
  type SpeakerContactMetadata,
  type SuggestedSpeakerMatch,
  type SyncCloudVoiceprintsResult,
} from "../services/voiceprints";
import {
  makeSyncTargetKey,
  VoiceprintSyncCoordinator,
} from "../services/voiceprint-sync-coordinator";
import {
  createEmptyWorkspaceSnapshot,
  executeDisconnectWorkspace,
  executeSaveWorkspaceConfig,
  executeTestWorkspaceConnection,
  extractMeetingContextHints,
  WorkspaceSyncCoordinator,
  type WorkspaceSyncSnapshot,
} from "../services/workspace-sync";

const FOREGROUND_SYNC_THROTTLE_MS = 60_000;

export interface VoiceprintLibraryStats {
  totalSamples: number;
  speakerCount: number;
  seededCount: number;
  localCount: number;
  cloudCount: number;
  updatedAt: string | null;
  lastSyncedAt: string | null;
  syncing: boolean;
  lastSyncError: string | null;
  speakers: VoiceprintSummary[];
}

export interface LiveRecordingState {
  isRecording: boolean;
  isPaused: boolean;
  isStopping: boolean;
  meetingId: string | null;
  meetingTitle: string;
  startedAt: string | null;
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
  meetingParticipants: string[];
  meetingParticipantEmails: string[];
  activeBriefKey: string | null;
}

export interface WorkspaceState extends WorkspaceSyncSnapshot {
  configured: boolean;
  label: string;
  tokenMasked: string | null;
}

export type AudioLevelListener = (rms: number) => void;

interface AppContextValue {
  ready: boolean;
  settings: MobileSettings;
  keyStatus: { configured: boolean; masked: string | null };
  voiceClient: VoiceApiClient | null;
  voiceprints: VoiceprintLibraryStats;
  workspace: WorkspaceState;
  selectedAgendaEvent: WorkspaceAgendaEvent | null;
  setSelectedAgendaEvent: (event: WorkspaceAgendaEvent | null) => void;
  saveWorkspaceConfig: (input: {
    url: string;
    label?: string;
    token?: string;
  }) => Promise<void>;
  testWorkspaceConnection: (draft?: {
    url?: string;
    token?: string;
  }) => Promise<WorkspaceStatusResponse>;
  syncWorkspace: () => Promise<WorkspaceSyncSnapshot | null>;
  disconnectWorkspace: () => Promise<void>;
  meetings: MeetingListSummary[];
  recording: LiveRecordingState;
  subscribeAudioLevel: (listener: AudioLevelListener) => () => void;
  updateSettings: (patch: Partial<MobileSettings>) => Promise<void>;
  setTranslationMode: (mode: CaptionTranslationMode) => Promise<void>;
  refreshCredentials: () => Promise<void>;
  refreshVoiceprints: (namespaceOverride?: string) => Promise<void>;
  syncVoiceprints: (options?: {
    forceFull?: boolean;
    namespace?: string;
  }) => Promise<SyncCloudVoiceprintsResult | null>;
  refreshMeetings: (query?: string) => Promise<void>;
  setMeetingTitleDraft: (title: string) => void;
  startRecording: (
    title?: string,
    options?: { event?: WorkspaceAgendaEvent | null }
  ) => Promise<void>;
  pauseRecording: () => Promise<void>;
  resumeRecording: () => Promise<void>;
  stopRecording: () => Promise<string | null>;
  discardRecording: () => Promise<void>;
  renameLiveSpeaker: (
    fromSpeaker: string,
    toSpeaker: string,
    contact?: SpeakerContactMetadata
  ) => Promise<void>;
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
  const [workspaceClient, setWorkspaceClient] =
    useState<WorkspaceApiClient | null>(null);
  const [workspaceTokenStatus, setWorkspaceTokenStatus] = useState<{
    configured: boolean;
    masked: string | null;
  }>({ configured: false, masked: null });
  const [workspaceSnapshot, setWorkspaceSnapshot] =
    useState<WorkspaceSyncSnapshot>(() => createEmptyWorkspaceSnapshot(""));
  const [selectedAgendaEvent, setSelectedAgendaEventState] =
    useState<WorkspaceAgendaEvent | null>(null);
  const [voiceprints, setVoiceprints] = useState<VoiceprintLibraryStats>({
    totalSamples: 0,
    speakerCount: 0,
    seededCount: 0,
    localCount: 0,
    cloudCount: 0,
    updatedAt: null,
    lastSyncedAt: null,
    syncing: false,
    lastSyncError: null,
    speakers: [],
  });
  const [meetings, setMeetings] = useState<MeetingListSummary[]>([]);

  const [recording, setRecording] = useState<LiveRecordingState>({
    isRecording: false,
    isPaused: false,
    isStopping: false,
    meetingId: null,
    meetingTitle: "",
    startedAt: null,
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
    meetingParticipants: [],
    meetingParticipantEmails: [],
    activeBriefKey: null,
  });

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const voiceClientRef = useRef(voiceClient);
  voiceClientRef.current = voiceClient;
  const workspaceClientRef = useRef(workspaceClient);
  workspaceClientRef.current = workspaceClient;
  const selectedAgendaEventRef = useRef(selectedAgendaEvent);
  selectedAgendaEventRef.current = selectedAgendaEvent;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const workspaceCoordinatorRef = useRef<WorkspaceSyncCoordinator | null>(null);
  if (!workspaceCoordinatorRef.current) {
    workspaceCoordinatorRef.current = new WorkspaceSyncCoordinator((snap) => {
      setWorkspaceSnapshot(snap);
    });
  }
  const workspaceOpGenRef = useRef(0);
  const uiSessionGenRef = useRef(0);
  const discardedMeetingIdsRef = useRef<Set<string>>(new Set());
  const pendingOpErrorRef = useRef<string | null>(null);
  const lastSyncAttemptMsRef = useRef(0);
  const syncCoordinatorRef = useRef<VoiceprintSyncCoordinator | null>(null);
  if (!syncCoordinatorRef.current) {
    syncCoordinatorRef.current = new VoiceprintSyncCoordinator({
      runSync: ({ client, namespace, forceFull }, { shouldContinue }) =>
        syncCloudVoiceprints(client, { namespace, forceFull, shouldContinue }),
      onSyncStart: () => {
        setVoiceprints((prev) => ({
          ...prev,
          syncing: true,
          lastSyncError: null,
        }));
      },
      onPublish: async (result, target) => {
        const coordinator = syncCoordinatorRef.current;
        const [summary, syncState] = await Promise.all([
          listVoiceprintSummaries(target.namespace, target.ownerScope),
          getVoiceprintSyncState(target.namespace, target.ownerScope),
        ]);
        if (
          !coordinator ||
          !coordinator.isCurrent(target.generation, target.targetKey)
        ) {
          return;
        }
        setVoiceprints((prev) => ({
          ...prev,
          ...summary,
          syncing: false,
          lastSyncedAt:
            result.lastSyncedAt ??
            syncState?.last_synced_at ??
            prev.lastSyncedAt,
          updatedAt:
            result.lastSyncedAt ?? syncState?.last_synced_at ?? prev.updatedAt,
          lastSyncError: result.synced ? null : result.error,
        }));
      },
      onError: (err) => {
        setVoiceprints((prev) => ({
          ...prev,
          syncing: false,
          lastSyncError: err.message,
        }));
      },
      onIdle: () => {
        setVoiceprints((prev) =>
          prev.syncing ? { ...prev, syncing: false } : prev
        );
      },
    });
  }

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

  const refreshVoiceprints = useCallback(
    async (namespaceOverride?: string, ownerScopeOverride?: string) => {
      const ns =
        namespaceOverride?.trim() || settingsRef.current.voiceprintNamespace;
      const ownerScope =
        ownerScopeOverride !== undefined
          ? ownerScopeOverride
          : (voiceClientRef.current?.ownerScope ?? "");
      const coordinator = syncCoordinatorRef.current!;
      const expectedKey = makeSyncTargetKey(ownerScope, ns);
      if (coordinator.getActiveTargetKey() === "") {
        coordinator.setActiveTarget(ownerScope, ns);
      }
      const gen = coordinator.getGeneration();
      const [summary, syncState] = await Promise.all([
        listVoiceprintSummaries(ns, ownerScope),
        getVoiceprintSyncState(ns, ownerScope),
      ]);
      if (!coordinator.isCurrent(gen, expectedKey)) {
        return;
      }
      setVoiceprints((prev) => ({
        ...prev,
        ...summary,
        lastSyncedAt: syncState?.last_synced_at ?? null,
        updatedAt: syncState?.last_synced_at ?? null,
      }));
    },
    []
  );

  const syncVoiceprints = useCallback(
    async (options?: {
      forceFull?: boolean;
      namespace?: string;
    }): Promise<SyncCloudVoiceprintsResult | null> => {
      const client = voiceClientRef.current;
      if (!client) {
        return null;
      }
      lastSyncAttemptMsRef.current = Date.now();
      const targetNamespace =
        options?.namespace?.trim() || settingsRef.current.voiceprintNamespace;
      return syncCoordinatorRef.current!.requestSync({
        client,
        namespace: targetNamespace,
        forceFull: options?.forceFull,
      });
    },
    []
  );

  const syncWorkspace = useCallback(async (): Promise<WorkspaceSyncSnapshot | null> => {
    const client = workspaceClientRef.current;
    if (!client) {
      return null;
    }
    return workspaceCoordinatorRef.current!.requestSync({ client });
  }, []);

  const setSelectedAgendaEvent = useCallback(
    (event: WorkspaceAgendaEvent | null) => {
      selectedAgendaEventRef.current = event;
      setSelectedAgendaEventState(event);
      if (event && !recordingRef.current.isRecording) {
        setRecording((prev) => ({ ...prev, meetingTitle: event.title }));
      }
    },
    []
  );

  const saveWorkspaceConfig = useCallback(
    async (input: { url: string; label?: string; token?: string }) => {
      await executeSaveWorkspaceConfig({
        savedUrl: settingsRef.current.workspaceUrl,
        input,
        readSavedToken: readWorkspaceToken,
        storeToken: storeWorkspaceToken,
        saveSettings: saveMobileSettingsPatch,
        getTokenStatus: getWorkspaceTokenStatus,
        coordinator: workspaceCoordinatorRef.current!,
        onBeginCommit: () => {
          const opGen = ++workspaceOpGenRef.current;
          return () => opGen === workspaceOpGenRef.current;
        },
        onCommit: ({ settings: updated, tokenStatus, client }) => {
          setSettings(updated);
          settingsRef.current = updated;
          setWorkspaceTokenStatus(tokenStatus);
          setWorkspaceClient(client);
          workspaceClientRef.current = client;
          selectedAgendaEventRef.current = null;
          setSelectedAgendaEventState(null);
        },
        onRollbackClient: () => {
          workspaceClientRef.current = null;
          setWorkspaceClient(null);
          selectedAgendaEventRef.current = null;
          setSelectedAgendaEventState(null);
        },
      });
    },
    []
  );

  const testWorkspaceConnection = useCallback(
    async (draft?: {
      url?: string;
      token?: string;
    }): Promise<WorkspaceStatusResponse> =>
      executeTestWorkspaceConnection({
        savedUrl: settingsRef.current.workspaceUrl,
        draft,
        readSavedToken: readWorkspaceToken,
      }),
    []
  );

  const disconnectWorkspace = useCallback(async () => {
    const opGen = ++workspaceOpGenRef.current;
    const previousSelectedEvent = selectedAgendaEventRef.current;
    await executeDisconnectWorkspace({
      coordinator: workspaceCoordinatorRef.current!,
      onClearSyncState: () => {
        workspaceClientRef.current = null;
        setWorkspaceClient(null);
        selectedAgendaEventRef.current = null;
        setSelectedAgendaEventState(null);
        if (
          previousSelectedEvent &&
          !recordingRef.current.isRecording &&
          recordingRef.current.meetingTitle === previousSelectedEvent.title
        ) {
          setRecording((prev) =>
            prev.isRecording ? prev : { ...prev, meetingTitle: "" }
          );
        }
      },
      clearCredentialsAndSettings: disconnectWorkspaceCredentials,
      onCredentialsCleared: (updated) => {
        if (opGen !== workspaceOpGenRef.current) {
          return;
        }
        setSettings(updated);
        settingsRef.current = updated;
        setWorkspaceTokenStatus({ configured: false, masked: null });
      },
      onClearFailed: async () => {
        if (opGen !== workspaceOpGenRef.current) {
          return;
        }
        const tokenStatus = await getWorkspaceTokenStatus().catch(() => null);
        if (tokenStatus && opGen === workspaceOpGenRef.current) {
          setWorkspaceTokenStatus(tokenStatus);
        }
      },
    });
  }, []);

  const refreshMeetings = useCallback(async (query?: string) => {
    const rows = await listMeetings(query);
    setMeetings(rows);
  }, []);

  const refreshCredentials = useCallback(async () => {
    const wsOpGen = ++workspaceOpGenRef.current;
    const loaded = await loadMobileSettings();
    const [status, client, wsTokenStatus, wsClient] = await Promise.all([
      getApiKeyStatus(),
      createVoiceClient(loaded),
      getWorkspaceTokenStatus(loaded.workspaceUrl),
      createWorkspaceClient(loaded),
    ]);
    const ownerScope = client?.ownerScope ?? "";
    syncCoordinatorRef.current!.setActiveTarget(
      ownerScope,
      loaded.voiceprintNamespace
    );
    setSettings(loaded);
    setKeyStatus(status);
    setVoiceClient(client);
    voiceClientRef.current = client;
    settingsRef.current = loaded;
    controllerRef.current?.setTranslationMode(loaded.captionTranslationMode);
    if (wsOpGen === workspaceOpGenRef.current) {
      setWorkspaceTokenStatus(wsTokenStatus);
      setWorkspaceClient(wsClient);
      workspaceClientRef.current = wsClient;
      if (wsClient) {
        workspaceCoordinatorRef.current!.setActiveScope(wsClient.workspaceScope);
        void workspaceCoordinatorRef.current!.requestSync({ client: wsClient });
      } else {
        workspaceCoordinatorRef.current!.clear();
        selectedAgendaEventRef.current = null;
        setSelectedAgendaEventState(null);
      }
    }
    await refreshVoiceprints(loaded.voiceprintNamespace, ownerScope);
    if (client) {
      void syncVoiceprints({ namespace: loaded.voiceprintNamespace });
    }
  }, [refreshVoiceprints, syncVoiceprints]);

  useEffect(() => {
    let mounted = true;
    const bootstrap = async () => {
      const wsOpGen = workspaceOpGenRef.current;
      try {
        const loaded = await loadMobileSettings();
        const [status, client, wsTokenStatus, wsClient, meetingRows] =
          await Promise.all([
            getApiKeyStatus(),
            createVoiceClient(loaded),
            getWorkspaceTokenStatus(loaded.workspaceUrl),
            createWorkspaceClient(loaded),
            listMeetings(),
          ]);
        const ownerScope = client?.ownerScope ?? "";
        syncCoordinatorRef.current!.setActiveTarget(
          ownerScope,
          loaded.voiceprintNamespace
        );
        const [vpSummary, syncState] = await Promise.all([
          listVoiceprintSummaries(loaded.voiceprintNamespace, ownerScope),
          getVoiceprintSyncState(loaded.voiceprintNamespace, ownerScope),
        ]);

        if (!mounted) return;
        setSettings(loaded);
        settingsRef.current = loaded;
        setKeyStatus(status);
        setVoiceClient(client);
        voiceClientRef.current = client;
        if (wsOpGen === workspaceOpGenRef.current) {
          setWorkspaceTokenStatus(wsTokenStatus);
          setWorkspaceClient(wsClient);
          workspaceClientRef.current = wsClient;
        }
        setVoiceprints({
          ...vpSummary,
          updatedAt: syncState?.last_synced_at ?? null,
          lastSyncedAt: syncState?.last_synced_at ?? null,
          syncing: false,
          lastSyncError: null,
        });
        setMeetings(meetingRows);
        setRecording((prev) => ({
          ...prev,
          activeModel: loaded.liveModel,
        }));
        controllerRef.current?.setTranslationMode(
          loaded.captionTranslationMode
        );

        // Non-blocking boot sync once clients are ready.
        if (client) {
          void syncVoiceprints({ namespace: loaded.voiceprintNamespace });
        }
        if (wsOpGen === workspaceOpGenRef.current) {
          if (wsClient) {
            workspaceCoordinatorRef.current!.setActiveScope(
              wsClient.workspaceScope
            );
            void workspaceCoordinatorRef.current!.requestSync({
              client: wsClient,
            });
          } else {
            workspaceCoordinatorRef.current!.clear();
          }
        }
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
  }, [syncVoiceprints]);

  // Throttled foreground return cloud sync (every >= 60s when returning to active).
  useEffect(() => {
    let previousState = AppState.currentState;
    const sub = AppState.addEventListener("change", (nextState) => {
      const wasBackground =
        previousState === "background" || previousState === "inactive";
      previousState = nextState;
      if (wasBackground && nextState === "active") {
        const elapsed = Date.now() - lastSyncAttemptMsRef.current;
        if (elapsed >= FOREGROUND_SYNC_THROTTLE_MS) {
          if (voiceClientRef.current) {
            void syncVoiceprints();
          }
          if (workspaceClientRef.current) {
            void syncWorkspace();
          }
        }
      }
    });
    return () => {
      sub.remove();
    };
  }, [syncVoiceprints, syncWorkspace]);

  const updateSettings = useCallback(
    async (patch: Partial<MobileSettings>) => {
      const updated = await saveMobileSettingsPatch(patch);
      setSettings(updated);
      settingsRef.current = updated;
      controllerRef.current?.setTranslationMode(updated.captionTranslationMode);
      let nextClient = voiceClientRef.current;
      if (patch.baseUrl !== undefined) {
        nextClient = await createVoiceClient(updated);
        setVoiceClient(nextClient);
        voiceClientRef.current = nextClient;
      }
      if (patch.liveModel !== undefined) {
        setRecording((prev) =>
          prev.isRecording ? prev : { ...prev, activeModel: updated.liveModel }
        );
      }
      if (
        patch.baseUrl !== undefined ||
        patch.voiceprintNamespace !== undefined
      ) {
        const nextOwnerScope = nextClient?.ownerScope ?? "";
        syncCoordinatorRef.current!.setActiveTarget(
          nextOwnerScope,
          updated.voiceprintNamespace
        );
        await refreshVoiceprints(updated.voiceprintNamespace, nextOwnerScope);
        if (nextClient) {
          void syncVoiceprints({ namespace: updated.voiceprintNamespace });
        }
      }
    },
    [refreshVoiceprints, syncVoiceprints]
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
    async (
      titleArg?: string,
      options?: { event?: WorkspaceAgendaEvent | null }
    ) => {
      await requestMobileRecordingPermissions();
      const activeEvent =
        options?.event !== undefined
          ? options.event
          : selectedAgendaEventRef.current;
      const hints = extractMeetingContextHints(
        activeEvent,
        settingsRef.current.meLabel
      );
      const rawTitle = (
        titleArg ??
        activeEvent?.title ??
        recordingRef.current.meetingTitle
      ).trim();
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
          keyterms: hints.keyterms,
          extraPriorLabels: hints.priorLabels,
        });
      } catch (error) {
        await deactivateKeepAwake("meetily-live-recording").catch(() => {});
        throw error;
      }

      if (uiGen !== uiSessionGenRef.current) {
        return;
      }

      const startedAt = new Date().toISOString();
      setRecording((prev) => ({
        isRecording: true,
        isPaused: false,
        isStopping: false,
        meetingId: started.meetingId,
        meetingTitle: title,
        startedAt,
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
        meetingParticipants: hints.participantNames,
        meetingParticipantEmails: hints.participantEmails,
        activeBriefKey: activeEvent ? `event:${activeEvent.id}` : null,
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
      // Drain any deferred live speaker enrollments now that the recording is saved.
      if (voiceClientRef.current) {
        void syncVoiceprints({
          namespace: settingsRef.current.voiceprintNamespace,
        });
      }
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
          startedAt: null,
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
          meetingParticipants: [],
          meetingParticipantEmails: [],
          activeBriefKey: null,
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
                startedAt: null,
                audioPath: null,
                recordingSeconds: 0,
                sessionStatus: "idle" as const,
                lines: [],
                preview: null,
                interimTranslations: [],
                suggestions: [],
                lastAutoNamedBanner: null,
                meetingParticipants: [],
                meetingParticipantEmails: [],
                activeBriefKey: null,
              }),
          statusMessage: prev.statusMessage ?? opError ?? detail,
        }));
      }
      throw error;
    }
  }, [refreshMeetings, syncVoiceprints, emitAudioLevel]);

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
    const discardResult = await controllerRef.current!.discard(
      voiceClientRef.current
    );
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
        startedAt: null,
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
        meetingParticipants: [],
        meetingParticipantEmails: [],
        activeBriefKey: null,
      }));
    }
  }, [refreshMeetings, refreshVoiceprints, emitAudioLevel]);

  const renameLiveSpeaker = useCallback(
    async (
      fromSpeaker: string,
      toSpeaker: string,
      contact?: SpeakerContactMetadata
    ) => {
      const nextName = toSpeaker.trim();
      const controller = controllerRef.current;
      const meetingId = controller?.getMeetingId();
      const audioPath = controller?.getAudioPath() ?? null;
      const sessionGen = controller?.getSessionGeneration();
      if (!controller || !meetingId || !nextName || sessionGen === undefined) {
        return;
      }
      if (discardedMeetingIdsRef.current.has(meetingId)) {
        return;
      }

      const affectedRawSpeakers = await renameSpeakerInMeeting(
        meetingId,
        fromSpeaker,
        nextName
      );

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

      // Hold speaker enrollment intent durably in `pending_voiceprint_enrollments`
      // without uploading to Cloud D1 while this recording is still active, so
      // discarding the recording guarantees zero leaked cloud voiceprints.
      const client = voiceClientRef.current;
      const rows = controller.getCommittedRows();
      const fallbackRawSpeakers =
        affectedRawSpeakers.length > 0
          ? affectedRawSpeakers
          : [
              ...new Set(
                rows
                  .filter((r) => r.speaker === nextName)
                  .map((r) => r.raw_speaker?.trim() || r.speaker?.trim() || "")
                  .filter(Boolean)
              ),
            ];
      if (client || audioPath) {
        void enrollSpeakerFromMeeting({
          client,
          meetingId,
          audioPath,
          speakerName: nextName,
          rawSpeakerLabels: fallbackRawSpeakers,
          rows,
          namespace: settingsRef.current.voiceprintNamespace,
          contact,
          selfCanonical: settingsRef.current.meLabel,
          deferCloudUpload: true,
          shouldPersist: () => !discardedMeetingIdsRef.current.has(meetingId),
        })
          .then((res) => {
            if (
              (res.enrolled || res.syncedToCloud) &&
              !discardedMeetingIdsRef.current.has(meetingId)
            ) {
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

  const workspace = useMemo<WorkspaceState>(
    () => ({
      ...workspaceSnapshot,
      configured: Boolean(workspaceClient),
      label: settings.workspaceLabel?.trim() || "Workspace Portal",
      tokenMasked: workspaceTokenStatus.masked,
    }),
    [
      workspaceSnapshot,
      workspaceClient,
      settings.workspaceLabel,
      workspaceTokenStatus.masked,
    ]
  );

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      settings,
      keyStatus,
      voiceClient,
      voiceprints,
      workspace,
      selectedAgendaEvent,
      setSelectedAgendaEvent,
      saveWorkspaceConfig,
      testWorkspaceConnection,
      syncWorkspace,
      disconnectWorkspace,
      meetings,
      recording,
      subscribeAudioLevel,
      updateSettings,
      setTranslationMode,
      refreshCredentials,
      refreshVoiceprints,
      syncVoiceprints,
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
      workspace,
      selectedAgendaEvent,
      setSelectedAgendaEvent,
      saveWorkspaceConfig,
      testWorkspaceConnection,
      syncWorkspace,
      disconnectWorkspace,
      meetings,
      recording,
      subscribeAudioLevel,
      updateSettings,
      setTranslationMode,
      refreshCredentials,
      refreshVoiceprints,
      syncVoiceprints,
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
