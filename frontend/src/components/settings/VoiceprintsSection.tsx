"use client";

import {
  GitMerge,
  Loader2,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  UserPen,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useConfig } from "@/contexts/ConfigContext";
import { invalidateVoiceprintSpeakersCache } from "@/hooks/useSpeakerDirectory";
import {
  filterVoiceprintSpeakers,
  findMergeCandidateByName,
  formatAliasesInput,
  formatSpeechDuration,
  formatSyncTimestamp,
  isSpeakerNameConflictError,
  isSpeakerRevisionConflictError,
  isValidVoiceprintNamespace,
  parseAliasesInput,
} from "@/lib/voiceprints-ui";
import { errorMessage, voiceService } from "@/services/voiceService";
import type {
  UpdateVoiceprintSpeakerPatch,
  VoiceSettings,
  VoiceprintSpeakerItem,
  VoiceprintStatus,
} from "@/types/voice";

import { SettingsSection, useCommitDraft } from "./SettingsParts";

type ActiveRowAction =
  | {
      kind: "rename";
      speakerId: string;
      draftName: string;
      conflictTarget: VoiceprintSpeakerItem | null;
      conflictMessage: string | null;
    }
  | {
      kind: "edit";
      speakerId: string;
      company: string;
      email: string;
      phone: string;
      aliases: string;
      notes: string;
    }
  | {
      kind: "merge";
      speakerId: string;
      targetSpeakerId: string;
    }
  | {
      kind: "delete";
      speakerId: string;
    };

interface SpeakerRowProps {
  speaker: VoiceprintSpeakerItem;
  allCloudSpeakers: VoiceprintSpeakerItem[];
  activeAction: ActiveRowAction | null;
  busySpeakerId: string | null;
  onStartAction: (action: ActiveRowAction | null) => void;
  onUpdateAction: (action: ActiveRowAction) => void;
  onSubmitRename: (speakerId: string, nextName: string) => Promise<void>;
  onSubmitEdit: (
    speakerId: string,
    draft: {
      aliases: string;
      company: string;
      email: string;
      notes: string;
      phone: string;
    }
  ) => Promise<void>;
  onSubmitMerge: (
    targetSpeakerId: string,
    sourceSpeakerId: string
  ) => Promise<void>;
  onConfirmDelete: (speakerId: string, displayName: string) => Promise<void>;
}

function SpeakerRow({
  speaker,
  allCloudSpeakers,
  activeAction,
  busySpeakerId,
  onStartAction,
  onUpdateAction,
  onSubmitRename,
  onSubmitEdit,
  onSubmitMerge,
  onConfirmDelete,
}: SpeakerRowProps) {
  const speakerId = speaker.id;
  const isBusy = speakerId !== null && busySpeakerId === speakerId;

  const rowAction =
    speakerId !== null && activeAction?.speakerId === speakerId
      ? activeAction
      : null;

  const mergeTargets = useMemo(
    () =>
      speakerId === null
        ? []
        : allCloudSpeakers.filter(
            (candidate) => candidate.id !== null && candidate.id !== speakerId
          ),
    [allCloudSpeakers, speakerId]
  );

  const contactSummary = [speaker.company, speaker.email, speaker.phone]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" · ");

  return (
    <div className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {speaker.display_name}
            </span>
            {speaker.source === "local" && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                Local only
              </span>
            )}
            {speaker.source === "legacy" && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                Legacy cache
              </span>
            )}
          </div>
          {contactSummary && (
            <p className="truncate text-xs text-muted-foreground">
              {contactSummary}
            </p>
          )}
          {speaker.aliases.length > 0 && (
            <p className="truncate text-xs text-muted-foreground">
              Aliases: {speaker.aliases.join(", ")}
            </p>
          )}
          <p className="text-xs text-muted-foreground tabular-nums">
            {speaker.sample_count}{" "}
            {speaker.sample_count === 1 ? "sample" : "samples"} ·{" "}
            {formatSpeechDuration(speaker.speech_seconds)}
          </p>
        </div>

        {speakerId !== null && (
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                onStartAction(
                  rowAction?.kind === "rename"
                    ? null
                    : {
                        conflictMessage: null,
                        conflictTarget: null,
                        draftName: speaker.display_name,
                        kind: "rename",
                        speakerId,
                      }
                )
              }
              title="Rename speaker"
            >
              <UserPen className="mr-1 h-3.5 w-3.5" />
              Rename
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                onStartAction(
                  rowAction?.kind === "edit"
                    ? null
                    : {
                        aliases: formatAliasesInput(speaker.aliases),
                        company: speaker.company ?? "",
                        email: speaker.email ?? "",
                        kind: "edit",
                        notes: speaker.notes ?? "",
                        phone: speaker.phone ?? "",
                        speakerId,
                      }
                )
              }
              title="Edit contact details and aliases"
            >
              <Pencil className="mr-1 h-3.5 w-3.5" />
              Edit
            </Button>
            {mergeTargets.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() =>
                  onStartAction(
                    rowAction?.kind === "merge"
                      ? null
                      : {
                          kind: "merge",
                          speakerId,
                          targetSpeakerId: mergeTargets[0]?.id ?? "",
                        }
                  )
                }
                title="Merge into another speaker"
              >
                <GitMerge className="mr-1 h-3.5 w-3.5" />
                Merge
              </Button>
            )}
            <Button
              type="button"
              variant="destructive-ghost"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                onStartAction(
                  rowAction?.kind === "delete"
                    ? null
                    : { kind: "delete", speakerId }
                )
              }
              title="Delete speaker"
            >
              <Trash2 className="mr-1 h-3.5 w-3.5" />
              Delete
            </Button>
          </div>
        )}
      </div>

      {rowAction?.kind === "rename" && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={`New name for ${speaker.display_name}`}
              value={rowAction.draftName}
              onChange={(e) =>
                onUpdateAction({
                  ...rowAction,
                  conflictMessage: null,
                  conflictTarget: null,
                  draftName: e.target.value,
                })
              }
              className="h-8 flex-1"
            />
            <Button
              type="button"
              size="sm"
              disabled={
                isBusy ||
                !rowAction.draftName.trim() ||
                rowAction.draftName.trim() === speaker.display_name
              }
              onClick={() =>
                void onSubmitRename(rowAction.speakerId, rowAction.draftName)
              }
            >
              {isBusy && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              )}
              Save name
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() => onStartAction(null)}
            >
              Cancel
            </Button>
          </div>
          {rowAction.conflictMessage && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 p-2 text-xs"
            >
              <span>{rowAction.conflictMessage}</span>
              {rowAction.conflictTarget?.id && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => {
                    if (rowAction.conflictTarget?.id) {
                      void onSubmitMerge(
                        rowAction.conflictTarget.id,
                        rowAction.speakerId
                      );
                    }
                  }}
                >
                  Merge into {rowAction.conflictTarget.display_name}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {rowAction?.kind === "edit" && (
        <div className="space-y-2.5 rounded-md border bg-muted/20 p-2.5">
          <div className="grid gap-2 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`vp-company-${rowAction.speakerId}`}>
                Company
              </Label>
              <Input
                id={`vp-company-${rowAction.speakerId}`}
                value={rowAction.company}
                onChange={(e) =>
                  onUpdateAction({ ...rowAction, company: e.target.value })
                }
                placeholder="Organization"
                className="h-8"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`vp-email-${rowAction.speakerId}`}>Email</Label>
              <Input
                id={`vp-email-${rowAction.speakerId}`}
                value={rowAction.email}
                onChange={(e) =>
                  onUpdateAction({ ...rowAction, email: e.target.value })
                }
                placeholder="name@example.com"
                className="h-8"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`vp-phone-${rowAction.speakerId}`}>Phone</Label>
              <Input
                id={`vp-phone-${rowAction.speakerId}`}
                value={rowAction.phone}
                onChange={(e) =>
                  onUpdateAction({ ...rowAction, phone: e.target.value })
                }
                placeholder="+1-555-0100"
                className="h-8"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`vp-aliases-${rowAction.speakerId}`}>
                Aliases
              </Label>
              <Input
                id={`vp-aliases-${rowAction.speakerId}`}
                value={rowAction.aliases}
                onChange={(e) =>
                  onUpdateAction({ ...rowAction, aliases: e.target.value })
                }
                placeholder="Comma-separated nicknames"
                className="h-8"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`vp-notes-${rowAction.speakerId}`}>Notes</Label>
            <Input
              id={`vp-notes-${rowAction.speakerId}`}
              value={rowAction.notes}
              onChange={(e) =>
                onUpdateAction({ ...rowAction, notes: e.target.value })
              }
              placeholder="Optional speaker notes"
              className="h-8"
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                void onSubmitEdit(rowAction.speakerId, {
                  aliases: rowAction.aliases,
                  company: rowAction.company,
                  email: rowAction.email,
                  notes: rowAction.notes,
                  phone: rowAction.phone,
                })
              }
            >
              {isBusy && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              )}
              Save details
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() => onStartAction(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {rowAction?.kind === "merge" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2.5">
          <span className="text-xs text-muted-foreground">
            Merge &quot;{speaker.display_name}&quot; into:
          </span>
          <Select
            value={rowAction.targetSpeakerId}
            onValueChange={(targetSpeakerId) =>
              onUpdateAction({ ...rowAction, targetSpeakerId })
            }
          >
            <SelectTrigger className="h-8 w-56">
              <SelectValue placeholder="Choose target speaker" />
            </SelectTrigger>
            <SelectContent>
              {mergeTargets.map((target) => (
                <SelectItem key={target.id} value={target.id ?? ""}>
                  {target.display_name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            disabled={isBusy || !rowAction.targetSpeakerId}
            onClick={() =>
              void onSubmitMerge(rowAction.targetSpeakerId, rowAction.speakerId)
            }
          >
            {isBusy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            Confirm merge
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isBusy}
            onClick={() => onStartAction(null)}
          >
            Cancel
          </Button>
        </div>
      )}

      {rowAction?.kind === "delete" && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs"
        >
          <span>
            Delete &quot;{speaker.display_name}&quot; and all synced voiceprint
            samples?
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={isBusy}
              onClick={() =>
                void onConfirmDelete(rowAction.speakerId, speaker.display_name)
              }
            >
              {isBusy && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              )}
              Confirm delete
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() => onStartAction(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Settings -> Voiceprints: namespace config, cloud gallery sync, and inline speaker management. */
export function VoiceprintsSection({
  settings,
  update,
}: {
  settings: VoiceSettings;
  update: (patch: Partial<VoiceSettings>) => void;
}) {
  const { keyStatus } = useConfig();
  const [status, setStatus] = useState<VoiceprintStatus | null>(null);
  const [speakers, setSpeakers] = useState<VoiceprintSpeakerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [search, setSearch] = useState("");

  const [activeAction, setActiveAction] = useState<ActiveRowAction | null>(
    null
  );

  const [busySpeakerId, setBusySpeakerId] = useState<string | null>(null);

  const loadGallery = useCallback(async () => {
    setLoading(true);

    try {
      const [nextStatus, nextSpeakers] = await Promise.all([
        voiceService.voiceprintStatus(),
        voiceService.listVoiceprintSpeakers(),
      ]);

      setStatus(nextStatus);
      setSpeakers(nextSpeakers);
    } catch (error) {
      toast.error("Failed to load voiceprints", {
        description: errorMessage(error),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGallery();
  }, [
    loadGallery,
    settings.base_url,
    settings.voiceprint_namespace,
    keyStatus?.configured,
    keyStatus?.fingerprint,
    keyStatus?.masked,
  ]);

  const namespaceInput = useCommitDraft(
    settings.voiceprint_namespace ?? "",
    (raw) => {
      const trimmed = raw.trim();

      if (trimmed && !isValidVoiceprintNamespace(trimmed)) {
        toast.error("Invalid gallery namespace", {
          description:
            "Start with a letter or digit and use 1-64 characters from a-z, 0-9, ., _, or -.",
        });

        return;
      }

      update({ voiceprint_namespace: trimmed || null });
      invalidateVoiceprintSpeakersCache();
    }
  );

  const syncNow = async () => {
    setSyncing(true);

    try {
      const summary = await voiceService.syncVoiceprintGallery(false);
      invalidateVoiceprintSpeakersCache();
      await loadGallery();
      toast.success("Voiceprint gallery synced", {
        description: `${summary.speakers_synced} speakers, ${summary.samples_synced} samples (${summary.namespace}).`,
      });
    } catch (error) {
      toast.error("Voiceprint sync failed", {
        description: errorMessage(error),
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleRename = async (speakerId: string, nextName: string) => {
    const trimmed = nextName.trim();

    if (!trimmed) {
      return;
    }

    const currentSpeaker = speakers.find((item) => item.id === speakerId);

    const expectedRevision =
      currentSpeaker?.revision !== undefined && currentSpeaker.revision > 0
        ? currentSpeaker.revision
        : undefined;

    const patch: UpdateVoiceprintSpeakerPatch = { display_name: trimmed };

    if (expectedRevision !== undefined) {
      patch.expected_revision = expectedRevision;
    }

    setBusySpeakerId(speakerId);

    try {
      await voiceService.updateVoiceprintSpeaker(speakerId, patch);
      invalidateVoiceprintSpeakersCache();
      setActiveAction(null);
      await loadGallery();
      toast.success(`Renamed speaker to "${trimmed}"`);
    } catch (error) {
      const msg = errorMessage(error);

      if (isSpeakerNameConflictError(msg)) {
        const existing = findMergeCandidateByName(speakers, trimmed, speakerId);
        setActiveAction({
          conflictMessage: existing
            ? `A speaker named "${existing.display_name}" already exists in this gallery.`
            : msg,
          conflictTarget: existing,
          draftName: trimmed,
          kind: "rename",
          speakerId,
        });
      } else if (isSpeakerRevisionConflictError(msg)) {
        invalidateVoiceprintSpeakersCache();
        setActiveAction(null);
        await loadGallery();
        toast.error("Speaker was updated elsewhere", {
          description: "Reloaded the latest speaker details. Please retry.",
        });
      } else {
        toast.error("Failed to rename speaker", { description: msg });
      }
    } finally {
      setBusySpeakerId(null);
    }
  };

  const handleEdit = async (
    speakerId: string,
    draft: {
      aliases: string;
      company: string;
      email: string;
      notes: string;
      phone: string;
    }
  ) => {
    const currentSpeaker = speakers.find((item) => item.id === speakerId);

    const expectedRevision =
      currentSpeaker?.revision !== undefined && currentSpeaker.revision > 0
        ? currentSpeaker.revision
        : undefined;

    const patch: UpdateVoiceprintSpeakerPatch = {
      aliases: parseAliasesInput(draft.aliases),
      company: draft.company.trim() || null,
      email: draft.email.trim() || null,
      notes: draft.notes.trim() || null,
      phone: draft.phone.trim() || null,
    };

    if (expectedRevision !== undefined) {
      patch.expected_revision = expectedRevision;
    }

    setBusySpeakerId(speakerId);

    try {
      await voiceService.updateVoiceprintSpeaker(speakerId, patch);
      invalidateVoiceprintSpeakersCache();
      setActiveAction(null);
      await loadGallery();
      toast.success("Updated speaker details");
    } catch (error) {
      const msg = errorMessage(error);

      if (isSpeakerRevisionConflictError(msg)) {
        invalidateVoiceprintSpeakersCache();
        setActiveAction(null);
        await loadGallery();
        toast.error("Speaker was updated elsewhere", {
          description: "Reloaded the latest speaker details. Please retry.",
        });
      } else {
        toast.error("Failed to update speaker", {
          description: msg,
        });
      }
    } finally {
      setBusySpeakerId(null);
    }
  };

  const handleMerge = async (
    targetSpeakerId: string,
    sourceSpeakerId: string
  ) => {
    setBusySpeakerId(sourceSpeakerId);

    try {
      const result = await voiceService.mergeVoiceprintSpeaker(
        targetSpeakerId,
        sourceSpeakerId
      );

      invalidateVoiceprintSpeakersCache();
      setActiveAction(null);
      await loadGallery();
      toast.success(`Merged into "${result.speaker.display_name}"`, {
        description: `${result.moved_sample_count} sample(s) moved.`,
      });
    } catch (error) {
      toast.error("Failed to merge speakers", {
        description: errorMessage(error),
      });
    } finally {
      setBusySpeakerId(null);
    }
  };

  const handleDelete = async (speakerId: string, displayName: string) => {
    setBusySpeakerId(speakerId);

    try {
      await voiceService.deleteVoiceprintSpeaker(speakerId);
      invalidateVoiceprintSpeakersCache();
      setActiveAction(null);
      await loadGallery();
      toast.success(`Deleted "${displayName}"`);
    } catch (error) {
      toast.error("Failed to delete speaker", {
        description: errorMessage(error),
      });
    } finally {
      setBusySpeakerId(null);
    }
  };

  const cloudSpeakers = useMemo(
    () => speakers.filter((speaker) => speaker.id !== null),
    [speakers]
  );

  const filteredSpeakers = useMemo(
    () => filterVoiceprintSpeakers(speakers, search),
    [speakers, search]
  );

  const effectiveNamespace =
    settings.voiceprint_namespace?.trim() || status?.namespace || "default";

  const totalSamples =
    status?.total_samples ??
    speakers.reduce((sum, item) => sum + item.sample_count, 0);

  return (
    <SettingsSection
      title="Voiceprints"
      icon={<Users className="h-5 w-5" />}
      description="Cloud-synced speaker gallery used for automatic identification and quick rename picks."
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[200px] flex-1 space-y-1.5">
          <Label htmlFor="voiceprint-namespace">Gallery Namespace</Label>
          <Input
            id="voiceprint-namespace"
            placeholder={effectiveNamespace}
            value={namespaceInput.draft}
            onChange={(e) => namespaceInput.setDraft(e.target.value)}
            onBlur={namespaceInput.flush}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                namespaceInput.flush();
              }
            }}
          />
          <p className="text-xs text-muted-foreground">
            Active namespace: {effectiveNamespace}. Leave blank to use the
            default gallery.
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={syncing || !keyStatus?.configured}
          onClick={() => void syncNow()}
        >
          {syncing ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" />
          )}
          Sync Now
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {speakers.length} {speakers.length === 1 ? "speaker" : "speakers"}
        </span>
        <span className="tabular-nums">
          {totalSamples} {totalSamples === 1 ? "sample" : "samples"}
        </span>
        <span>Last sync: {formatSyncTimestamp(status?.synced_updated_at)}</span>
      </div>

      <div className="flex items-center gap-2">
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Search voiceprint speakers"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search speakers by name, alias, company, or email..."
        />
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading voiceprint gallery...
        </div>
      ) : filteredSpeakers.length === 0 ? (
        <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
          {speakers.length === 0
            ? "No enrolled speakers yet. Rename a speaker in a transcript or sync your cloud gallery."
            : `No speakers match "${search.trim()}".`}
        </p>
      ) : (
        <div className="max-h-96 divide-y overflow-y-auto rounded-md border">
          {filteredSpeakers.map((speaker) => (
            <SpeakerRow
              key={speaker.id ?? `${speaker.source}-${speaker.display_name}`}
              speaker={speaker}
              allCloudSpeakers={cloudSpeakers}
              activeAction={activeAction}
              busySpeakerId={busySpeakerId}
              onStartAction={setActiveAction}
              onUpdateAction={setActiveAction}
              onSubmitRename={handleRename}
              onSubmitEdit={handleEdit}
              onSubmitMerge={handleMerge}
              onConfirmDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
