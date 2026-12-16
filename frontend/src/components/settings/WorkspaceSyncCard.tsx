"use client";

import { isTauri } from "@tauri-apps/api/core";
import { Cloud, Loader2, RefreshCw, Unlink } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { calendarChanged } from "@/contexts/CalendarContext";
import { clearWorkspaceContactsCache } from "@/hooks/useSpeakerDirectory";
import { errorMessage, voiceService } from "@/services/voiceService";
import type {
  WorkspaceConnectionTestResult,
  WorkspaceSettings,
  WorkspaceSyncSummary,
} from "@/types/voice";

import { SettingsSection } from "./SettingsParts";

export const WORKSPACE_CHANGED_EVENT = "meetily-workspace-changed";

function normalizeDraftUrlForComparison(
  raw: string | null | undefined
): string {
  const trimmed = (raw ?? "").trim();

  if (!trimmed) {
    return "";
  }

  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : "";
    const path = parsed.pathname.replace(/\/+$/, "");

    return `${scheme}//${host}${port}${path}`;
  } catch {
    return trimmed;
  }
}

export function notifyWorkspaceChanged(): void {
  clearWorkspaceContactsCache();

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(WORKSPACE_CHANGED_EVENT));
  }

  calendarChanged();
}

export function WorkspaceSyncCard() {
  const urlId = useId();
  const labelId = useId();
  const tokenId = useId();
  const outlookUrlId = useId();

  const [settings, setSettings] = useState<WorkspaceSettings | null>(null);
  const [loading, setLoading] = useState(isTauri);
  const [urlDraft, setUrlDraft] = useState("");
  const [labelDraft, setLabelDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [outlookUrlDraft, setOutlookUrlDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [testResult, setTestResult] =
    useState<WorkspaceConnectionTestResult | null>(null);

  const [syncResult, setSyncResult] = useState<WorkspaceSyncSummary | null>(
    null
  );

  const [statusError, setStatusError] = useState<string | null>(null);

  const hydrate = useCallback((loaded: WorkspaceSettings) => {
    setSettings(loaded);
    setUrlDraft(loaded.workspace_url ?? "");
    setLabelDraft(loaded.workspace_label ?? "");
    setOutlookUrlDraft(loaded.outlook_sign_in_url ?? "");
  }, []);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }

    let active = true;

    void voiceService
      .getWorkspaceSettings()
      .then((loaded) => {
        if (active) {
          hydrate(loaded);
        }
      })
      .catch((error) => {
        if (active) {
          setStatusError(errorMessage(error));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [hydrate]);

  const buildInput = () => ({
    outlook_sign_in_url: outlookUrlDraft.trim() || null,
    workspace_label: labelDraft.trim() || null,
    workspace_token: tokenDraft.trim() || null,
    workspace_url: urlDraft.trim() || null,
  });

  const configured = Boolean(settings?.configured);
  const busy = saving || testing || syncing || disconnecting;

  const savedNormalizedUrl = normalizeDraftUrlForComparison(
    settings?.workspace_url
  );

  const draftNormalizedUrl = normalizeDraftUrlForComparison(urlDraft);

  const urlChangedFromSaved =
    draftNormalizedUrl.length > 0 && draftNormalizedUrl !== savedNormalizedUrl;

  const canReuseSavedToken =
    Boolean(settings?.has_workspace_token) && !urlChangedFromSaved;

  const handleSave = async () => {
    if (urlChangedFromSaved && !tokenDraft.trim()) {
      const message = "Enter a workspace token for the new URL.";
      setStatusError(message);
      toast.error("Could not save Workspace Sync", { description: message });

      return;
    }

    setSaving(true);
    setStatusError(null);
    setTestResult(null);

    try {
      const saved = await voiceService.saveWorkspaceSettings(buildInput());
      hydrate(saved);
      setTokenDraft("");
      notifyWorkspaceChanged();
      toast.success("Workspace settings saved");
    } catch (error) {
      const message = errorMessage(error);
      setStatusError(message);
      toast.error("Could not save Workspace Sync", { description: message });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (urlChangedFromSaved && !tokenDraft.trim()) {
      setStatusError("Enter a workspace token for the new URL.");

      return;
    }

    setTesting(true);
    setStatusError(null);
    setTestResult(null);

    try {
      const result = await voiceService.testWorkspaceConnection(buildInput());
      setTestResult(result);

      if (!result.ok && result.error) {
        setStatusError(result.error);
      }
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    setStatusError(null);
    setSyncResult(null);

    try {
      const result = await voiceService.syncWorkspaceNow();
      setSyncResult(result);
      notifyWorkspaceChanged();

      if (result.ok) {
        toast.success("Workspace synced");
      } else if (result.error) {
        setStatusError(result.error);
      }
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setStatusError(null);
    setTestResult(null);
    setSyncResult(null);

    try {
      const cleared = await voiceService.disconnectWorkspace();
      hydrate(cleared);
      setTokenDraft("");
      notifyWorkspaceChanged();
      toast.success("Workspace disconnected");
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setDisconnecting(false);
    }
  };

  return (
    <SettingsSection
      title="Workspace Sync"
      icon={<Cloud className="h-5 w-5" />}
      description="Optional. Connect a compatible workspace server for agenda sync, two-way meeting prep briefs, workspace contacts, and authenticated meeting uploads. Disabled by default."
    >
      <p role="status" className="text-sm">
        {loading
          ? "Checking Workspace Sync..."
          : configured
            ? `Connected · ${settings?.workspace_label || "Workspace Portal"}${settings?.token_masked ? ` (${settings.token_masked})` : ""}`
            : "Not configured (local-only mode)"}
      </p>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor={urlId}>Workspace URL</Label>
          <Input
            id={urlId}
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://portal.example.com"
            disabled={loading || busy}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={labelId}>Display Label (optional)</Label>
          <Input
            id={labelId}
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder="Workspace Portal"
            disabled={loading || busy}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={tokenId}>Bearer Token</Label>
          <Input
            id={tokenId}
            type="password"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder={
              canReuseSavedToken
                ? `Saved (${settings?.token_masked ?? "..."}) - leave blank to keep`
                : urlChangedFromSaved
                  ? "Enter workspace bearer token for the new URL"
                  : "Paste workspace bearer token"
            }
            disabled={loading || busy}
          />
          <p className="text-xs text-muted-foreground">
            {urlChangedFromSaved
              ? "The URL changed. Enter a bearer token for the new workspace; the previous token will not be reused."
              : "Stored in OS credential storage, never in SQLite or browser storage."}
          </p>
        </div>

        <details className="rounded-md border border-border/70 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
            Advanced (Outlook sign-in URL)
          </summary>
          <div className="mt-2 space-y-1.5">
            <Label htmlFor={outlookUrlId}>
              Custom Outlook Web sign-in URL (optional)
            </Label>
            <Input
              id={outlookUrlId}
              value={outlookUrlDraft}
              onChange={(e) => setOutlookUrlDraft(e.target.value)}
              placeholder="https://outlook.office.com/calendar/"
              disabled={loading || busy}
            />
          </div>
        </details>
      </div>

      <WorkspaceSyncActions
        busy={busy}
        configured={configured}
        disconnecting={disconnecting}
        loading={loading}
        saving={saving}
        syncing={syncing}
        testing={testing}
        urlDraft={urlDraft}
        onDisconnect={() => void handleDisconnect()}
        onSave={() => void handleSave()}
        onSyncNow={() => void handleSyncNow()}
        onTest={() => void handleTest()}
      />

      <WorkspaceSyncFeedback
        statusError={statusError}
        syncResult={syncResult}
        testResult={testResult}
      />
    </SettingsSection>
  );
}

interface WorkspaceSyncActionsProps {
  busy: boolean;
  configured: boolean;
  disconnecting: boolean;
  loading: boolean;
  saving: boolean;
  syncing: boolean;
  testing: boolean;
  urlDraft: string;
  onDisconnect: () => void;
  onSave: () => void;
  onSyncNow: () => void;
  onTest: () => void;
}

function WorkspaceSyncActions({
  busy,
  configured,
  disconnecting,
  loading,
  saving,
  syncing,
  testing,
  urlDraft,
  onDisconnect,
  onSave,
  onSyncNow,
  onTest,
}: WorkspaceSyncActionsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <Button
        type="button"
        size="sm"
        disabled={loading || busy}
        onClick={onSave}
      >
        {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
        Save
      </Button>

      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={loading || busy || (!urlDraft.trim() && !configured)}
        onClick={onTest}
      >
        {testing && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
        Test connection
      </Button>

      {configured && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onSyncNow}
          >
            {syncing ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            )}
            Sync now
          </Button>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy || disconnecting}
            onClick={onDisconnect}
          >
            <Unlink className="mr-1.5 h-3.5 w-3.5" />
            Disconnect
          </Button>
        </>
      )}
    </div>
  );
}

interface WorkspaceSyncFeedbackProps {
  statusError: string | null;
  syncResult: WorkspaceSyncSummary | null;
  testResult: WorkspaceConnectionTestResult | null;
}

function WorkspaceSyncFeedback({
  statusError,
  syncResult,
  testResult,
}: WorkspaceSyncFeedbackProps) {
  return (
    <>
      {testResult?.ok && (
        <p role="status" className="text-xs text-success">
          Connected to {testResult.workspace_name ?? "workspace"} (
          {testResult.latency_ms} ms)
          {testResult.features.length > 0
            ? ` · Features: ${testResult.features.join(", ")}`
            : ""}
        </p>
      )}

      {syncResult && (
        <p role="status" className="text-xs text-muted-foreground">
          Synced {syncResult.agenda_events} events, {syncResult.agenda_calls}{" "}
          calls, {syncResult.briefs_pulled} briefs pulled,{" "}
          {syncResult.briefs_pushed} pushed, {syncResult.contacts_count}{" "}
          contacts
          {syncResult.brief_conflicts > 0
            ? ` (${syncResult.brief_conflicts} brief conflict(s) kept safely)`
            : ""}
          .
        </p>
      )}

      {statusError && (
        <p role="alert" className="text-xs text-destructive">
          {statusError}
        </p>
      )}
    </>
  );
}
