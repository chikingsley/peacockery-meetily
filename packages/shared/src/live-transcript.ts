/**
 * Live transcript LineBuilder state machine matching Peacockery Voice's
 * `/v1/realtime` events and desktop `crates/peacockery-voice/src/live.rs`.
 */

export const IDLE_SECONDS = 1.5;
export const SENTENCE_MIN_SECONDS = 6.0;
export const SENTENCE_MIN_WORDS = 18;
export const MAX_LINE_SECONDS = 30.0;
export const DEFAULT_STREAMING_DELAY = 0.5;

export const MAX_TURN_GAP_SECONDS = 1.5;
export const TURN_SPLIT_AFTER_SECONDS = 30.0;
export const TURN_HARD_MAX_SECONDS = 60.0;

export type Channel = "mic" | "system" | "mixed";
export type LiveMode = "split" | "mixed";
export type LineStyle = "interim" | "fragment";

export type ModelFamily =
  | "voxtral_realtime_3"
  | "mistral"
  | "deepgram"
  | "scribe"
  | "cohere"
  | "other";

export function modelFamilyOf(modelId: string): ModelFamily {
  if (modelId.startsWith("mistral-voxtral-mini-transcribe-realtime-3")) {
    return "voxtral_realtime_3";
  }
  if (modelId.startsWith("mistral-")) {
    return "mistral";
  }
  if (modelId.startsWith("deepgram-")) {
    return "deepgram";
  }
  if (modelId.startsWith("elevenlabs-")) {
    return "scribe";
  }
  if (modelId.startsWith("cohere-")) {
    return "cohere";
  }
  return "other";
}

export function lineStyleForModel(modelId: string): LineStyle {
  const family = modelFamilyOf(modelId);
  return family === "voxtral_realtime_3" || family === "mistral"
    ? "fragment"
    : "interim";
}

const LIVE_DIARIZATION_MODELS = new Set([
  "elevenlabs-scribe_v3",
  "deepgram-nova-3",
  "cohere-transcribe",
  "cohere-transcribe-nano",
  "mistral-voxtral-mini-transcribe-realtime-3",
]);

export interface LiveDiarizationCatalogEntry {
  id: string;
  supportsDiarization?: boolean;
  routes?: {
    realtime?: { supports_diarization?: boolean } | null;
  };
}

export function modelSupportsLiveDiarization(
  modelId: string,
  catalog?: readonly LiveDiarizationCatalogEntry[]
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return false;
  }
  if (catalog) {
    const match = catalog.find((entry) => entry.id === trimmed);
    if (match) {
      if (typeof match.supportsDiarization === "boolean") {
        return match.supportsDiarization;
      }
      if (typeof match.routes?.realtime?.supports_diarization === "boolean") {
        return match.routes.realtime.supports_diarization;
      }
    }
  }
  if (LIVE_DIARIZATION_MODELS.has(trimmed)) {
    return true;
  }
  const family = modelFamilyOf(trimmed);
  return family === "voxtral_realtime_3" || family === "cohere";
}

export type SpeakerLabels =
  | { kind: "none" }
  | { kind: "fixed"; name: string }
  | { kind: "numbered"; prefix: string; fallback: string | null };

export function speakerLabelsForSession(
  mode: LiveMode,
  channel: Channel,
  diarize: boolean,
  me = "Me",
  them = "Them"
): SpeakerLabels {
  if (mode === "split") {
    if (channel === "mic") {
      return diarize
        ? { kind: "numbered", prefix: "Local speaker", fallback: "Local speaker" }
        : { kind: "fixed", name: me };
    }
    return diarize
      ? { kind: "numbered", prefix: them, fallback: them }
      : { kind: "fixed", name: them };
  }
  return diarize
    ? { kind: "numbered", prefix: "Speaker", fallback: null }
    : { kind: "none" };
}

export interface LiveSegment {
  startSeconds: number | null;
  endSeconds: number | null;
  text: string;
  speaker: string | null;
}

export interface TranscriptEventPayload {
  sequence: number;
  text: string;
  segments: LiveSegment[];
  speakerTurns: LiveSegment[];
  words: LiveSegment[];
  speechFinal: boolean | null;
}

export interface SessionError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ArtifactTrack {
  items: LiveSegment[];
}

export interface TranscriptArtifact {
  text: string;
  durationSeconds: number | null;
  speakerTurns: LiveSegment[];
  words: LiveSegment[];
  segments: LiveSegment[];
  raw: Record<string, unknown>;
}

export type RealtimeEvent =
  | {
      type: "session.started";
      sessionId: string;
      model: string;
      language: string | null;
    }
  | {
      type: "audio.received";
      audioBytes: number;
      chunkBytes: number;
      messageCount: number;
    }
  | {
      type: "transcript.interim";
      payload: TranscriptEventPayload;
    }
  | {
      type: "transcript.delta";
      payload: TranscriptEventPayload;
    }
  | {
      type: "transcript.committed";
      payload: TranscriptEventPayload;
    }
  | {
      type: "turn.start" | "turn.eager_end" | "turn.resume";
      timeSeconds: number;
    }
  | {
      type: "turn.end";
      timeSeconds: number;
      endReason: string | null;
    }
  | {
      type: "session.completed";
      sessionId: string;
      result: TranscriptArtifact;
    }
  | {
      type: "session.failed";
      sessionId: string;
      error: SessionError;
      result: TranscriptArtifact | null;
    }
  | {
      type: "session.discarded";
      sessionId: string;
    }
  | { type: "pong" }
  | { type: "other"; kind: string; raw: Record<string, unknown> };

export interface LineBuilderConfig {
  channel: Channel;
  style: LineStyle;
  speakers: SpeakerLabels;
  streamingDelay: number;
  sessionOffset: number;
  speakerNumberOffset?: number;
}

export function createLineBuilderConfig(
  channel: Channel,
  modelId: string,
  speakers: SpeakerLabels,
  options?: {
    streamingDelay?: number;
    sessionOffset?: number;
    speakerNumberOffset?: number;
  }
): LineBuilderConfig {
  return {
    channel,
    style: lineStyleForModel(modelId),
    speakers,
    streamingDelay: options?.streamingDelay ?? DEFAULT_STREAMING_DELAY,
    sessionOffset: options?.sessionOffset ?? 0,
    speakerNumberOffset: options?.speakerNumberOffset ?? 0,
  };
}

export type LineUpdate =
  | {
      kind: "preview";
      channel: Channel;
      speaker: string | null;
      text: string;
    }
  | {
      kind: "final";
      channel: Channel;
      speaker: string | null;
      text: string;
      start: number;
      end: number;
    };

export function normalizeSpaces(text: string): string {
  return text.trim().split(/\s+/u).filter(Boolean).join(" ");
}

export function endsSentence(text: string): boolean {
  const trimmed = text.trimEnd().replace(/["')\]”’]+$/u, "");
  return /[.?!…？！。]$/u.test(trimmed);
}

const CLOSING_PUNCT = /^[,.!?;:%)\]}…”]/u;
const CONTRACTIONS = [
  "'s",
  "'t",
  "'re",
  "'ve",
  "'ll",
  "'d",
  "'m",
  "’s",
  "’t",
  "’re",
  "’ve",
  "’ll",
  "’d",
  "’m",
  "n't",
  "n’t",
];

function isContraction(token: string): boolean {
  const lower = token.toLowerCase();
  return CONTRACTIONS.some(
    (c) =>
      lower === c ||
      (lower.startsWith(c) && !/^[a-z0-9]/i.test(lower.slice(c.length)))
  );
}

export function pushToken(buf: string, token: string): string {
  const leadingSpace = /^\s/u.test(token);
  const t = token.trim();
  if (!t) {
    return buf;
  }
  if (!buf) {
    return t;
  }
  const attaches =
    !leadingSpace &&
    (CLOSING_PUNCT.test(t) || isContraction(t) || /[(\[{“]$/u.test(buf));
  if (!attaches && !/\s$/u.test(buf)) {
    return `${buf} ${t}`;
  }
  return `${buf}${t}`;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asOptionalNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asSpeaker(v: unknown): string | null {
  if (typeof v === "string") {
    const trimmed = v.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    return `speaker_${v}`;
  }
  return null;
}

function parseLiveSegment(raw: unknown): LiveSegment {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    startSeconds:
      asOptionalNumber(obj.startSeconds) ?? asOptionalNumber(obj.start_seconds),
    endSeconds:
      asOptionalNumber(obj.endSeconds) ?? asOptionalNumber(obj.end_seconds),
    text: asString(obj.text),
    speaker: asSpeaker(obj.speaker),
  };
}

function parseSegmentArray(raw: unknown): LiveSegment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map(parseLiveSegment);
}

function parseTranscriptPayload(
  raw: Record<string, unknown>
): TranscriptEventPayload {
  return {
    sequence: typeof raw.sequence === "number" ? raw.sequence : 0,
    text: asString(raw.text),
    segments: parseSegmentArray(raw.segments),
    speakerTurns: parseSegmentArray(raw.speaker_turns ?? raw.speakerTurns),
    words: parseSegmentArray(raw.words),
    speechFinal:
      typeof raw.speech_final === "boolean"
        ? raw.speech_final
        : typeof raw.speechFinal === "boolean"
          ? raw.speechFinal
          : null,
  };
}

export function parseArtifact(raw: unknown): TranscriptArtifact {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const content =
    obj.content && typeof obj.content === "object"
      ? (obj.content as Record<string, unknown>)
      : {};
  const speakerTurnsObj =
    content.speaker_turns && typeof content.speaker_turns === "object"
      ? (content.speaker_turns as Record<string, unknown>)
      : {};
  const wordsObj =
    content.words && typeof content.words === "object"
      ? (content.words as Record<string, unknown>)
      : {};
  const segmentsObj =
    content.segments && typeof content.segments === "object"
      ? (content.segments as Record<string, unknown>)
      : {};
  const audioObj =
    obj.audio && typeof obj.audio === "object"
      ? (obj.audio as Record<string, unknown>)
      : {};

  return {
    text: asString(obj.text),
    durationSeconds:
      asOptionalNumber(audioObj.duration_seconds) ??
      asOptionalNumber(obj.duration_seconds) ??
      asOptionalNumber(obj.durationSeconds),
    speakerTurns: parseSegmentArray(speakerTurnsObj.items ?? obj.speaker_turns),
    words: parseSegmentArray(wordsObj.items ?? obj.words),
    segments: parseSegmentArray(segmentsObj.items ?? obj.segments),
    raw: obj,
  };
}

export function parseRealtimeEvent(
  input: string | Record<string, unknown>
): RealtimeEvent {
  const raw =
    typeof input === "string"
      ? (JSON.parse(input) as Record<string, unknown>)
      : input;
  const kind = asString(raw.type);

  switch (kind) {
    case "session.started":
      return {
        type: "session.started",
        sessionId: asString(raw.session_id ?? raw.sessionId),
        model: asString(raw.model),
        language: typeof raw.language === "string" ? raw.language : null,
      };
    case "audio.received":
      return {
        type: "audio.received",
        audioBytes: Number(raw.audio_bytes ?? 0),
        chunkBytes: Number(raw.chunk_bytes ?? 0),
        messageCount: Number(raw.message_count ?? 0),
      };
    case "transcript.interim":
      return {
        type: "transcript.interim",
        payload: parseTranscriptPayload(raw),
      };
    case "transcript.delta":
      return {
        type: "transcript.delta",
        payload: parseTranscriptPayload(raw),
      };
    case "transcript.committed":
      return {
        type: "transcript.committed",
        payload: parseTranscriptPayload(raw),
      };
    case "turn.start":
    case "turn.eager_end":
    case "turn.resume":
      return {
        type: kind,
        timeSeconds: Number(raw.time_seconds ?? 0),
      };
    case "turn.end":
      return {
        type: "turn.end",
        timeSeconds: Number(raw.time_seconds ?? 0),
        endReason: typeof raw.end_reason === "string" ? raw.end_reason : null,
      };
    case "session.completed": {
      if (!raw.result || typeof raw.result !== "object") {
        throw new Error("session.completed without result");
      }
      return {
        type: "session.completed",
        sessionId: asString(raw.session_id ?? raw.sessionId),
        result: parseArtifact(raw.result),
      };
    }
    case "session.failed": {
      const errObj =
        raw.error && typeof raw.error === "object"
          ? (raw.error as Record<string, unknown>)
          : {};
      return {
        type: "session.failed",
        sessionId: asString(raw.session_id ?? raw.sessionId),
        error: {
          code: asString(errObj.code),
          message: asString(errObj.message),
          retryable: Boolean(errObj.retryable),
        },
        result:
          raw.result && typeof raw.result === "object"
            ? parseArtifact(raw.result)
            : null,
      };
    }
    case "session.discarded":
      return {
        type: "session.discarded",
        sessionId: asString(raw.session_id ?? raw.sessionId),
      };
    case "pong":
      return { type: "pong" };
    default:
      return { type: "other", kind, raw };
  }
}

export interface Turn {
  speaker: string | null;
  start: number;
  end: number;
  text: string;
}

export function groupUnitsIntoTurns(units: readonly LiveSegment[]): Turn[] {
  const turns: Turn[] = [];
  let clock = 0;

  for (const unit of units) {
    const start = Math.max(
      0,
      unit.startSeconds !== null && Number.isFinite(unit.startSeconds)
        ? unit.startSeconds
        : clock
    );
    const end = Math.max(
      start,
      unit.endSeconds !== null && Number.isFinite(unit.endSeconds)
        ? unit.endSeconds
        : start
    );
    clock = Math.max(clock, end);
    if (!unit.text.trim()) {
      continue;
    }

    const cur = turns[turns.length - 1];
    const joins =
      cur !== undefined &&
      cur.speaker === unit.speaker &&
      start - cur.end < MAX_TURN_GAP_SECONDS &&
      !(
        cur.end - cur.start >= TURN_SPLIT_AFTER_SECONDS &&
        endsSentence(cur.text)
      ) &&
      cur.end - cur.start < TURN_HARD_MAX_SECONDS;

    if (joins && cur) {
      cur.text = pushToken(cur.text, unit.text);
      cur.end = Math.max(cur.end, end);
    } else {
      turns.push({
        speaker: unit.speaker,
        start,
        end,
        text: pushToken("", unit.text),
      });
    }
  }

  return turns;
}

/** Convert a batch Transcription artifact into clean, numbered speaker turns. */
export function turnsFromArtifact(
  artifact: TranscriptArtifact,
  speakerPrefix = "Speaker"
): Turn[] {
  const nonEmpty = (items: readonly LiveSegment[]) =>
    items.some((item) => item.text.trim().length > 0);

  let rawTurns: Turn[];
  if (nonEmpty(artifact.speakerTurns)) {
    rawTurns = groupUnitsIntoTurns(artifact.speakerTurns);
  } else if (nonEmpty(artifact.words)) {
    rawTurns = groupUnitsIntoTurns(artifact.words);
  } else if (nonEmpty(artifact.segments)) {
    rawTurns = groupUnitsIntoTurns(artifact.segments);
  } else {
    const text = normalizeSpaces(artifact.text);
    if (!text) {
      return [];
    }
    rawTurns = [
      {
        speaker: null,
        start: 0,
        end: Math.max(0, artifact.durationSeconds ?? 0),
        text,
      },
    ];
  }

  const numbering = new Map<string, number>();
  return rawTurns.map((turn) => {
    if (!turn.speaker) {
      return turn;
    }
    let idx = numbering.get(turn.speaker);
    if (idx === undefined) {
      idx = numbering.size + 1;
      numbering.set(turn.speaker, idx);
    }
    return {
      ...turn,
      speaker: `${speakerPrefix} ${idx}`,
    };
  });
}

interface OpenLine {
  speaker: string | null;
  text: string;
  start: number;
  end: number;
  lastSent: number;
}

/**
 * Pure realtime event -> display line state machine for one WebSocket session.
 */
export class LineBuilder {
  readonly config: LineBuilderConfig;
  private open: OpenLine | null = null;
  private interimStart: number | null = null;
  private interimText = "";
  private preview = "";
  private previewSpeaker: string | null = null;
  private lastEnd = 0;
  private numbering = new Map<string, number>();
  private finished = false;

  constructor(config: LineBuilderConfig) {
    this.config = config;
  }

  onEvent(event: RealtimeEvent, sent: number): LineUpdate[] {
    const out: LineUpdate[] = [];
    if (this.finished) {
      return out;
    }

    if (event.type === "session.discarded") {
      this.open = null;
      this.interimText = "";
      this.interimStart = null;
      this.finished = true;
      this.setPreview(null, "", out);
      return out;
    }

    if (event.type === "session.completed") {
      // Uncommitted hypothesis at clean completion was dropped by provider.
      this.interimText = "";
      return this.finish(sent);
    }

    if (event.type === "session.failed") {
      return this.finish(sent);
    }

    if (this.config.style === "fragment") {
      if (
        event.type === "transcript.delta" ||
        event.type === "transcript.committed"
      ) {
        this.closeIfIdle(sent, out);
        this.fragments(event.payload, sent, out);
      } else if (event.type === "transcript.interim") {
        this.setPreview(
          this.openPreviewSpeaker(),
          `${this.openText()}${event.payload.text}`,
          out
        );
      } else {
        this.closeIfIdle(sent, out);
      }
      return out;
    }

    // Interim style (Scribe v3, Deepgram Nova-3, Cohere)
    if (event.type === "transcript.interim") {
      this.interim(event.payload, sent, out);
    } else if (event.type === "transcript.committed") {
      this.committed(event.payload, sent, out);
    } else if (event.type === "transcript.delta") {
      const merged: TranscriptEventPayload = {
        ...event.payload,
        text: `${this.interimText}${event.payload.text}`,
      };
      this.interim(merged, sent, out);
    } else {
      this.closeIfIdle(sent, out);
    }

    return out;
  }

  tick(sent: number): LineUpdate[] {
    const out: LineUpdate[] = [];
    if (!this.finished) {
      this.closeIfIdle(sent, out);
    }
    return out;
  }

  finish(sent: number): LineUpdate[] {
    const out: LineUpdate[] = [];
    if (this.finished) {
      return out;
    }
    this.finished = true;
    this.closeOpen(out);
    const pending = this.interimText;
    this.interimText = "";
    if (pending.trim()) {
      const start = this.interimStart ?? this.audioTime(sent);
      this.interimStart = null;
      const end = this.audioTime(sent);
      const speaker = this.label(null);
      this.emitFinal(speaker, pending, start, end, out);
    }
    this.setPreview(null, "", out);
    return out;
  }

  private audioTime(sent: number): number {
    return Math.max(
      0,
      this.config.sessionOffset,
      sent - this.config.streamingDelay
    );
  }

  numberedSpeakerCount(): number {
    return this.numbering.size;
  }

  private label(provider: string | null): string | null {
    const cfg = this.config.speakers;
    if (cfg.kind === "none") {
      return null;
    }
    if (cfg.kind === "fixed") {
      return cfg.name;
    }
    if (provider !== null) {
      let n = this.numbering.get(provider);
      if (n === undefined) {
        n = (this.config.speakerNumberOffset ?? 0) + this.numbering.size + 1;
        this.numbering.set(provider, n);
      }
      return `${cfg.prefix} ${n}`;
    }
    return cfg.fallback;
  }

  private openText(): string {
    return this.open ? this.open.text : "";
  }

  private openPreviewSpeaker(): string | null {
    if (this.open && this.open.speaker !== null) {
      return this.open.speaker;
    }
    return this.config.speakers.kind === "fixed"
      ? this.config.speakers.name
      : null;
  }

  private setPreview(
    speaker: string | null,
    rawText: string,
    out: LineUpdate[]
  ): void {
    const text = normalizeSpaces(rawText);
    if (
      text === this.preview &&
      (text.length === 0 || speaker === this.previewSpeaker)
    ) {
      return;
    }
    this.preview = text;
    this.previewSpeaker = speaker;
    out.push({
      kind: "preview",
      channel: this.config.channel,
      speaker,
      text,
    });
  }

  private emitFinal(
    speaker: string | null,
    rawText: string,
    rawStart: number,
    rawEnd: number,
    out: LineUpdate[]
  ): void {
    const text = normalizeSpaces(rawText);
    if (!text) {
      return;
    }
    const start = Math.max(0, this.lastEnd, rawStart);
    const end = Math.max(start, rawEnd);
    this.lastEnd = end;
    out.push({
      kind: "final",
      channel: this.config.channel,
      speaker,
      text,
      start,
      end,
    });
  }

  private fragments(
    payload: TranscriptEventPayload,
    sent: number,
    out: LineUpdate[]
  ): void {
    const t = this.audioTime(sent);
    const pieces: { speaker: string | null; text: string }[] =
      payload.segments.some((s) => s.text.length > 0)
        ? payload.segments.map((s) => ({ speaker: s.speaker, text: s.text }))
        : [{ speaker: null, text: payload.text }];

    for (const piece of pieces) {
      if (!piece.text) {
        continue;
      }
      const speaker = this.label(piece.speaker);
      if (this.open && this.open.speaker !== speaker) {
        this.closeOpen(out);
      }
      if (!this.open) {
        this.open = {
          speaker,
          text: "",
          start: t,
          end: t,
          lastSent: sent,
        };
      }
      if (!this.open.text.trim()) {
        this.open.start = t;
        this.open.text = "";
      }
      this.open.text += piece.text;
      this.open.end = t;
      this.open.lastSent = sent;

      const duration = this.open.end - this.open.start;
      const words = this.open.text.trim().split(/\s+/u).filter(Boolean).length;
      const sentenceDone =
        endsSentence(this.open.text) &&
        (duration >= SENTENCE_MIN_SECONDS || words >= SENTENCE_MIN_WORDS);
      if (sentenceDone || duration >= MAX_LINE_SECONDS) {
        this.closeOpen(out);
      }
    }

    this.setPreview(this.openPreviewSpeaker(), this.openText(), out);
  }

  private closeIfIdle(sent: number, out: LineUpdate[]): void {
    if (this.open && sent - this.open.lastSent >= IDLE_SECONDS) {
      this.closeOpen(out);
      this.setPreview(null, "", out);
    }
  }

  private closeOpen(out: LineUpdate[]): void {
    if (this.open) {
      const line = this.open;
      this.open = null;
      this.emitFinal(line.speaker, line.text, line.start, line.end, out);
    }
  }

  private segmentSpan(payload: TranscriptEventPayload): [number, number] | null {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;
    for (const seg of payload.segments) {
      if (seg.startSeconds !== null && Number.isFinite(seg.startSeconds)) {
        minStart = Math.min(minStart, seg.startSeconds);
      }
      if (seg.endSeconds !== null && Number.isFinite(seg.endSeconds)) {
        maxEnd = Math.max(maxEnd, seg.endSeconds);
      }
    }
    if (Number.isFinite(minStart) && Number.isFinite(maxEnd)) {
      return [
        minStart + this.config.sessionOffset,
        maxEnd + this.config.sessionOffset,
      ];
    }
    return null;
  }

  private interim(
    payload: TranscriptEventPayload,
    sent: number,
    out: LineUpdate[]
  ): void {
    if (!payload.text.trim()) {
      return;
    }
    if (this.interimStart === null) {
      const span = this.segmentSpan(payload);
      this.interimStart = span ? span[0] : this.audioTime(sent);
    }
    this.interimText = payload.text;
    const providerSpeaker =
      payload.speakerTurns.find((t) => t.speaker !== null)?.speaker ??
      payload.segments.find((s) => s.speaker !== null)?.speaker ??
      null;
    const speaker = this.label(providerSpeaker);
    this.setPreview(speaker, payload.text, out);
  }

  private committed(
    payload: TranscriptEventPayload,
    sent: number,
    out: LineUpdate[]
  ): void {
    const span = this.segmentSpan(payload);
    const defaultEnd = this.audioTime(sent);
    const start = span ? span[0] : (this.interimStart ?? defaultEnd);
    const end = span ? span[1] : defaultEnd;

    const turns =
      payload.speakerTurns.length > 0 ? payload.speakerTurns : payload.segments;

    if (turns.some((turn) => turn.speaker !== null)) {
      for (const turn of turns) {
        const speaker = this.label(turn.speaker);
        const turnStart =
          turn.startSeconds !== null
            ? turn.startSeconds + this.config.sessionOffset
            : start;
        const turnEnd =
          turn.endSeconds !== null
            ? turn.endSeconds + this.config.sessionOffset
            : end;
        this.emitFinal(speaker, turn.text, turnStart, turnEnd, out);
      }
    } else {
      const speaker = this.label(null);
      this.emitFinal(speaker, payload.text, start, end, out);
    }

    this.interimStart = null;
    this.interimText = "";
    this.setPreview(null, "", out);
  }
}
