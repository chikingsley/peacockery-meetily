"use client";

import { ChevronDown, Loader2 } from "lucide-react";
import { useState } from "react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { useConfig } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { byChannel, CHANNEL_LABEL } from "@/lib/live-transcript";
import type { StatusByChannel } from "@/lib/live-transcript";
import { languageLabel, modelLabel } from "@/lib/voice-models";
import type { LiveTranscriptionStatus, LocalProgress } from "@/types/voice";

export type HealthSeverity = "healthy" | "muted" | "warning" | "error";

export interface RecordingHealthSummary {
  severity: HealthSeverity;
  chipLabel: string | null;
  chipSpinner: boolean;
  badgeLabel: string;
  behindSeconds: number;
  micGapSeconds: number;
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;

  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Pure priority-ordered health evaluation so the top bar surfaces at most one issue. */
export function evaluateRecordingHealth({
  isPaused,
  activeDuration,
  progress,
  liveStatus,
}: {
  isPaused: boolean;
  activeDuration: number | null;
  progress: LocalProgress | undefined;
  liveStatus: StatusByChannel;
}): RecordingHealthSummary {
  const entries = byChannel(liveStatus);

  const behindSeconds =
    progress && activeDuration !== null
      ? Math.max(0, activeDuration - progress.received)
      : 0;

  const micGapSeconds = progress?.mic_gap_seconds ?? 0;

  if (progress?.write_failed) {
    return {
      badgeLabel: "Error",
      behindSeconds,
      chipLabel: "Audio save failed",
      chipSpinner: false,
      micGapSeconds,
      severity: "error",
    };
  }

  if (entries.some((entry) => entry.state === "failed")) {
    return {
      badgeLabel: "Error",
      behindSeconds,
      chipLabel: "Live transcript failed",
      chipSpinner: false,
      micGapSeconds,
      severity: "error",
    };
  }

  if (isPaused) {
    return {
      badgeLabel: "Paused",
      behindSeconds,
      chipLabel: null,
      chipSpinner: false,
      micGapSeconds,
      severity: "warning",
    };
  }

  if (behindSeconds > 5) {
    return {
      badgeLabel: "Attention needed",
      behindSeconds,
      chipLabel: "Audio behind",
      chipSpinner: false,
      micGapSeconds,
      severity: "warning",
    };
  }

  if (micGapSeconds > 0) {
    return {
      badgeLabel: "Attention needed",
      behindSeconds,
      chipLabel: "Mic gap",
      chipSpinner: false,
      micGapSeconds,
      severity: "warning",
    };
  }

  if (entries.some((entry) => entry.state === "reconnecting")) {
    return {
      badgeLabel: "Attention needed",
      behindSeconds,
      chipLabel: "Reconnecting…",
      chipSpinner: true,
      micGapSeconds,
      severity: "warning",
    };
  }

  if (progress?.system_audio_idle) {
    return {
      badgeLabel: "Attention needed",
      behindSeconds,
      chipLabel: "Waiting for call audio",
      chipSpinner: false,
      micGapSeconds,
      severity: "warning",
    };
  }

  if (entries.some((entry) => entry.state === "connecting")) {
    return {
      badgeLabel: "Healthy",
      behindSeconds,
      chipLabel: "Connecting…",
      chipSpinner: true,
      micGapSeconds,
      severity: "muted",
    };
  }

  return {
    badgeLabel: "Healthy",
    behindSeconds,
    chipLabel: null,
    chipSpinner: false,
    micGapSeconds,
    severity: "healthy",
  };
}

const CHIP_CLASS: Record<HealthSeverity, string> = {
  error: "bg-destructive/10 text-destructive",
  healthy: "bg-muted text-muted-foreground",
  muted: "bg-muted text-muted-foreground",
  warning: "bg-warning/10 text-warning",
};

const BADGE_CLASS: Record<HealthSeverity, string> = {
  error: "bg-destructive/10 text-destructive",
  healthy: "bg-success/10 text-success",
  muted: "bg-muted text-muted-foreground",
  warning: "bg-warning/10 text-warning",
};

const CHANNEL_STATE_LABEL: Record<LiveTranscriptionStatus["state"], string> = {
  closed: "Closed",
  connecting: "Connecting",
  failed: "Failed",
  live: "Live",
  reconnecting: "Reconnecting",
};

const CHANNEL_DOT_CLASS: Record<LiveTranscriptionStatus["state"], string> = {
  closed: "bg-muted-foreground/40",
  connecting: "bg-muted-foreground/60",
  failed: "bg-destructive",
  live: "bg-success",
  reconnecting: "bg-warning",
};

function RecordingDiagnosticsBody({
  elapsed,
  health,
  progress,
  liveEnabled,
  liveModelName,
  liveLanguageName,
  entries,
}: {
  elapsed: string;
  health: RecordingHealthSummary;
  progress: LocalProgress | undefined;
  liveEnabled: boolean;
  liveModelName: string;
  liveLanguageName: string;
  entries: LiveTranscriptionStatus[];
}) {
  const savedClass = progress?.write_failed
    ? "font-medium text-destructive"
    : health.behindSeconds > 5
      ? "font-medium text-warning"
      : "font-medium text-foreground";

  const savedValue = progress?.write_failed
    ? "Save failed"
    : progress
      ? formatClock(progress.saved)
      : "Waiting…";

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Recording details
        </span>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_CLASS[health.severity]}`}
        >
          {health.badgeLabel}
        </span>
      </div>

      <dl className="mt-2.5 grid grid-cols-[1fr_auto] gap-y-1.5 text-xs tabular-nums">
        <dt className="text-muted-foreground">Elapsed</dt>
        <dd className="font-medium text-foreground">{elapsed}</dd>

        <dt className="text-muted-foreground">Saved to disk</dt>
        <dd className={savedClass}>{savedValue}</dd>

        {health.micGapSeconds > 0 && (
          <>
            <dt className="text-muted-foreground">Mic gap</dt>
            <dd className="font-medium text-warning">
              {health.micGapSeconds.toFixed(1)}s total
            </dd>
          </>
        )}

        {progress?.system_audio_idle && (
          <>
            <dt className="text-muted-foreground">System audio</dt>
            <dd className="font-medium text-warning">Idle</dd>
          </>
        )}
      </dl>

      <Separator className="my-2.5" />

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">
            Live transcription
          </span>
          <span className="truncate text-muted-foreground">
            {liveEnabled ? `${liveModelName} · ${liveLanguageName}` : "Off"}
          </span>
        </div>

        {liveEnabled && entries.length > 0 && (
          <div className="space-y-1.5">
            {entries.map((entry) => (
              <div key={entry.channel} className="space-y-0.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-foreground">
                    {entry.state === "connecting" ||
                    entry.state === "reconnecting" ? (
                      <Loader2 className="size-3 animate-spin text-muted-foreground" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`size-1.5 rounded-full ${CHANNEL_DOT_CLASS[entry.state]}`}
                      />
                    )}
                    {CHANNEL_LABEL[entry.channel]}
                  </span>
                  <span
                    className={
                      entry.state === "failed"
                        ? "font-medium text-destructive"
                        : entry.state === "reconnecting"
                          ? "font-medium text-warning"
                          : "text-muted-foreground"
                    }
                  >
                    {CHANNEL_STATE_LABEL[entry.state]}
                  </span>
                </div>
                {entry.message && (
                  <p className="pl-3 text-xs text-muted-foreground">
                    {entry.message}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/** Compact recording status button with full local-capture and live-transcription diagnostics on click. */
export function RecordingStatusPopover({
  liveStatus,
  timeLeft,
}: {
  liveStatus: StatusByChannel;
  timeLeft?: string | null;
}) {
  const {
    activeDuration,
    isPaused,
    isRecording,
    isStartingRecording,
    progress,
  } = useRecordingState();

  const { voiceSettings, voiceModels } = useConfig();
  const [open, setOpen] = useState(false);

  if (isStartingRecording && !isRecording) {
    return (
      <div
        role="status"
        className="inline-flex h-8 items-center gap-2 px-2.5 text-sm text-muted-foreground"
      >
        <Loader2 className="size-3.5 animate-spin" />
        <span>Starting…</span>
      </div>
    );
  }

  const elapsed = formatClock(activeDuration ?? 0);
  const liveEnabled = voiceSettings?.live_enabled ?? true;
  const entries = byChannel(liveStatus);

  const health = evaluateRecordingHealth({
    activeDuration,
    isPaused,
    liveStatus,
    progress,
  });

  const liveModelName = voiceSettings
    ? (modelLabel(voiceModels?.live, voiceSettings.live_model) ?? "")
    : "";

  const liveLanguageName = voiceSettings
    ? languageLabel(voiceSettings.language)
    : "";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Recording status and diagnostics"
          className={`inline-flex h-8 max-w-full items-center gap-2 rounded-md px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            isPaused
              ? "bg-warning/10 text-warning hover:bg-warning/15"
              : "text-foreground hover:bg-accent/60"
          }`}
        >
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${
              isPaused
                ? "bg-warning ring-2 ring-warning/20"
                : "bg-destructive ring-2 ring-destructive/20"
            }`}
          />
          <span className="shrink-0 font-medium">
            {isPaused ? "Paused" : "Recording"}
          </span>
          <span aria-hidden="true" className="text-muted-foreground/60">
            ·
          </span>
          <span className="shrink-0 font-medium tabular-nums">{elapsed}</span>
          {timeLeft && !health.chipLabel && (
            <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums sm:inline">
              · {timeLeft}
            </span>
          )}
          {!liveEnabled && !health.chipLabel && (
            <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
              · Live off
            </span>
          )}
          {health.chipLabel && (
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${CHIP_CLASS[health.severity]}`}
            >
              {health.chipSpinner && (
                <Loader2 className="size-3 animate-spin" />
              )}
              {health.chipLabel}
            </span>
          )}
          <ChevronDown
            className={`size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 ${
              open ? "rotate-180" : ""
            }`}
          />
        </button>
      </PopoverTrigger>

      <PopoverContent align="start" sideOffset={6} className="w-72">
        <RecordingDiagnosticsBody
          elapsed={elapsed}
          health={health}
          progress={progress}
          liveEnabled={liveEnabled}
          liveModelName={liveModelName}
          liveLanguageName={liveLanguageName}
          entries={entries}
        />
      </PopoverContent>
    </Popover>
  );
}
