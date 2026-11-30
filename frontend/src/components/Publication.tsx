"use client";

import { isTauri } from "@tauri-apps/api/core";
import { CircleCheck, CloudUpload, Lock, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";

import {
  SettingsSection,
  ToggleRow,
} from "@/components/settings/SettingsParts";
import { Button } from "@/components/ui/button";
import { canTogglePublication } from "@/lib/publication";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { PublicationStatus } from "@/types/voice";

export function usePublicationDefault() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;

    if (isTauri()) {
      void voiceService
        .getPublicationDefault()
        .then((value) => {
          if (active) {
            setEnabled(value);
          }
        })
        .catch((error) => {
          if (active) {
            setEnabled(false);
            toast.error("Check publishing settings", {
              description: errorMessage(error),
            });
          }
        });
    }

    return () => {
      active = false;
    };
  }, []);

  return { enabled, setEnabled };
}

function DestinationToggle({
  publish,
  portalLabel = "CICA Portal",
  disabled,
  onChange,
}: {
  publish: boolean;
  portalLabel?: string;
  disabled?: boolean;
  onChange: (publish: boolean) => void;
}) {
  const itemClass = (active: boolean) =>
    [
      "inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
      active
        ? "bg-background text-foreground shadow-xs"
        : "text-muted-foreground hover:text-foreground",
    ].join(" ");

  return (
    <div
      role="group"
      aria-label="Recording destination"
      className="inline-flex items-center rounded-md border bg-muted/50 p-0.5"
    >
      <button
        type="button"
        aria-pressed={!publish}
        disabled={disabled}
        className={itemClass(!publish)}
        onClick={() => {
          if (publish) {
            onChange(false);
          }
        }}
      >
        <Lock className="size-3.5" />
        <span>Personal</span>
      </button>
      <button
        type="button"
        aria-pressed={publish}
        disabled={disabled}
        className={itemClass(publish)}
        onClick={() => {
          if (!publish) {
            onChange(true);
          }
        }}
      >
        <CloudUpload className="size-3.5" />
        <span>{portalLabel}</span>
      </button>
    </div>
  );
}

export function PublicationChoice({
  enabled,
  onChange,
}: {
  enabled: boolean | null;
  onChange: (enabled: boolean) => void;
}) {
  const publish = enabled ?? false;

  return (
    <div className="space-y-2 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm font-medium">Sharing</span>
        <DestinationToggle
          publish={publish}
          disabled={enabled === null}
          onChange={onChange}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {enabled === false
          ? "Personal (local only). Stays on this PC. You can still publish it to the CICA Meetings Portal during or after recording."
          : "Audio uploads after recording. The website generates the shared notes and transcript. Anyone with the CICA site link can read and play published meetings. Choose Personal for a private recording."}
      </p>
    </div>
  );
}

export function PublicationSettings() {
  const id = useId();
  const { enabled, setEnabled } = usePublicationDefault();
  const [saving, setSaving] = useState(false);

  const save = async (next: boolean) => {
    setSaving(true);

    try {
      await voiceService.setPublicationDefault(next);
      setEnabled(next);
    } catch (error) {
      toast.error("Publishing preference needs attention", {
        description: errorMessage(error),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection title="CICA Meetings Portal">
      <ToggleRow
        id={id}
        label="Publish new meetings to CICA Meetings Portal"
        description="Audio is uploaded after recording. The website generates the shared notes and transcript. Anyone with the CICA site link can read and play published meetings. Applies to new meetings; each recording also has its own switch."
        checked={enabled ?? false}
        disabled={saving || enabled === null}
        onChange={(next) => void save(next)}
      />
    </SettingsSection>
  );
}

function LockedPublicationStatus({
  status,
  error,
  onRetry,
  onOpen,
}: {
  status: PublicationStatus | null;
  error: string | null;
  onRetry: () => void;
  onOpen: () => void;
}) {
  const filed = Boolean(
    status && ["published", "partial", "linked"].includes(status.state)
  );

  const failed = status?.state === "failed";
  const held = status?.state === "held";

  const pct = Math.round(
    ((status?.bytes_sent ?? 0) / Math.max(status?.total_bytes ?? 0, 1)) * 100
  );

  const labels: Record<PublicationStatus["state"], string> = {
    held: "Ran over · Publish recording",
    approved: "Queued",
    partial: "Partial transcript · Audio unavailable",
    linked: "Filed",
    published: "Published",
    processing: "Preparing minutes",
    uploading: `Uploading ${pct}%`,
    failed: "Retry upload",
    queued: "Queued",
  };

  const stateLabel = status ? labels[status.state] : "Status unavailable";
  const label = error || status?.error || (status ? stateLabel : "");
  const actionable = filed || failed || held || status?.state === "processing";

  let icon = <CloudUpload />;

  if (filed) {
    icon = <CircleCheck className="text-success" />;
  } else if (failed || held || error) {
    icon = <TriangleAlert />;
  }

  return (
    <div role="status" className="ml-auto shrink-0">
      <Button
        size="sm"
        variant="ghost"
        title={label || undefined}
        aria-label={`CICA Meetings Portal · ${label}`}
        disabled={!actionable}
        onClick={() => (failed || held ? onRetry() : onOpen())}
      >
        {icon}
        <span className="hidden sm:inline">CICA Meetings Portal</span>
        {(!filed || status?.state === "partial") && <span>{stateLabel}</span>}
      </Button>
    </div>
  );
}

export function PublicationProgress({
  meetingId,
  recording = false,
}: {
  meetingId: string;
  recording?: boolean;
}) {
  const [status, setStatus] = useState<PublicationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    let reading = false;

    const read = async () => {
      if (reading || !isTauri()) {
        return;
      }

      reading = true;

      try {
        const value = await voiceService.getPublicationStatus(meetingId);

        if (active) {
          setStatus(value);
          setError(null);
          setLoaded(true);
        }
      } catch (error_) {
        if (active) {
          setError(errorMessage(error_));
          setLoaded(true);
        }
      } finally {
        reading = false;
      }
    };

    void read();
    const timer = setInterval(() => void read(), 3000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [meetingId]);

  if (!loaded && !error) {
    return null;
  }

  const setEnabled = async (next: boolean) => {
    setSaving(true);

    try {
      const updated = await voiceService.setPublicationEnabled(meetingId, next);
      setStatus(updated);
      setError(null);
    } catch (error_) {
      toast.error(
        next
          ? "Publish to CICA Meetings Portal needs attention"
          : "Switch to Personal needs attention",
        {
          description: errorMessage(error_),
        }
      );
    } finally {
      setSaving(false);
    }
  };

  const retry = async () => {
    try {
      await voiceService.retryPublication(meetingId);
      setStatus((current) =>
        current ? { ...current, state: "queued", error: null } : null
      );
    } catch (error_) {
      toast.error("Upload retry needs attention", {
        description: errorMessage(error_),
      });
    }
  };

  const open = async () => {
    try {
      await voiceService.openPublication(meetingId);
    } catch (error_) {
      toast.error("Open the CICA website", {
        description: errorMessage(error_),
      });
    }
  };

  if (!canTogglePublication(status, error)) {
    return (
      <LockedPublicationStatus
        status={status}
        error={error}
        onRetry={() => void retry()}
        onOpen={() => void open()}
      />
    );
  }

  const failed = status?.state === "failed";
  const held = status?.state === "held";

  const portalLabel =
    !recording && (status?.state === "queued" || status?.state === "approved")
      ? "CICA Portal · Queued"
      : "CICA Portal";

  return (
    <div role="status" className="ml-auto flex shrink-0 items-center gap-2">
      {(failed || held) && (
        <Button
          size="sm"
          variant="ghost"
          title={status?.error ?? undefined}
          disabled={saving}
          onClick={() => void retry()}
        >
          <TriangleAlert />
          <span>{held ? "Ran over · Publish" : "Retry upload"}</span>
        </Button>
      )}
      <DestinationToggle
        publish={status !== null}
        portalLabel={portalLabel}
        disabled={saving}
        onChange={(next) => void setEnabled(next)}
      />
    </div>
  );
}
