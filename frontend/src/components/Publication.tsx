"use client";

import { isTauri } from "@tauri-apps/api/core";
import { CircleCheck, CloudUpload, Lock, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";

import {
  SettingsSection,
  ToggleRow,
} from "@/components/settings/SettingsParts";
import { WORKSPACE_CHANGED_EVENT } from "@/components/settings/WorkspaceSyncCard";
import { Button } from "@/components/ui/button";
import { canTogglePublication } from "@/lib/publication";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { PublicationStatus, WorkspaceSettings } from "@/types/voice";

const DEFAULT_PORTAL_LABEL = "Workspace Portal";

export function useWorkspaceSettings() {
  const [settings, setSettings] = useState<WorkspaceSettings | null>(null);
  const [loaded, setLoaded] = useState(() => !isTauri());

  useEffect(() => {
    if (!isTauri()) {
      return;
    }

    let active = true;

    const load = () => {
      void voiceService
        .getWorkspaceSettings()
        .then((value) => {
          if (active) {
            setSettings(value);
            setLoaded(true);
          }
        })
        .catch(() => {
          if (active) {
            setSettings(null);
            setLoaded(true);
          }
        });
    };

    load();
    window.addEventListener(WORKSPACE_CHANGED_EVENT, load);

    return () => {
      active = false;
      window.removeEventListener(WORKSPACE_CHANGED_EVENT, load);
    };
  }, []);

  const configured = Boolean(settings?.configured);

  const portalLabel = settings?.workspace_label?.trim() || DEFAULT_PORTAL_LABEL;

  return { configured, loaded, portalLabel, settings };
}

export function usePublicationDefault() {
  const {
    configured,
    loaded: workspaceLoaded,
    portalLabel,
  } = useWorkspaceSettings();

  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    if (!workspaceLoaded) {
      return;
    }

    if (!isTauri() || !configured) {
      setEnabled(false);

      return;
    }

    let active = true;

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

    return () => {
      active = false;
    };
  }, [configured, workspaceLoaded]);

  return { configured, enabled, portalLabel, setEnabled };
}

function DestinationToggle({
  publish,
  portalLabel = DEFAULT_PORTAL_LABEL,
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
  const { configured, portalLabel } = useWorkspaceSettings();

  if (!configured) {
    return null;
  }

  const publish = enabled ?? false;

  return (
    <div className="space-y-2 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm font-medium">Sharing</span>
        <DestinationToggle
          publish={publish}
          portalLabel={portalLabel}
          disabled={enabled === null}
          onChange={onChange}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {enabled === false
          ? `Personal (local only). Stays on this PC. You can still publish it to ${portalLabel} during or after recording.`
          : `Audio and transcript upload to ${portalLabel} after recording. Anyone with access to your workspace portal can read and play published meetings. Choose Personal for a private recording.`}
      </p>
    </div>
  );
}

export function PublicationSettings() {
  const id = useId();

  const { configured, enabled, portalLabel, setEnabled } =
    usePublicationDefault();

  const [saving, setSaving] = useState(false);

  if (!configured) {
    return null;
  }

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
    <SettingsSection title={portalLabel}>
      <ToggleRow
        id={id}
        label={`Publish new meetings to ${portalLabel}`}
        description="Audio and reviewed transcripts upload after recording. Anyone with access to your workspace portal can read and play published meetings. Applies to new meetings; each recording also has its own switch."
        checked={enabled ?? false}
        disabled={saving || enabled === null}
        onChange={(next) => void save(next)}
      />
    </SettingsSection>
  );
}

function LockedPublicationStatus({
  portalLabel,
  status,
  error,
  onRetry,
  onOpen,
}: {
  portalLabel: string;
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
        aria-label={`${portalLabel} · ${label}`}
        disabled={!actionable}
        onClick={() => (failed || held ? onRetry() : onOpen())}
      >
        {icon}
        <span className="hidden sm:inline">{portalLabel}</span>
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
  const { configured, portalLabel } = useWorkspaceSettings();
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

  if (!configured && status === null && !error) {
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
          ? `Publish to ${portalLabel} needs attention`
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
      toast.error(`Open ${portalLabel}`, {
        description: errorMessage(error_),
      });
    }
  };

  if (!canTogglePublication(status, error)) {
    return (
      <LockedPublicationStatus
        portalLabel={portalLabel}
        status={status}
        error={error}
        onRetry={() => void retry()}
        onOpen={() => void open()}
      />
    );
  }

  const failed = status?.state === "failed";
  const held = status?.state === "held";

  const toggleLabel =
    !recording && (status?.state === "queued" || status?.state === "approved")
      ? `${portalLabel} · Queued`
      : portalLabel;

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
        portalLabel={toggleLabel}
        disabled={saving}
        onChange={(next) => void setEnabled(next)}
      />
    </div>
  );
}
