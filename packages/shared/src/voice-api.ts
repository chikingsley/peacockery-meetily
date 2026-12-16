/**
 * Pure fetch + WebSocket client for Peacockery Voice API and Meetily's
 * 8-digit invitation activation worker. Zero DOM/Node-only dependencies.
 */

import { joinTranslatedChunks, splitCaptionChunks } from "./captions";
import {
  modelFamilyOf,
  parseArtifact,
  parseRealtimeEvent,
  type RealtimeEvent,
  type TranscriptArtifact,
} from "./live-transcript";
import type {
  VoiceprintEntry,
  VoiceprintSegment,
} from "./voiceprint-policy";

export const DEFAULT_VOICE_BASE_URL = "https://voice-lab.peacockery.studio";
export const ACTIVATION_REDEEM_URL =
  "https://meetily-activation.cheez2012.workers.dev/redeem";
export const REALTIME_SAMPLE_RATE = 16_000;
export const REALTIME_FRAME_SAMPLES = 1_600;
export const REALTIME_FRAME_BYTES = REALTIME_FRAME_SAMPLES * 2;
export const MAX_GALLERY_BATCH_SAMPLES = 100;
export const MAX_GALLERY_PAGE_LIMIT = 500;

export interface CuratedModelOption {
  id: string;
  label: string;
  shortLabel: string;
  note: string;
  supportsDiarization: boolean;
  recommended: boolean;
}

export const CURATED_LIVE_MODELS: readonly CuratedModelOption[] = [
  {
    id: "elevenlabs-scribe_v3",
    label: "Scribe v3 (Best diarization)",
    shortLabel: "Scribe v3",
    note: "Default; live speaker labels with Nova fallback",
    supportsDiarization: true,
    recommended: true,
  },
  {
    id: "cohere-transcribe-nano",
    label: "Cohere Nano (Fastest Free)",
    shortLabel: "Cohere Nano",
    note: "450M on GMK; fastest free live captions with live speaker labels",
    supportsDiarization: true,
    recommended: false,
  },
  {
    id: "cohere-transcribe",
    label: "Cohere 2.0 (GMK Free)",
    shortLabel: "Cohere 2.0",
    note: "2B on GMK; highest free accuracy with live speaker labels",
    supportsDiarization: true,
    recommended: false,
  },
  {
    id: "deepgram-nova-3",
    label: "Nova-3 (Fastest)",
    shortLabel: "Nova-3",
    note: "Lowest latency with live speaker labels",
    supportsDiarization: true,
    recommended: false,
  },
  {
    id: "mistral-voxtral-mini-transcribe-realtime-3",
    label: "Voxtral Mini Realtime 3",
    shortLabel: "Voxtral 3",
    note: "High accuracy with live speaker labels",
    supportsDiarization: true,
    recommended: false,
  },
];

export const CURATED_SUMMARY_MODELS: readonly CuratedModelOption[] = [
  {
    id: "google-gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    shortLabel: "Gemini 3.8",
    note: "Default; ~5s summary",
    supportsDiarization: false,
    recommended: true,
  },
  {
    id: "deepseek-deepseek-v4-flash",
    label: "DeepSeek V4 Flash",
    shortLabel: "DeepSeek V4",
    note: "Fast fallback",
    supportsDiarization: false,
    recommended: false,
  },
  {
    id: "google-gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    shortLabel: "Gemini Lite",
    note: "Fastest",
    supportsDiarization: false,
    recommended: false,
  },
];

export interface VoiceClientConfig {
  baseUrl: string;
  apiKey: string;
  appId?: string;
  appVersion?: string;
  platform?: string;
  installationId?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (
    url: string,
    headers: Record<string, string>
  ) => WebSocketLike;
}

export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export class VoiceApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number; body?: string; retryable?: boolean } = {}
  ) {
    super(message);
    this.name = "VoiceApiError";
    this.status = options.status ?? 0;
    this.body = options.body ?? "";
    this.retryable =
      options.retryable ??
      (this.status === 408 ||
        this.status === 429 ||
        (this.status >= 500 && this.status < 600));
  }
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) {
    return "";
  }
  let prefixLen = 0;
  if (trimmed.startsWith("pv_lab_") || trimmed.startsWith("pv_live_")) {
    const first = trimmed.indexOf("_");
    const second = trimmed.indexOf("_", first + 1);
    prefixLen = second >= 0 ? second + 1 : 0;
  }
  const chars = Array.from(trimmed);
  if (chars.length <= prefixLen + 8) {
    return `${trimmed.slice(0, prefixLen)}…`;
  }
  const tail = chars.slice(-4).join("");
  return `${trimmed.slice(0, prefixLen)}…${tail}`;
}

export interface ActivationResult {
  version: number;
  recipient: string;
  base_url: string;
  api_key: string;
}

export async function redeemActivationCode(
  code: string,
  installationId: string,
  options?: { redeemUrl?: string; fetchImpl?: typeof fetch }
): Promise<ActivationResult> {
  const cleaned = code.replace(/[\s-]+/g, "");
  if (!/^\d{8}$/.test(cleaned)) {
    throw new VoiceApiError("Enter the eight-digit activation code.", {
      status: 400,
    });
  }
  if (!/^[a-zA-Z0-9-]{20,80}$/.test(installationId)) {
    throw new VoiceApiError("Invalid installation identifier.", {
      status: 400,
    });
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(options?.redeemUrl ?? ACTIVATION_REDEEM_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: cleaned, installation: installationId }),
  });

  if (!response.ok) {
    if (response.status === 429) {
      throw new VoiceApiError(
        "Too many attempts. Try again in 15 minutes.",
        { status: 429, retryable: true }
      );
    }
    throw new VoiceApiError("Check the code or request a new one.", {
      status: response.status,
    });
  }

  const rawText = await response.text();
  if (rawText.length > 16_384) {
    throw new VoiceApiError("Activation response exceeded size limit.");
  }

  let data: ActivationResult;
  try {
    data = JSON.parse(rawText) as ActivationResult;
  } catch {
    throw new VoiceApiError("Invalid activation response. Try again.");
  }

  if (
    data.version !== 1 ||
    typeof data.recipient !== "string" ||
    !data.recipient.trim()
  ) {
    throw new VoiceApiError("Update Meetily to use this activation.");
  }

  const valid =
    (data.base_url === "https://voice-lab.peacockery.studio" &&
      typeof data.api_key === "string" &&
      data.api_key.startsWith("pv_lab_")) ||
    (data.base_url === "https://voice.peacockery.studio" &&
      typeof data.api_key === "string" &&
      data.api_key.startsWith("pv_live_"));

  if (!valid) {
    throw new VoiceApiError(
      "This activation requires personal Peacockery Voice access."
    );
  }

  return data;
}

export interface RealtimeOptions {
  model: string;
  sampleRate?: number;
  language?: string | null;
  diarize?: boolean;
  targetStreamingDelayMs?: number;
  keyterms?: string[];
  contextBias?: string[];
  clientSessionId?: string;
}

function dedupeTerms(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const t = raw.trim();
    if (t && !out.includes(t)) {
      out.push(t);
    }
  }
  return out;
}

export function buildRealtimeQueryPairs(
  options: RealtimeOptions
): [string, string][] {
  const model = options.model.trim();
  if (!model) {
    throw new VoiceApiError("Realtime model is empty.");
  }
  const sampleRate = options.sampleRate ?? REALTIME_SAMPLE_RATE;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new VoiceApiError("sampleRate must be positive.");
  }

  const family = modelFamilyOf(model);
  const pairs: [string, string][] = [
    ["model", model],
    ["encoding", "linear16"],
    ["sample_rate", String(Math.round(sampleRate))],
  ];

  const lang = options.language?.trim();
  if (lang && lang !== "auto") {
    pairs.push(["language", lang]);
  }

  if (options.diarize) {
    pairs.push(["diarize", "true"]);
  }

  if (family === "voxtral_realtime_3") {
    if (options.targetStreamingDelayMs !== undefined) {
      const delay = options.targetStreamingDelayMs;
      const validDelay = (delay >= 80 && delay <= 1200) || delay === 2400;
      if (!validDelay) {
        throw new VoiceApiError(
          `targetStreamingDelayMs ${delay} must be 80-1200 or 2400.`
        );
      }
      pairs.push(["target_streaming_delay_ms", String(delay)]);
    }
    const merged = dedupeTerms([
      ...(options.contextBias ?? []),
      ...(options.keyterms ?? []),
    ]);
    for (const term of merged) {
      pairs.push(["context_bias", term]);
    }
  } else if (family === "deepgram" || family === "scribe") {
    for (const term of dedupeTerms(options.keyterms ?? [])) {
      pairs.push(["keyterm", term]);
    }
  }

  return pairs;
}

export function buildRealtimeUrl(
  baseUrl: string,
  options: RealtimeOptions
): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const wsBase = normalized.startsWith("http://")
    ? `ws://${normalized.slice("http://".length)}`
    : `wss://${normalized.slice("https://".length)}`;
  const query = buildRealtimeQueryPairs(options)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return `${wsBase}/v1/realtime?${query}`;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/\s]+/iu.test(trimmed)) {
    throw new VoiceApiError(`baseUrl must be http(s): ${baseUrl}`);
  }
  const parsed = new URL(trimmed);
  return `${parsed.protocol}//${parsed.host}`;
}

// ---------------------------------------------------------------------------
// Pure-TS SHA-256 for credential-safe owner_scope fingerprinting (FIPS 180-4)
// Works synchronously in Hermes (React Native), browsers, and Bun without
// requiring WebCrypto or storing raw API keys in SQLite.
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i);
    if (
      codePoint >= 0xd800 &&
      codePoint <= 0xdbff &&
      i + 1 < input.length
    ) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint =
          0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

export function sha256Hex(input: string): string {
  const bytes = encodeUtf8Bytes(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x1_0000_0000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 =
        ((w15 >>> 7) | (w15 << 25)) ^
        ((w15 >>> 18) | (w15 << 14)) ^
        (w15 >>> 3);
      const s1 =
        ((w2 >>> 17) | (w2 << 15)) ^
        ((w2 >>> 19) | (w2 << 13)) ^
        (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Compute an irreversible SHA-256 owner scope fingerprint bound to `(baseUrl, apiKey)`.
 * Never stores or exposes the raw API key.
 */
export function computeVoiceOwnerScope(baseUrl: string, apiKey: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new VoiceApiError("API key is empty.");
  }
  return `sha256:${sha256Hex(`${normalized}\0${trimmedKey}`)}`;
}

// ---------------------------------------------------------------------------
// API Request / Response Types
// ---------------------------------------------------------------------------

export interface HealthResponse {
  ok: boolean;
  environment?: string | null;
  service?: string | null;
  provider_policy?: string | null;
}

export interface CatalogModel {
  id: string;
  kind?: string;
  provider?: string | null;
  routes?: {
    batch?: { model: string; supports_diarization?: boolean } | null;
    realtime?: { model: string; supports_diarization?: boolean } | null;
  };
}

export interface CatalogResponse {
  models: CatalogModel[];
}

export interface UploadReservation {
  upload_id: string;
  input_key: string;
  transfer:
    | {
        kind: "single";
        url: string;
        headers?: Record<string, string>;
      }
    | {
        kind: "multipart";
        part_size_bytes: number;
        parts: {
          part_number: number;
          url: string;
          headers?: Record<string, string>;
        }[];
      };
}

export interface CompletedPart {
  part_number: number;
  etag: string;
}

export interface CompletedUpload {
  upload_id: string;
  input_key: string;
  size_bytes: number;
}

export interface TranscribeOptions {
  asr_model: string;
  diarize: boolean;
  language?: string | null;
  keyterms?: string[];
  idempotencyKey?: string;
}

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | string;

export interface JobView {
  job_id: string;
  kind?: string | null;
  status: JobStatus;
  progress?: number | null;
  error?: string | null;
  result?: Record<string, unknown> | null;
}

export interface VoiceprintMatchingOptions {
  threshold?: number;
  suggestion_threshold?: number;
  min_margin?: number;
  prior_labels?: string[];
  prior_threshold?: number;
  prior_min_margin?: number;
  exclusive?: boolean;
}

export interface VoiceprintCreateRequest {
  input_key?: string;
  audio_base64?: string;
  segments?: VoiceprintSegment[];
  max_speech_seconds?: number;
}

export interface VoiceprintCreateResponse {
  model: string;
  embedding_dim: number;
  voiceprint: number[];
  speech_seconds: number;
  windows_used: number;
  device: string;
  processing_s: number;
}

export interface VoiceprintSpeakerView {
  id: string;
  namespace: string;
  display_name: string;
  aliases: string[];
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
  notes: string | null;
  revision: number;
  sample_count: number;
  speech_seconds: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface VoiceprintSampleView {
  id: string;
  speaker_id: string;
  speaker_name: string;
  namespace: string;
  model: string;
  source_id: string;
  source_kind: string;
  speaker_label: string;
  speech_seconds: number;
  revision: number;
  embedding?: number[];
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface VoiceprintGalleryQuery {
  namespace?: string;
  model?: string;
  since?: string;
  sinceRevision?: number;
  since_revision?: number;
  pageToken?: string;
  page_token?: string;
  limit?: number;
  includeEmbeddings?: boolean;
  includeDeleted?: boolean;
}

export interface VoiceprintGalleryResponse {
  namespace: string;
  server_time: string;
  snapshot_revision?: number;
  cursor_revision: number;
  has_more: boolean;
  next_page_token?: string | null;
  next_revision: number | null;
  speaker_count: number;
  sample_count: number;
  speakers: VoiceprintSpeakerView[];
  samples: VoiceprintSampleView[];
}

export interface VoiceprintSpeakerUpsertRequest {
  display_name: string;
  namespace?: string;
  aliases?: string[];
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  notes?: string | null;
}

export interface VoiceprintSpeakerUpdateRequest {
  display_name?: string;
  aliases?: string[];
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  notes?: string | null;
  expected_revision?: number;
}

export interface VoiceprintSpeakerMergeRequest {
  source_speaker_id: string;
}

export interface VoiceprintSpeakerMergeResponse {
  merged_source_speaker_id: string;
  moved_sample_count: number;
  speaker: VoiceprintSpeakerView;
  superseded_sample_count: number;
}

export interface VoiceprintSpeakerDeleteResponse {
  deleted: true;
  speaker_id: string;
}

export interface VoiceprintSampleDeleteResponse {
  deleted: true;
  sample_id: string;
}

export interface VoiceprintSampleUpsertItem {
  source_id: string;
  source_kind: string;
  speaker_label: string;
  speaker_id?: string;
  speaker_name?: string;
  embedding?: number[];
  input_key?: string;
  audio_base64?: string;
  segments?: VoiceprintSegment[];
  max_speech_seconds?: number;
  model?: string;
  speech_seconds?: number;
  aliases?: string[];
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  notes?: string | null;
}

export interface VoiceprintSingleSampleUpsertRequest
  extends VoiceprintSampleUpsertItem {
  namespace?: string;
  include_embeddings?: boolean;
}

export interface VoiceprintBatchSamplesUpsertRequest {
  namespace?: string;
  include_embeddings?: boolean;
  samples: VoiceprintSampleUpsertItem[];
}

export type VoiceprintSamplesUpsertRequest =
  | VoiceprintBatchSamplesUpsertRequest
  | VoiceprintSingleSampleUpsertRequest;

export interface VoiceprintSamplesUpsertResponse {
  namespace: string;
  created_speaker_count: number;
  upserted_count: number;
  speakers: VoiceprintSpeakerView[];
  samples: VoiceprintSampleView[];
}

export interface VoiceprintIdentifyRequest {
  input_key?: string;
  audio_base64?: string;
  segments_by_speaker?: Record<string, VoiceprintSegment[]>;
  voiceprints?: VoiceprintEntry[];
  gallery_namespace?: string;
  gallery_model?: string;
  matching?: VoiceprintMatchingOptions;
  max_speech_seconds?: number;
  include_embeddings?: boolean;
  remove_speaker_overlaps?: boolean;
}

export interface VoiceprintCandidateScore {
  id?: string | null;
  label: string;
  score: number;
}

export interface VoiceprintSpeakerMatch {
  speaker: string;
  matched_label?: string | null;
  matched_id?: string | null;
  score?: number | null;
  margin?: number | null;
  tier: "auto" | "suggest" | "none" | string;
  candidates: VoiceprintCandidateScore[];
  speech_seconds: number;
  windows_used: number;
  embedding?: number[] | null;
}

export interface VoiceprintIdentifyResponse {
  model: string;
  embedding_dim: number;
  device?: string | null;
  processing_s: number;
  speakers: VoiceprintSpeakerMatch[];
}

export interface VoiceprintMatchRequest {
  speakers: {
    speaker: string;
    embedding: number[];
    speech_seconds?: number;
    windows_used?: number;
  }[];
  voiceprints?: VoiceprintEntry[];
  gallery_namespace?: string;
  gallery_model?: string;
  matching?: VoiceprintMatchingOptions;
}

export interface TextMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TextGenerateRequest {
  model: string;
  messages: TextMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  context?: {
    conversationId?: string;
    turnId?: string;
  };
  routing?: {
    fallbackModels?: string[];
    attemptTimeoutMs?: number;
  };
}

export interface TextGenerateResponse {
  text: string;
  model: string;
  provider?: string | null;
  finishReason?: string | null;
}

export interface RealtimeConnectionHandlers {
  onOpen?: () => void;
  onEvent: (event: RealtimeEvent) => void;
  onClose?: (info: { code?: number; reason?: string }) => void;
  onError?: (error: Error) => void;
}

export interface RealtimeConnection {
  sendPcm(frame: Uint8Array): boolean;
  finish(timeoutMs?: number): Promise<RealtimeEvent | null>;
  discard(timeoutMs?: number): Promise<{ confirmed: boolean }>;
  close(): void;
  isOpen(): boolean;
  bytesSent(): number;
}

// ---------------------------------------------------------------------------
// Client Implementation
// ---------------------------------------------------------------------------

export function pollDelayMs(pollIndex: number): number {
  return Math.min(10, 2 + Math.max(0, pollIndex - 2)) * 1000;
}

export class VoiceApiClient {
  readonly baseUrl: string;
  readonly ownerScope: string;
  private readonly apiKey: string;
  private readonly appId: string;
  private readonly appVersion: string;
  private readonly platform: string;
  private readonly installationId?: string;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketFactory?: VoiceClientConfig["webSocketFactory"];

  constructor(config: VoiceClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    if (!config.apiKey.trim()) {
      throw new VoiceApiError("API key is empty.");
    }
    this.apiKey = config.apiKey.trim();
    this.ownerScope = computeVoiceOwnerScope(this.baseUrl, this.apiKey);
    this.appId = config.appId ?? "peacockery-meetily-mobile";
    this.appVersion = config.appVersion ?? "0.1.0";
    this.platform = config.platform ?? "mobile";
    this.installationId = config.installationId;
    this.fetchFn = config.fetchImpl ?? fetch;
    this.webSocketFactory = config.webSocketFactory;
  }

  authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      "x-peacockery-app-id": this.appId,
      "x-peacockery-app-version": this.appVersion,
      "x-peacockery-platform": this.platform,
    };
    if (this.installationId) {
      headers["x-peacockery-installation-id"] = this.installationId;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    return headers;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit & { timeoutMs?: number } = {}
  ): Promise<T> {
    const { timeoutMs = 30_000, headers: extraHeaders, ...rest } = init;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const externalSignal = rest.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new VoiceApiError("Request aborted.");
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const mergedHeaders: Record<string, string> = {
        ...this.authHeaders(),
        ...(rest.body !== undefined ? { "content-type": "application/json" } : {}),
      };
      if (extraHeaders && !(extraHeaders instanceof Headers) && !Array.isArray(extraHeaders)) {
        Object.assign(mergedHeaders, extraHeaders);
      }

      const url = `${this.baseUrl}/${path.replace(/^\/+/u, "")}`;
      const response = await this.fetchFn(url, {
        ...rest,
        headers: mergedHeaders,
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          message = parsed.error ?? parsed.message ?? message;
        } catch {
          if (text.trim()) {
            message = text.trim().slice(0, 200);
          }
        }
        throw new VoiceApiError(message, {
          status: response.status,
          body: text,
        });
      }

      try {
        return JSON.parse(text) as T;
      } catch {
        throw new VoiceApiError(
          `Invalid JSON from ${path}: ${text.slice(0, 120)}`
        );
      }
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  health(): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("health", { method: "GET" });
  }

  models(): Promise<CatalogResponse> {
    return this.requestJson<CatalogResponse>("v1/models", { method: "GET" });
  }

  async testConnection(): Promise<{
    ok: boolean;
    environment: string | null;
    latencyMs: number;
    error: string | null;
  }> {
    const started = Date.now();
    try {
      const health = await this.health();
      await this.models();
      return {
        ok: Boolean(health.ok),
        environment: health.environment ?? null,
        latencyMs: Date.now() - started,
        error: null,
      };
    } catch (error) {
      return {
        ok: false,
        environment: null,
        latencyMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async translateCaption(
    sourceLang: string,
    targetLang: "en" | "zh-TW",
    text: string,
    signal?: AbortSignal
  ): Promise<string> {
    const chunks = splitCaptionChunks(text, 600);
    if (chunks.length === 0) {
      return "";
    }
    const outputs: string[] = [];
    for (const chunk of chunks) {
      const res = await this.requestJson<{ model?: string; text: string }>(
        "v1/text/translate",
        {
          method: "POST",
          timeoutMs: 20_000,
          signal,
          body: JSON.stringify({
            source_lang: sourceLang,
            target_lang: targetLang,
            text: chunk,
          }),
        }
      );
      outputs.push(res.text ?? "");
    }
    return joinTranslatedChunks(outputs, targetLang);
  }

  createUpload(
    contentType: string,
    filename: string,
    sizeBytes: number
  ): Promise<UploadReservation> {
    return this.requestJson<UploadReservation>("v1/uploads", {
      method: "POST",
      body: JSON.stringify({
        content_type: contentType,
        filename,
        size_bytes: sizeBytes,
      }),
    });
  }

  async completeUpload(
    uploadId: string,
    parts: readonly CompletedPart[]
  ): Promise<CompletedUpload> {
    const res = await this.requestJson<{
      input_key: string;
      size_bytes?: number;
    }>(`v1/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      body: JSON.stringify({ parts }),
    });
    return {
      upload_id: uploadId,
      input_key: res.input_key,
      size_bytes: res.size_bytes ?? 0,
    };
  }

  async uploadBytes(
    bytes: Uint8Array,
    contentType: string,
    filename: string,
    onProgress?: (sent: number, total: number) => void
  ): Promise<CompletedUpload> {
    const total = bytes.byteLength;
    if (total === 0) {
      throw new VoiceApiError("Audio payload is empty.");
    }

    const reservation = await this.createUpload(contentType, filename, total);
    onProgress?.(0, total);

    const completedParts: CompletedPart[] = [];
    if (reservation.transfer.kind === "single") {
      const putRes = await this.fetchFn(reservation.transfer.url, {
        method: "PUT",
        headers: reservation.transfer.headers ?? { "content-type": contentType },
        body: bytes as unknown as BodyInit,
      });
      if (!putRes.ok) {
        throw new VoiceApiError(`Upload PUT failed (${putRes.status})`, {
          status: putRes.status,
        });
      }
      onProgress?.(total, total);
    } else {
      const { part_size_bytes: partSize, parts } = reservation.transfer;
      const sorted = [...parts].sort((a, b) => a.part_number - b.part_number);
      for (const part of sorted) {
        const offset = (part.part_number - 1) * partSize;
        const end = Math.min(total, offset + partSize);
        const slice = bytes.subarray(offset, end);
        const putRes = await this.fetchFn(part.url, {
          method: "PUT",
          headers: part.headers ?? {},
          body: slice as unknown as BodyInit,
        });
        if (!putRes.ok) {
          throw new VoiceApiError(
            `Multipart PUT part ${part.part_number} failed (${putRes.status})`,
            { status: putRes.status }
          );
        }
        const etag = putRes.headers.get("etag");
        if (!etag) {
          throw new VoiceApiError(
            `Multipart part ${part.part_number} missing ETag`
          );
        }
        completedParts.push({ part_number: part.part_number, etag });
        onProgress?.(end, total);
      }
    }

    return this.completeUpload(reservation.upload_id, completedParts);
  }

  createTranscription(
    inputKey: string,
    options: TranscribeOptions
  ): Promise<JobView> {
    const body: Record<string, unknown> = {
      asr_model: options.asr_model,
      input_key: inputKey,
      diarize: options.diarize,
    };
    const lang = options.language?.trim();
    if (lang && lang !== "auto") {
      body.language = lang;
    }
    const terms = dedupeTerms(options.keyterms ?? []);
    if (terms.length > 0) {
      const family = modelFamilyOf(options.asr_model);
      if (family === "scribe") {
        body.provider_options = { elevenlabs: { keyterms: terms } };
      } else if (family === "mistral" || family === "voxtral_realtime_3") {
        body.provider_options = { mistral: { contextBias: terms } };
      } else if (family === "deepgram") {
        body.provider_options = { deepgram: { keyterm: terms } };
      }
    }

    const headers: Record<string, string> = {};
    if (options.idempotencyKey?.trim()) {
      headers["idempotency-key"] = options.idempotencyKey.trim();
    }

    return this.requestJson<JobView>("v1/transcriptions", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  getJob(jobId: string): Promise<JobView> {
    return this.requestJson<JobView>(
      `v1/jobs/${encodeURIComponent(jobId)}`,
      { method: "GET" }
    );
  }

  async waitForJob(
    jobId: string,
    options?: {
      signal?: AbortSignal;
      onPoll?: (job: JobView) => void;
    }
  ): Promise<TranscriptArtifact> {
    let polls = 0;
    let consecutiveFailures = 0;

    while (true) {
      if (options?.signal?.aborted) {
        throw new VoiceApiError("Transcription polling cancelled.");
      }

      try {
        const job = await this.getJob(jobId);
        consecutiveFailures = 0;
        options?.onPoll?.(job);

        if (job.status === "succeeded") {
          if (!job.result) {
            throw new VoiceApiError(`Job ${jobId} succeeded without a result.`);
          }
          return parseArtifact(job.result);
        }
        if (job.status === "failed") {
          throw new VoiceApiError(job.error ?? "Transcription job failed.");
        }
      } catch (error) {
        if (
          error instanceof VoiceApiError &&
          error.retryable &&
          consecutiveFailures < 5
        ) {
          consecutiveFailures += 1;
        } else {
          throw error;
        }
      }

      const delay = pollDelayMs(polls);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          options?.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new VoiceApiError("Transcription polling cancelled."));
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
      });
      polls += 1;
    }
  }

  getVoiceprintGallery(
    query: VoiceprintGalleryQuery = {}
  ): Promise<VoiceprintGalleryResponse> {
    const params: [string, string][] = [];
    if (query.namespace?.trim()) {
      params.push(["namespace", query.namespace.trim()]);
    }
    if (query.model?.trim()) {
      params.push(["model", query.model.trim()]);
    }
    if (query.since?.trim()) {
      params.push(["since", query.since.trim()]);
    }
    const sinceRevision = query.sinceRevision ?? query.since_revision;
    if (sinceRevision !== undefined) {
      if (!Number.isInteger(sinceRevision) || sinceRevision < 0) {
        throw new VoiceApiError(
          "since_revision must be a non-negative integer.",
          { status: 400 }
        );
      }
      params.push(["since_revision", String(sinceRevision)]);
    }
    const pageToken = query.pageToken ?? query.page_token;
    if (pageToken !== undefined) {
      const trimmedToken = pageToken.trim();
      if (trimmedToken.length === 0 || trimmedToken.length > 2048) {
        throw new VoiceApiError(
          "page_token must be between 1 and 2048 characters.",
          { status: 400 }
        );
      }
      params.push(["page_token", trimmedToken]);
    }
    if (query.limit !== undefined) {
      if (
        !Number.isInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > MAX_GALLERY_PAGE_LIMIT
      ) {
        throw new VoiceApiError(
          `limit must be an integer between 1 and ${MAX_GALLERY_PAGE_LIMIT}.`,
          { status: 400 }
        );
      }
      params.push(["limit", String(query.limit)]);
    }
    if (query.includeEmbeddings !== undefined) {
      params.push([
        "include_embeddings",
        query.includeEmbeddings ? "true" : "false",
      ]);
    }
    if (query.includeDeleted !== undefined) {
      params.push(["include_deleted", query.includeDeleted ? "true" : "false"]);
    }
    const qs =
      params.length > 0
        ? `?${params
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join("&")}`
        : "";
    return this.requestJson<VoiceprintGalleryResponse>(
      `v1/voiceprints/gallery${qs}`,
      {
        method: "GET",
        timeoutMs: 45_000,
      }
    );
  }

  upsertVoiceprintSpeaker(
    body: VoiceprintSpeakerUpsertRequest
  ): Promise<VoiceprintSpeakerView> {
    return this.requestJson<VoiceprintSpeakerView>("v1/voiceprints/speakers", {
      method: "POST",
      timeoutMs: 30_000,
      body: JSON.stringify(body),
    });
  }

  updateVoiceprintSpeaker(
    speakerId: string,
    body: VoiceprintSpeakerUpdateRequest
  ): Promise<VoiceprintSpeakerView> {
    const trimmed = speakerId.trim();
    if (!trimmed) {
      throw new VoiceApiError("Speaker ID is empty.", { status: 400 });
    }
    return this.requestJson<VoiceprintSpeakerView>(
      `v1/voiceprints/speakers/${encodeURIComponent(trimmed)}`,
      {
        method: "PATCH",
        timeoutMs: 30_000,
        body: JSON.stringify(body),
      }
    );
  }

  mergeVoiceprintSpeaker(
    targetSpeakerId: string,
    sourceSpeakerId: string
  ): Promise<VoiceprintSpeakerMergeResponse> {
    const target = targetSpeakerId.trim();
    const source = sourceSpeakerId.trim();
    if (!target || !source) {
      throw new VoiceApiError("Target and source speaker IDs are required.", {
        status: 400,
      });
    }
    const body: VoiceprintSpeakerMergeRequest = {
      source_speaker_id: source,
    };
    return this.requestJson<VoiceprintSpeakerMergeResponse>(
      `v1/voiceprints/speakers/${encodeURIComponent(target)}/merge`,
      {
        method: "POST",
        timeoutMs: 30_000,
        body: JSON.stringify(body),
      }
    );
  }

  deleteVoiceprintSpeaker(
    speakerId: string
  ): Promise<VoiceprintSpeakerDeleteResponse> {
    const trimmed = speakerId.trim();
    if (!trimmed) {
      throw new VoiceApiError("Speaker ID is empty.", { status: 400 });
    }
    return this.requestJson<VoiceprintSpeakerDeleteResponse>(
      `v1/voiceprints/speakers/${encodeURIComponent(trimmed)}`,
      {
        method: "DELETE",
        timeoutMs: 30_000,
      }
    );
  }

  upsertVoiceprintSamples(
    body: VoiceprintSamplesUpsertRequest
  ): Promise<VoiceprintSamplesUpsertResponse> {
    return this.requestJson<VoiceprintSamplesUpsertResponse>(
      "v1/voiceprints/samples",
      {
        method: "POST",
        timeoutMs: 60_000,
        body: JSON.stringify(body),
      }
    );
  }

  deleteVoiceprintSample(
    sampleId: string
  ): Promise<VoiceprintSampleDeleteResponse> {
    const trimmed = sampleId.trim();
    if (!trimmed) {
      throw new VoiceApiError("Sample ID is empty.", { status: 400 });
    }
    return this.requestJson<VoiceprintSampleDeleteResponse>(
      `v1/voiceprints/samples/${encodeURIComponent(trimmed)}`,
      {
        method: "DELETE",
        timeoutMs: 30_000,
      }
    );
  }

  createVoiceprint(
    request: VoiceprintCreateRequest
  ): Promise<VoiceprintCreateResponse> {
    return this.requestJson<VoiceprintCreateResponse>("v1/voiceprint", {
      method: "POST",
      timeoutMs: 60_000,
      body: JSON.stringify(request),
    });
  }

  identifyVoiceprints(
    request: VoiceprintIdentifyRequest
  ): Promise<VoiceprintIdentifyResponse> {
    return this.requestJson<VoiceprintIdentifyResponse>(
      "v1/voiceprints/identify",
      {
        method: "POST",
        timeoutMs: 60_000,
        body: JSON.stringify(request),
      }
    );
  }

  matchVoiceprints(
    request: VoiceprintMatchRequest
  ): Promise<VoiceprintIdentifyResponse> {
    return this.requestJson<VoiceprintIdentifyResponse>(
      "v1/voiceprints/match",
      {
        method: "POST",
        timeoutMs: 30_000,
        body: JSON.stringify(request),
      }
    );
  }

  generateText(request: TextGenerateRequest): Promise<TextGenerateResponse> {
    return this.requestJson<TextGenerateResponse>("v1/text", {
      method: "POST",
      timeoutMs: 50_000,
      body: JSON.stringify(request),
    });
  }

  async deleteRealtimeSession(
    sessionId: string
  ): Promise<{ deleted: boolean }> {
    const trimmed = sessionId.trim();
    if (!trimmed) {
      throw new VoiceApiError("Realtime session ID is empty.", { status: 400 });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const url = `${this.baseUrl}/v1/realtime/sessions/${encodeURIComponent(trimmed)}`;
      const response = await this.fetchFn(url, {
        method: "DELETE",
        headers: this.authHeaders(),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(text) as {
            error?: string;
            message?: string;
          };
          message = parsed.error ?? parsed.message ?? message;
        } catch {
          if (text.trim()) {
            message = text.trim().slice(0, 200);
          }
        }
        throw new VoiceApiError(message, {
          status: response.status,
          body: text,
        });
      }
      if (response.status === 204 || !text.trim()) {
        return { deleted: true };
      }
      try {
        const parsed = JSON.parse(text) as { deleted?: unknown };
        return {
          deleted: typeof parsed.deleted === "boolean" ? parsed.deleted : true,
        };
      } catch {
        throw new VoiceApiError(
          `Invalid JSON from v1/realtime/sessions: ${text.slice(0, 120)}`
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  openRealtime(
    options: RealtimeOptions,
    handlers: RealtimeConnectionHandlers
  ): RealtimeConnection {
    const url = buildRealtimeUrl(this.baseUrl, options);
    const extra: Record<string, string> = {};
    if (options.clientSessionId?.trim()) {
      extra["x-peacockery-client-session-id"] = options.clientSessionId.trim();
    }
    const headers = this.authHeaders(extra);

    const ws: WebSocketLike = this.webSocketFactory
      ? this.webSocketFactory(url, headers)
      : (new (WebSocket as unknown as new (
          u: string,
          protocols?: string | string[] | undefined,
          opts?: { headers?: Record<string, string> }
        ) => WebSocketLike)(url, undefined, { headers }));

    let totalBytes = 0;
    let terminalEvent: RealtimeEvent | null = null;
    let resolveTerminal: ((ev: RealtimeEvent | null) => void) | null = null;
    let closed = false;

    const detachListeners = () => {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
    };

    const closeSocketSafely = (code: number, reason: string) => {
      try {
        ws.close(code, reason);
      } catch {
        // ignore close errors on already-closed sockets
      }
    };

    ws.onopen = () => {
      handlers.onOpen?.();
    };

    ws.onmessage = (msg) => {
      if (typeof msg.data !== "string") {
        return;
      }
      try {
        const event = parseRealtimeEvent(msg.data);
        const isTerminal =
          event.type === "session.completed" ||
          event.type === "session.failed" ||
          event.type === "session.discarded";
        if (isTerminal) {
          terminalEvent = event;
        }
        try {
          handlers.onEvent(event);
        } finally {
          if (isTerminal) {
            const pending = resolveTerminal;
            resolveTerminal = null;
            pending?.(event);
          }
        }
      } catch (err) {
        handlers.onError?.(
          err instanceof Error ? err : new Error(String(err))
        );
      }
    };

    ws.onerror = (err) => {
      const error =
        err instanceof Error
          ? err
          : new Error("Realtime WebSocket transport error");
      handlers.onError?.(error);
    };

    ws.onclose = (ev) => {
      closed = true;
      const pending = resolveTerminal;
      resolveTerminal = null;
      detachListeners();
      pending?.(terminalEvent);
      handlers.onClose?.({ code: ev?.code, reason: ev?.reason });
    };

    return {
      sendPcm(frame: Uint8Array): boolean {
        if (closed || ws.readyState !== 1) {
          return false;
        }
        try {
          const payload: ArrayBuffer =
            frame.buffer instanceof ArrayBuffer &&
            frame.byteOffset === 0 &&
            frame.byteLength === frame.buffer.byteLength
              ? frame.buffer
              : new Uint8Array(frame).buffer;
          ws.send(payload);
          totalBytes += frame.byteLength;
          return true;
        } catch {
          return false;
        }
      },
      async finish(timeoutMs = 15_000): Promise<RealtimeEvent | null> {
        if (terminalEvent) {
          closed = true;
          detachListeners();
          closeSocketSafely(1000, "done");
          return terminalEvent;
        }
        if (closed) {
          detachListeners();
          return null;
        }
        return new Promise<RealtimeEvent | null>((resolve) => {
          let settled = false;
          const finishWith = (ev: RealtimeEvent | null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolveTerminal = null;
            closed = true;
            detachListeners();
            closeSocketSafely(1000, "done");
            resolve(ev);
          };
          const timer = setTimeout(() => finishWith(terminalEvent), timeoutMs);
          resolveTerminal = finishWith;
          try {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: "close" }));
            } else {
              finishWith(null);
            }
          } catch {
            finishWith(null);
          }
        });
      },
      async discard(timeoutMs = 2_000): Promise<{ confirmed: boolean }> {
        if (terminalEvent?.type === "session.discarded") {
          closed = true;
          const pending = resolveTerminal;
          resolveTerminal = null;
          detachListeners();
          pending?.(terminalEvent);
          closeSocketSafely(1000, "discard");
          return { confirmed: true };
        }
        if (closed || ws.readyState !== 1) {
          closed = true;
          const pending = resolveTerminal;
          resolveTerminal = null;
          detachListeners();
          pending?.(terminalEvent);
          closeSocketSafely(1000, "discard");
          return { confirmed: false };
        }
        return new Promise<{ confirmed: boolean }>((resolve) => {
          let settled = false;
          const finishDiscard = (ev: RealtimeEvent | null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolveTerminal = null;
            closed = true;
            detachListeners();
            closeSocketSafely(1000, "discard");
            resolve({ confirmed: ev?.type === "session.discarded" });
          };
          const timer = setTimeout(() => finishDiscard(null), timeoutMs);
          resolveTerminal = (ev) => finishDiscard(ev);
          try {
            ws.send(JSON.stringify({ type: "discard" }));
          } catch {
            finishDiscard(null);
          }
        });
      },
      close(): void {
        closed = true;
        const pending = resolveTerminal;
        resolveTerminal = null;
        detachListeners();
        pending?.(terminalEvent);
        closeSocketSafely(1000, "client close");
      },
      isOpen(): boolean {
        return !closed && ws.readyState === 1;
      },
      bytesSent(): number {
        return totalBytes;
      },
    };
  }
}
