/**
 * The one wrapper around the Rust contract (ARCHITECTURE.md §8 commands, §9 events).
 * Tauri maps the camelCase argument keys below to the snake_case Rust parameters.
 */

import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";

import type { SummaryDataResponse, SummaryProcessResponse } from "@/types";
import type {
  AppUpdateProgress,
  AppUpdateRelease,
  CallContact,
  AudioDevice,
  CalendarEvent,
  CalendarSnapshot,
  CloudSpeaker,
  RecordingMode,
  AudioFileInfo,
  AudioLevels,
  ConnectionTestResult,
  DeleteVoiceprintSpeakerResponse,
  DiscardRecordingResult,
  FinalTranscriptStatus,
  FinalTranscriptStatusResult,
  ImportCompleteEvent,
  ImportErrorEvent,
  ImportProgressEvent,
  KeyStatus,
  LiveLine,
  LiveTranscriptionStatus,
  MeetingBriefPayload,
  MeetingListItem,
  MeetingMetadata,
  MeetingTitleUpdatedEvent,
  MeetingTranscriptsPage,
  MergeVoiceprintSpeakerResponse,
  MicDeviceSwitchedEvent,
  MicIsolationPreference,
  MicIsolationState,
  MicRecoveryExhaustedEvent,
  MicSwapFailedEvent,
  OutlookConnection,
  OutlookContactsSearchResult,
  ProcessTranscriptResult,
  PublicationStatus,
  RecordingAudioEvent,
  RecordingDiscardedEvent,
  RecordingErrorEvent,
  RecordingPreferences,
  RecordingStartedEvent,
  RecordingState,
  RecordingStoppedEvent,
  RecordingStoppingEvent,
  SaveWorkspaceSettingsInput,
  StartImportResult,
  StartRecordingResult,
  StopRecordingResult,
  SummaryTemplate,
  SystemDeviceChangedEvent,
  TranscriptInterim,
  TranscriptSearchResult,
  TranscriptSourceQuery,
  TranscriptUpdate,
  UpdateVoiceprintSpeakerPatch,
  UpsertVoiceprintSpeakerInput,
  VoiceModels,
  VoiceSettings,
  VoiceprintSpeakerItem,
  VoiceprintStatus,
  VoiceprintSyncSummary,
  WorkspaceConnectionTestResult,
  WorkspaceContactsSearchResult,
  WorkspaceSettings,
  WorkspaceSyncSummary,
} from "@/types/voice";

/** Bound the start call so a hung native start settles into an error instead of a spinner. */
const START_TIMEOUT_MS = 120_000;

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function on<T>(
  event: string,
  callback: (payload: T) => void
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => {
      /* Browser preview has no native events. */
    });
  }

  return listen<T>(event, (e) => callback(e.payload));
}

export const voiceService = {
  // --- Recording ---------------------------------------------------------
  getRecordingCalendar: () =>
    invoke<CalendarSnapshot | null>("get_recording_calendar"),
  getAudioDevices: () => invoke<AudioDevice[]>("get_audio_devices"),
  startRecording: (
    micDeviceName: string | null,
    systemDeviceName: string | null,
    meetingName: string,
    recordingMode: RecordingMode,
    calendarEvent: CalendarEvent | null,
    publishToWorkspace: boolean,
    briefKey?: string,
    contact?: CallContact
  ) =>
    withTimeout(
      invoke<StartRecordingResult>("start_recording_with_devices_and_meeting", {
        meetingName,
        recordingMode,
        calendarEvent,
        publishToWorkspace,
        briefKey,
        contact,
        micDeviceName,
        systemDeviceName,
      }),
      START_TIMEOUT_MS,
      "Recording start timed out after 120s"
    ),
  stopRecording: () => invoke<StopRecordingResult>("stop_recording"),
  discardRecording: () => invoke<DiscardRecordingResult>("discard_recording"),
  pauseRecording: () => invoke<void>("pause_recording"),
  resumeRecording: () => invoke<void>("resume_recording"),
  getRecordingState: () => invoke<RecordingState>("get_recording_state"),

  getTranscriptHistory: () => invoke<LiveLine[]>("get_transcript_history"),
  meetingFocusEnabled: () => invoke<boolean>("meeting_focus_enabled"),
  setMeetingFocus: (enabled: boolean) =>
    invoke<void>("set_meeting_focus", { enabled }),
  getRecordingPreferences: () =>
    invoke<RecordingPreferences>("get_recording_preferences"),
  setRecordingPreferences: (preferences: RecordingPreferences) =>
    invoke<void>("set_recording_preferences", { preferences }),
  setPreferredAudioDevices: (
    preferredMicDevice: string | null,
    preferredSystemDevice: string | null
  ) =>
    invoke<RecordingPreferences>("set_preferred_audio_devices", {
      preferredMicDevice,
      preferredSystemDevice,
    }),
  setMicIsolationPreference: (micIsolation: MicIsolationPreference) =>
    invoke<RecordingPreferences>("set_mic_isolation_preference", {
      micIsolation,
    }),
  getDefaultRecordingsFolderPath: () =>
    invoke<string>("get_default_recordings_folder_path"),
  openRecordingsFolder: () => invoke<void>("open_recordings_folder"),
  startAudioLevelMonitoring: (deviceNames: string[]) =>
    invoke<void>("start_audio_level_monitoring", { deviceNames }),
  stopAudioLevelMonitoring: () => invoke<void>("stop_audio_level_monitoring"),
  switchRecordingDevices: (
    micDeviceName: string | null,
    systemDeviceName: string | null
  ) =>
    invoke<void>("switch_recording_devices", {
      micDeviceName,
      systemDeviceName,
    }),
  setRecordingMicIsolation: (overrideEnabled: boolean | null) =>
    invoke<MicIsolationState>("set_recording_mic_isolation", {
      overrideEnabled,
    }),

  // --- Voice settings ----------------------------------------------------
  getSettings: () => invoke<VoiceSettings>("voice_get_settings"),
  saveSettings: (settings: VoiceSettings) =>
    invoke<VoiceSettings>("voice_save_settings", { settings }),
  getKeyStatus: () => invoke<KeyStatus>("voice_get_key_status"),
  testConnection: () => invoke<ConnectionTestResult>("voice_test_connection"),
  listModels: () => invoke<VoiceModels>("voice_list_models"),
  activateAccess: (code: string) => invoke<string>("activate_access", { code }),
  translateCaption: (
    language: string,
    text: string,
    targetLanguage: "en" | "zh-TW" = "en"
  ) => invoke<string>("translate_caption", { language, targetLanguage, text }),

  // --- Publication, Outlook, Updates -------------------------------------
  getPublicationDefault: () => invoke<boolean>("publication_default"),
  setPublicationDefault: (enabled: boolean) =>
    invoke<void>("publication_set_default", { enabled }),
  getPublicationStatus: (meetingId: string) =>
    invoke<PublicationStatus | null>("publication_status", { meetingId }),
  setPublicationEnabled: (meetingId: string, enabled: boolean) =>
    invoke<PublicationStatus | null>("publication_set_enabled", {
      enabled,
      meetingId,
    }),
  retryPublication: (meetingId: string) =>
    invoke<void>("publication_retry", { meetingId }),
  openPublication: (meetingId: string) =>
    invoke<void>("publication_open", { meetingId }),

  getOutlookStatus: () => invoke<OutlookConnection>("outlook_status"),
  connectOutlook: () => invoke<OutlookConnection>("outlook_connect"),
  disconnectOutlook: () => invoke<void>("outlook_disconnect"),
  selectOutlookCalendar: (calendar: string) =>
    invoke<void>("outlook_select", { calendar }),
  searchOutlookContacts: (query?: string) =>
    invoke<OutlookContactsSearchResult>("search_outlook_contacts", {
      query: query ?? null,
    }),

  // --- Optional Workspace Sync ------------------------------------------
  getWorkspaceSettings: () =>
    invoke<WorkspaceSettings>("get_workspace_settings"),
  saveWorkspaceSettings: (input: SaveWorkspaceSettingsInput) =>
    invoke<WorkspaceSettings>("save_workspace_settings", { input }),
  testWorkspaceConnection: (input?: SaveWorkspaceSettingsInput | null) =>
    invoke<WorkspaceConnectionTestResult>("test_workspace_connection", {
      input: input ?? null,
    }),
  disconnectWorkspace: () => invoke<WorkspaceSettings>("disconnect_workspace"),
  syncWorkspaceNow: () => invoke<WorkspaceSyncSummary>("sync_workspace_now"),
  searchWorkspaceContacts: (query?: string) =>
    invoke<WorkspaceContactsSearchResult>("search_workspace_contacts", {
      query: query ?? null,
    }),

  checkAppUpdate: () => invoke<AppUpdateRelease | null>("check_app_update"),
  installAppUpdate: (
    version: string,
    onProgress: (event: AppUpdateProgress) => void
  ) => {
    const channel = new Channel<AppUpdateProgress>(onProgress);

    return invoke<void>("install_app_update", {
      onProgress: channel,
      version,
    });
  },

  // --- Meetings / transcripts -------------------------------------------
  getMeetings: () => invoke<MeetingListItem[]>("api_get_meetings"),
  searchTranscripts: (query: string) =>
    invoke<TranscriptSearchResult[]>("api_search_transcripts", { query }),
  getMeetingMetadata: (meetingId: string) =>
    invoke<MeetingMetadata>("api_get_meeting_metadata", { meetingId }),
  getMeetingTranscripts: (
    meetingId: string,
    limit: number,
    offset: number,
    source: TranscriptSourceQuery = "best"
  ) =>
    invoke<MeetingTranscriptsPage>("api_get_meeting_transcripts", {
      limit,
      meetingId,
      offset,
      source,
    }),
  saveMeetingTitle: (meetingId: string, title: string) =>
    invoke<void>("api_save_meeting_title", { meetingId, title }),
  deleteMeeting: (meetingId: string) =>
    invoke<void>("api_delete_meeting", { meetingId }),
  openMeetingFolder: (meetingId: string) =>
    invoke<void>("open_meeting_folder", { meetingId }),
  setCallOutcome: (meetingId: string, outcome: string) =>
    invoke<void>("set_call_outcome", { meetingId, outcome }),
  callChangeStatus: (taskId: string) =>
    invoke<string | null>("call_change_status", { taskId }),
  changeCallTask: (taskId: string, due: string | null, reopen = false) =>
    invoke<void>("change_call_task", { due, reopen, taskId }),
  callAttempts: (key: string) =>
    invoke<
      {
        meeting_id: string;
        title: string;
        created_at: string;
        number: string | null;
        name: string | null;
        manual_outcome: string | null;
        reviewed: boolean;
        editable: boolean;
        outcomes: { kind: string }[];
      }[]
    >("call_attempts", { key }),
  meetingBrief: (key: string) =>
    invoke<MeetingBriefPayload>("meeting_brief", { key }),
  saveMeetingBrief: (key: string, notes: string, version: number) =>
    invoke<MeetingBriefPayload>("save_meeting_brief", {
      key,
      notes,
      version,
    }),
  resolveBriefConflict: (key: string, choice: "keep_local" | "use_remote") =>
    invoke<MeetingBriefPayload>("resolve_brief_conflict", { choice, key }),
  dialPhone: (number: string) => invoke<void>("dial_phone", { number }),
  meetingReview: (meetingId: string) =>
    invoke<{
      manual_outcome?: string | null;
      brief_key?: string | null;
      calendar_event?: CalendarEvent | null;
      contact_name?: string | null;
      names: Record<string, string>;
      outcomes: { kind: string; seconds: number; quote: string }[];
      voiceprint_suggestions?: {
        label: string;
        candidate_name: string;
        score: number;
        margin: number;
        reason: string;
      }[];
    }>("meeting_review", { meetingId }),
  renameSpeaker: (meetingId: string, from: string, to: string) =>
    invoke<number>("rename_speaker", { from, meetingId, to }),
  voiceprintStatus: () => invoke<VoiceprintStatus>("voiceprint_status"),
  backfillVoiceprints: () => invoke<VoiceprintStatus>("backfill_voiceprints"),
  identifyMeetingSpeakers: (meetingId: string, source?: "live" | "final") =>
    invoke<{ auto_named: number; suggested: number }>(
      "identify_meeting_speakers",
      { meetingId, source: source ?? null }
    ),
  syncVoiceprintGallery: (forceFull = false) =>
    invoke<VoiceprintSyncSummary>("sync_voiceprint_gallery", { forceFull }),
  listVoiceprintSpeakers: () =>
    invoke<VoiceprintSpeakerItem[]>("list_voiceprint_speakers"),
  upsertVoiceprintSpeaker: (input: UpsertVoiceprintSpeakerInput) =>
    invoke<CloudSpeaker>("upsert_voiceprint_speaker", { input }),
  updateVoiceprintSpeaker: (
    speakerId: string,
    patch: UpdateVoiceprintSpeakerPatch
  ) =>
    invoke<CloudSpeaker>("update_voiceprint_speaker", {
      patch,
      speakerId,
    }),
  mergeVoiceprintSpeaker: (targetSpeakerId: string, sourceSpeakerId: string) =>
    invoke<MergeVoiceprintSpeakerResponse>("merge_voiceprint_speaker", {
      sourceSpeakerId,
      targetSpeakerId,
    }),
  deleteVoiceprintSpeaker: (speakerId: string) =>
    invoke<DeleteVoiceprintSpeakerResponse>("delete_voiceprint_speaker", {
      speakerId,
    }),
  startFinalTranscript: (meetingId: string, model?: string | null) =>
    invoke<void>("start_final_transcript", { meetingId, model: model ?? null }),
  getFinalTranscriptStatus: (meetingId: string) =>
    invoke<FinalTranscriptStatusResult>("get_final_transcript_status", {
      meetingId,
    }),

  // --- Import ------------------------------------------------------------
  selectAndValidateAudio: () =>
    invoke<AudioFileInfo | null>("select_and_validate_audio_command"),
  validateAudioFile: (path: string) =>
    invoke<AudioFileInfo>("validate_audio_file_command", { path }),
  startImport: (sourcePath: string, title: string | null) =>
    invoke<StartImportResult>("start_import_audio_command", {
      sourcePath,
      title,
    }),
  cancelImport: () => invoke<void>("cancel_import_command"),

  // --- Summaries ---------------------------------------------------------
  processTranscript: (
    meetingId: string,
    templateId: string | null,
    customPrompt: string | null,
    model: string | null
  ) =>
    invoke<ProcessTranscriptResult>("api_process_transcript", {
      customPrompt,
      meetingId,
      model,
      templateId,
    }),
  getSummary: (meetingId: string) =>
    invoke<SummaryProcessResponse>("api_get_summary", { meetingId }),
  saveMeetingSummary: (
    meetingId: string,
    summary: SummaryDataResponse | Record<string, unknown>
  ) => invoke<void>("api_save_meeting_summary", { meetingId, summary }),
  cancelSummary: (meetingId: string, processId: string) =>
    invoke<void>("api_cancel_summary", { meetingId, processId }),
  listTemplates: () => invoke<SummaryTemplate[]>("api_list_templates"),

  // --- Events ------------------------------------------------------------
  /** Tray "Start Recording": MeetingContext opens recording setup on every page. */
  onOpenRecordingSetup: (cb: () => void) =>
    on<null>("open-recording-setup", () => cb()),
  onRecordingStarting: (cb: () => void) =>
    on<null>("recording-starting", () => cb()),
  onRecordingStarted: (cb: (p: RecordingStartedEvent) => void) =>
    on("recording-started", cb),
  onRecordingPaused: (cb: () => void) =>
    on<null>("recording-paused", () => cb()),
  onRecordingResumed: (cb: () => void) =>
    on<null>("recording-resumed", () => cb()),
  onRecordingStopping: (cb: (p: RecordingStoppingEvent) => void) =>
    on("recording-stopping", cb),
  onRecordingStopped: (cb: (p: RecordingStoppedEvent) => void) =>
    on("recording-stopped", cb),
  onRecordingDiscarded: (cb: (p: RecordingDiscardedEvent) => void) =>
    on("recording-discarded", cb),
  onRecordingAudio: (cb: (p: RecordingAudioEvent) => void) =>
    on("recording-audio", cb),
  onRecordingError: (cb: (p: RecordingErrorEvent) => void) =>
    on("recording-error", cb),
  onTranscriptUpdate: (cb: (p: TranscriptUpdate) => void) =>
    on("transcript-update", cb),
  onTranscriptInterim: (cb: (p: TranscriptInterim) => void) =>
    on("transcript-interim", cb),
  onLiveTranscriptionStatus: (cb: (p: LiveTranscriptionStatus) => void) =>
    on("live-transcription-status", cb),
  onAudioLevels: (cb: (p: AudioLevels) => void) => on("audio-levels", cb),
  onFinalTranscriptStatus: (cb: (p: FinalTranscriptStatus) => void) =>
    on("final-transcript-status", cb),
  onMicDeviceSwitched: (cb: (p: MicDeviceSwitchedEvent) => void) =>
    on("mic-device-switched", cb),
  onSystemDeviceChanged: (cb: (p: SystemDeviceChangedEvent) => void) =>
    on("system-device-changed", cb),
  onMicIsolationChanged: (cb: (p: MicIsolationState) => void) =>
    on("mic-isolation-changed", cb),
  onMicUnavailable: (cb: () => void) => on<null>("mic-unavailable", () => cb()),
  onMicSwapFailed: (cb: (p: MicSwapFailedEvent) => void) =>
    on("mic-swap-failed", cb),
  onMicRecoveryExhausted: (cb: (p: MicRecoveryExhaustedEvent) => void) =>
    on("mic-recovery-exhausted", cb),
  onImportProgress: (cb: (p: ImportProgressEvent) => void) =>
    on("import-progress", cb),
  onImportComplete: (cb: (p: ImportCompleteEvent) => void) =>
    on("import-complete", cb),
  onImportError: (cb: (p: ImportErrorEvent) => void) => on("import-error", cb),
  onVoiceSettingsUpdated: (cb: (p: VoiceSettings) => void) =>
    on("voice-settings-updated", cb),
  onMeetingTitleUpdated: (cb: (p: MeetingTitleUpdatedEvent) => void) =>
    on("meeting-title-updated", cb),
};

/** Error text from a rejected invoke (Rust returns plain strings). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  return String(error);
}
