/**
 * Types for every payload of the Rust <-> frontend contract (ARCHITECTURE.md §2, §8, §9).
 * Field names match the Rust serde output exactly (snake_case).
 */

// ---------------------------------------------------------------------------
// Settings, credential, models (§2, §8 "Voice settings")
// ---------------------------------------------------------------------------

export type LiveMode = "split" | "mixed";

/** When the final transcript runs after a recording stops. */
export type AutoFinal = "always" | "when_live_incomplete" | "never";

export interface VoiceSettings {
  base_url: string;
  live_enabled: boolean;
  nova_fallback: boolean;
  live_model: string;
  final_model: string;
  final_diarize: boolean;
  auto_final: AutoFinal;
  /** ISO-639-1 code, or "auto". */
  language: string;
  keyterms: string[];
  transcript_corrections: { heard: string; replacement: string }[];
  me_label: string;
  them_label: string;
  summary_model: string;
  summary_fallback_models: string[];
  auto_summary: boolean;
  voiceprint_namespace?: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  note: string;
  available: boolean;
  supports_diarization: boolean;
  recommended: boolean;
}

export interface VoiceModels {
  live: ModelOption[];
  final: ModelOption[];
  summary: ModelOption[];
  /** Why the server's model list could not be read (the lists then show the built-in catalog). */
  error: string | null;
}

export interface KeyStatus {
  configured: boolean;
  masked: string | null;
  fingerprint?: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  environment: string | null;
  latency_ms: number;
  error: string | null;
}

// ---------------------------------------------------------------------------
// Recording (§8 "Recording")
// ---------------------------------------------------------------------------

export type AudioDeviceType = "Input" | "Output";

export interface AudioDevice {
  name: string;
  device_type: AudioDeviceType;
  /** Display label; set for pseudo devices such as `app:chrome`. */
  label?: string | null;
}

/** Pseudo system devices: system-wide process loopback and Chrome process-tree loopback. */
export const ALL_SYSTEM_DEVICE = "app:system";
export const CHROME_APP_DEVICE = "app:chrome";

export interface StartRecordingResult {
  meeting_id: string;
  folder_path: string;
}

export interface StopRecordingResult {
  meeting_id: string;
  folder_path: string;
}

export interface DiscardRecordingResult {
  meeting_id: string;
  brief_key: string | null;
}

/** Seconds of audio received from capture and written to the journal. */
export interface LocalProgress {
  mic_gap_seconds?: number;
  system_audio_idle?: boolean;
  received: number;
  saved: number;
  write_failed: boolean;
}

export interface RecordingState {
  is_recording: boolean;
  is_paused: boolean;
  is_active: boolean;
  /** True from the stop request until `recording-stopped`. */
  is_stopping: boolean;
  meeting_id: string | null;
  /** Currently active OS microphone device name while recording; null when unavailable. */
  active_mic_name?: string | null;
  /** Currently active system audio source while recording (`app:system`, `app:chrome`, or endpoint name); null when unavailable. */
  active_system_name?: string | null;
  /** Whether close-mic voice isolation (WebRTC NS + lookahead gate + Windows Comms) is active. */
  mic_isolation_active?: boolean;
  /** Per-recording manual override; null means following the saved preference (Auto/On/Off). */
  mic_isolation_override?: boolean | null;
  /** Expected voice isolation state for the saved preference, active mic, and override. */
  mic_isolation_expected_active?: boolean;
  recording_duration: number | null;
  /** Present while a recording is running; absent once its stop has begun. */
  local_progress?: LocalProgress;
  active_duration: number | null;
}

export type MicIsolationPreference = "auto" | "on" | "off";

export interface MicIsolationState {
  active: boolean;
  override_enabled: boolean | null;
  expected_active: boolean;
}

export interface RecordingPreferences {
  save_folder: string;

  preferred_mic_device: string | null;
  preferred_system_device: string | null;
  mic_isolation?: MicIsolationPreference;
}

// ---------------------------------------------------------------------------
// Meetings and transcripts (§7, §8 "Meetings / transcripts")
// ---------------------------------------------------------------------------

export type TranscriptSource = "live" | "final";

export type TranscriptSourceQuery = "best" | TranscriptSource;

export type MeetingStatus =
  | "recording"
  | "stopped"
  | "interrupted"
  | "imported";

export interface MeetingListItem {
  brief_key?: string | null;
  id: string;
  title: string;
  created_at: string | null;
  final_status: FinalTranscriptState | null;
}

export interface MeetingMetadata {
  id: string;
  title: string;
  created_at: string | null;
  updated_at: string | null;
  folder_path: string | null;
  /** Absolute path of the meeting's audio file, null when there is none. */
  audio_path: string | null;
  /** True while `audio.mp4` is still being encoded from the recording's journal. */
  audio_saving: boolean;
  status: MeetingStatus;
  duration_seconds: number | null;
  live_model: string | null;
  live_mode: LiveMode | null;
  /** JSON array of realtime session ids, as stored. */
  realtime_session_ids: string | null;
  /** Every live channel transcribed all its audio on `live_model`; null = unknown. */
  live_complete: boolean | null;
  final_status: FinalTranscriptState | null;
  final_model: string | null;
  final_job_id: string | null;
  final_error: string | null;
  final_updated_at: string | null;
  has_live: boolean;
  has_final: boolean;
  recording_context?: {
    mode: RecordingMode;
    calendar_event: CalendarEvent | null;
    brief_key?: string | null;
  } | null;
}

export interface Transcript {
  id: string;
  text: string;
  /** Wall-clock "HH:MM:SS"; null for final-transcript rows. */
  timestamp: string | null;
  speaker: string | null;
  source: TranscriptSource;
  /** Seconds from recording start. */
  audio_start_time: number | null;
  audio_end_time: number | null;
  duration: number | null;
}

export interface MeetingTranscriptsPage {
  transcripts: Transcript[];
  total_count: number;
  has_more: boolean;
  /** Which rows were returned ("best" resolves to one of these). */
  source: TranscriptSource;
}

export interface TranscriptSearchResult {
  id: string;
  title: string;
  matchContext: string;
  timestamp: string | null;
}

// ---------------------------------------------------------------------------
// Final transcript (§6)
// ---------------------------------------------------------------------------

export type FinalTranscriptState =
  | "queued"
  | "uploading"
  | "transcribing"
  | "done"
  | "failed";

export interface FinalTranscriptStatusResult {
  state: FinalTranscriptState | null;
  model: string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// Import (§8 "Import")
// ---------------------------------------------------------------------------

export interface AudioFileInfo {
  path: string;
  filename: string;
  duration_seconds: number;
  size_bytes: number;
  format: string;
}

export interface StartImportResult {
  meeting_id: string;
}

// ---------------------------------------------------------------------------
// Summaries (§8 "Summaries")
// ---------------------------------------------------------------------------

export interface ProcessTranscriptResult {
  process_id: string;
}

export interface SummaryTemplate {
  id: string;
  name: string;
  description: string;
}

// ---------------------------------------------------------------------------
// Events (§9)
// ---------------------------------------------------------------------------

export type LiveChannel = "mic" | "system" | "mixed";

export interface RecordingStartedEvent {
  meeting_id: string;
  folder_path: string;
}

export interface RecordingStoppingEvent {
  meeting_id: string;
  discarding?: boolean;
}

export interface RecordingStoppedEvent {
  meeting_id: string;
  folder_path: string;
  meeting_name: string;
}

export interface RecordingDiscardedEvent {
  meeting_id: string;
  brief_key: string | null;
}

/** `recording-audio`: the background encode of a stopped recording finished. */
export interface RecordingAudioEvent {
  meeting_id: string;
  state: "saved" | "failed";
  message: string | null;
}

/** `meeting-title-updated`: post-call review or summary automatically refined a meeting's title. */
export interface MeetingTitleUpdatedEvent {
  meeting_id: string;
  title: string;
}

/** `transcript-update`: one finalized live line. Also the shape of `get_transcript_history` rows. */
export interface TranscriptUpdate {
  meeting_id: string;
  /** Restarts at 0 per recording; unique within it. */
  sequence_id: number;
  text: string;
  speaker: string | null;
  channel: LiveChannel;
  /** Local wall-clock "HH:MM:SS". */
  timestamp: string;
  audio_start_time: number;
  audio_end_time: number;
  duration: number;
  is_partial: false;
  source: "live";
  confidence: null;
}

export type LiveLine = TranscriptUpdate;

/** `transcript-interim`: replaces that channel's preview line; `text: ""` clears it. */
export interface TranscriptInterim {
  meeting_id: string;
  channel: LiveChannel;
  speaker: string | null;
  text: string;
}

export type LiveTranscriptionState =
  | "connecting"
  | "live"
  | "reconnecting"
  | "failed"
  | "closed";

export interface LiveTranscriptionStatus {
  meeting_id: string;
  channel: LiveChannel;
  model: string;
  state: LiveTranscriptionState;
  message: string | null;
}

/** `audio-levels`: levels 0..1 (dBFS mapped -60..0), ~10 Hz. */
export interface AudioLevels {
  mic: number;
  system: number;
  system_silent_seconds: number;
}

/** `final-transcript-status`. */
export interface FinalTranscriptStatus {
  meeting_id: string;
  state: FinalTranscriptState;
  model: string;
  message: string | null;
  segments_count: number | null;
}

export interface MicDeviceSwitchedEvent {
  device_name: string;
}

export interface SystemDeviceChangedEvent {
  device_name: string | null;
}

export interface MicSwapFailedEvent {
  error: string;
  device_name: string;
}

export interface MicRecoveryExhaustedEvent {
  device_name: string;
}

export interface RecordingErrorEvent {
  message: string;
}

export interface ImportProgressEvent {
  meeting_id: string;
  stage: string;
  progress_percentage: number;
  message: string;
}

export interface ImportCompleteEvent {
  meeting_id: string;
}

export interface ImportErrorEvent {
  meeting_id: string;
  error: string;
}

export type RecordingMode = "in_person" | "online" | "phone";

export interface CalendarPerson {
  name: string;
  email: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  location: string;
  online: boolean;
  organizer: CalendarPerson | null;
  invitees: CalendarPerson[];
}

export interface CallContact {
  name: string;
  number: string;
}

export interface CallTask {
  editable?: boolean;
  completed?: boolean;
  pendingStatus?: string | null;
  highPriority?: boolean;
  id: string;
  title: string;
  number: string;
  due: string;
  company: string;
  source: string;
}

export interface CalendarSnapshot {
  account?: string | null;
  calls?: CallTask[];
  calls_stale?: boolean;
  observed: string;
  events: CalendarEvent[];
}

export type PublicationState =
  | "held"
  | "approved"
  | "queued"
  | "uploading"
  | "processing"
  | "published"
  | "linked"
  | "partial"
  | "failed";

export interface PublicationStatus {
  state: PublicationState;
  bytes_sent: number;
  total_bytes: number;
  error: string | null;
  url: string | null;
}

export interface OutlookConnection {
  account: string | null;
  calendars: { id: string; name: string; owner: string }[];
  selected: string;
  error: string | null;
}

export interface AppUpdateRelease {
  version: string;
  notes: string;
}

export interface AppUpdateProgress {
  downloaded: number;
  total: number | null;
  installing: boolean;
}

// ---------------------------------------------------------------------------
// Cloud voiceprints & Outlook directory contacts
// ---------------------------------------------------------------------------

export interface EnrolledSpeakerSummary {
  name: string;
  meetings: number;
  total_speech_seconds: number;
}

export interface VoiceprintStatus {
  namespace: string;
  model: string;
  total_samples: number;
  local_speakers: number;
  synced_speakers: number;
  synced_samples: number;
  synced_updated_at: string | null;
  enrolled_speakers: EnrolledSpeakerSummary[];
}

export interface VoiceprintSyncSummary {
  namespace: string;
  cursor_revision?: number;
  cursor: string | null;
  last_synced_at: string;
  speakers_synced: number;
  samples_synced: number;
  pushed_samples: number;
}

export interface VoiceprintSpeakerItem {
  id: string | null;
  display_name: string;
  aliases: string[];
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
  notes: string | null;
  revision?: number;
  sample_count: number;
  speech_seconds: number;
  namespace: string;
  source: string;
  updated_at: string | null;
}

export interface CloudSpeaker {
  id: string;
  namespace: string;
  display_name: string;
  aliases: string[];
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
  notes: string | null;
  revision?: number;
  sample_count: number;
  speech_seconds: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface UpsertVoiceprintSpeakerInput {
  display_name: string;
  namespace?: string | null;
  aliases?: string[];
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  notes?: string | null;
}

export interface UpdateVoiceprintSpeakerPatch {
  display_name?: string;
  aliases?: string[];
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  notes?: string | null;
  expected_revision?: number;
}

export interface MergeVoiceprintSpeakerResponse {
  merged_source_speaker_id: string;
  moved_sample_count: number;
  superseded_sample_count: number;
  speaker: CloudSpeaker;
}

export interface DeleteVoiceprintSpeakerResponse {
  deleted: boolean;
  speaker_id: string;
}

export interface OutlookContact {
  display_name: string;
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
}

export interface OutlookContactsSearchResult {
  contacts: OutlookContact[];
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Optional Workspace Sync
// ---------------------------------------------------------------------------

export interface WorkspaceSettings {
  workspace_url: string | null;
  workspace_label: string | null;
  outlook_sign_in_url: string | null;
  configured: boolean;
  has_workspace_token: boolean;
  token_masked: string | null;
  workspace_scope: string | null;
}

export interface SaveWorkspaceSettingsInput {
  workspace_url: string | null;
  workspace_label: string | null;
  outlook_sign_in_url: string | null;
  /** Omit or pass null to keep the stored token; pass "" to clear it. */
  workspace_token?: string | null;
}

export interface WorkspaceConnectionTestResult {
  ok: boolean;
  workspace_name: string | null;
  features: string[];
  server_time: string | null;
  latency_ms: number;
  error: string | null;
}

export interface WorkspaceSyncSummary {
  ok: boolean;
  agenda_events: number;
  agenda_calls: number;
  briefs_pushed: number;
  briefs_pulled: number;
  brief_conflicts: number;
  call_actions_flushed: number;
  contacts_count: number;
  recordings_synced: number;
  error: string | null;
}

export interface WorkspaceContact {
  id: string;
  display_name: string;
  email: string | null;
  company: string | null;
  phone: string | null;
  role: string | null;
  source: string | null;
  contact_ref: string;
}

export interface WorkspaceContactsSearchResult {
  contacts: WorkspaceContact[];
  total: number;
  updated_at: string | null;
  truncated: boolean;
}

export interface MeetingBriefPayload {
  notes: string;
  version: number;
  pending_push?: boolean;
  conflict_notes?: string | null;
  conflict_version?: number | null;
}
