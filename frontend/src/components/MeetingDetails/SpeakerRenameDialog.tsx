"use client";

import { isTauri } from "@tauri-apps/api/core";
import { Loader2, UserPen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { SpeakerChip } from "@/components/SpeakerChip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { invalidateVoiceprintSpeakersCache } from "@/hooks/useSpeakerDirectory";
import { filterSpeakerSuggestions } from "@/lib/speaker-suggestions";
import type {
  SpeakerContactMetadata,
  SpeakerSuggestion,
  SpeakerSuggestionGroups,
} from "@/lib/speaker-suggestions";
import { voiceService } from "@/services/voiceService";

interface SpeakerRenameDialogProps {
  /** Speaker being renamed; null closes the dialog. */
  speaker: string | null;
  /** Categorized quick-pick names (meeting people, transcript labels, voiceprints, contacts). */
  suggestions: SpeakerSuggestionGroups;
  /** True while lazily loading enrolled voiceprints or directory contacts. */
  loadingDirectory?: boolean;
  /** Called with the active search query (empty string when unfiltered or closed) for live server fallback. */
  onQueryChange?: (query: string) => void;
  onClose: () => void;
  onRename: (from: string, to: string) => Promise<void>;
  /** Optional override for persisting selected contact metadata (defaults to cloud voiceprint upsert). */
  onAttachContact?: (contact: SpeakerContactMetadata) => Promise<void>;
}

function chipClassName(item: SpeakerSuggestion, isSelected: boolean): string {
  if (isSelected) {
    return "border-info bg-info/15 font-medium text-foreground";
  }

  if (item.isMe) {
    return "border-blue-300 bg-blue-50 text-blue-900 hover:bg-blue-100";
  }

  return "border-border text-foreground hover:bg-muted/40";
}

function SuggestionChips({
  label,
  items,
  selectedName,
  saving,
  onPick,
  onCommit,
}: {
  label: string;
  items: SpeakerSuggestion[];
  selectedName: string;
  saving: boolean;
  onPick: (item: SpeakerSuggestion) => void;
  onCommit: (item: SpeakerSuggestion) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  const normalizedSelected = selectedName.trim().toLowerCase();

  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex max-h-40 min-w-0 flex-wrap gap-1.5 overflow-x-hidden overflow-y-auto py-0.5">
        {items.map((item) => {
          const isSelected =
            normalizedSelected === item.name.trim().toLowerCase();

          const showYou = item.isMe && item.name.trim().toLowerCase() !== "me";

          return (
            <button
              type="button"
              key={item.name}
              disabled={saving}
              onClick={() => onPick(item)}
              onDoubleClick={() => onCommit(item)}
              title={
                item.subtitle
                  ? `${item.subtitle} (click to prefill, double-click to apply)`
                  : "Click to prefill, double-click to apply"
              }
              className={`inline-flex max-w-full items-center rounded-full border px-2.5 py-0.5 text-xs transition-colors ${chipClassName(item, isSelected)}`}
            >
              <span className="truncate">{item.name}</span>
              {showYou && (
                <span className="ml-1 shrink-0 text-xs opacity-70">You</span>
              )}
              {item.badge && (
                <span className="ml-1.5 shrink-0 rounded bg-info/15 px-1 py-px text-xs font-medium text-info">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function isMatchingContact(
  a: SpeakerContactMetadata | null | undefined,
  b: SpeakerContactMetadata | null | undefined
): boolean {
  if (!a || !b) {
    return false;
  }

  if (a.contact_ref && b.contact_ref) {
    return a.contact_ref === b.contact_ref;
  }

  if (a.email && b.email) {
    return a.email.trim().toLowerCase() === b.email.trim().toLowerCase();
  }

  return (
    a.display_name === b.display_name &&
    a.company === b.company &&
    a.phone === b.phone
  );
}

function SuggestionRows({
  label,
  items,
  selectedName,
  selectedContact,
  saving,
  onPick,
  onCommit,
}: {
  label: string;
  items: SpeakerSuggestion[];
  selectedName: string;
  selectedContact?: SpeakerContactMetadata | null;
  saving: boolean;
  onPick: (item: SpeakerSuggestion) => void;
  onCommit: (item: SpeakerSuggestion) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  const normalizedSelected = selectedName.trim().toLowerCase();

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <span className="text-xs text-muted-foreground tabular-nums">
          {items.length}
        </span>
      </div>
      <div className="max-h-44 min-w-0 divide-y overflow-x-hidden overflow-y-auto rounded-md border">
        {items.map((item, idx) => {
          const isSelected = item.contact
            ? isMatchingContact(item.contact, selectedContact)
            : normalizedSelected === item.name.trim().toLowerCase();

          const rowKey =
            item.contact?.contact_ref ??
            item.contact?.email ??
            `${item.name}-${item.subtitle ?? ""}-${idx}`;

          return (
            <button
              type="button"
              key={rowKey}
              disabled={saving}
              onClick={() => onPick(item)}
              onDoubleClick={() => onCommit(item)}
              title="Click to prefill, double-click to apply"
              className={`flex w-full min-w-0 items-center justify-between gap-2 overflow-hidden px-2.5 py-1.5 text-left text-xs transition-colors ${
                isSelected
                  ? "bg-info/15 font-medium text-foreground"
                  : "text-foreground hover:bg-muted/40"
              }`}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{item.name}</span>
                {item.subtitle && (
                  <span className="block truncate text-xs font-normal text-muted-foreground">
                    {item.subtitle}
                  </span>
                )}
              </span>
              {item.badge && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Rename one speaker across this meeting's transcript; picking an existing name merges them. */
export function SpeakerRenameDialog({
  speaker,
  suggestions,
  loadingDirectory = false,
  onQueryChange,
  onClose,
  onRename,
  onAttachContact,
}: SpeakerRenameDialogProps) {
  const [name, setName] = useState("");

  const [selectedContact, setSelectedContact] =
    useState<SpeakerContactMetadata | null>(null);

  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!speaker) {
      return;
    }

    setName(speaker);
    setSelectedContact(null);
    const frame = requestAnimationFrame(() => inputRef.current?.select());

    return () => cancelAnimationFrame(frame);
  }, [speaker]);

  const filtered = useMemo(
    () => filterSpeakerSuggestions(suggestions, name, speaker),
    [suggestions, name, speaker]
  );

  const effectiveQuery = useMemo(() => {
    const trimmed = name.trim();
    const currentNorm = (speaker ?? "").trim().toLowerCase();

    if (!speaker || !trimmed || trimmed.toLowerCase() === currentNorm) {
      return "";
    }

    return trimmed;
  }, [name, speaker]);

  useEffect(() => {
    onQueryChange?.(effectiveQuery);
  }, [effectiveQuery, onQueryChange]);

  /**
   * Contact metadata is attached ONLY when the user explicitly clicked/selected
   * a contact suggestion item and kept its exact display name. Typing or editing
   * (including case-only edits) never retains or auto-matches Outlook metadata.
   */
  const resolveContactForTarget = (
    target: string,
    explicitContact?: SpeakerContactMetadata | null
  ): SpeakerContactMetadata | null => {
    const trimmedTarget = target.trim();

    if (explicitContact !== undefined) {
      if (
        explicitContact &&
        explicitContact.display_name.trim() === trimmedTarget
      ) {
        return explicitContact;
      }

      return null;
    }

    if (
      selectedContact &&
      selectedContact.display_name.trim() === trimmedTarget
    ) {
      return selectedContact;
    }

    return null;
  };

  const attachContactMetadata = async (
    target: string,
    contact: SpeakerContactMetadata
  ) => {
    const payload: SpeakerContactMetadata = {
      ...contact,
      display_name: target,
    };

    if (onAttachContact) {
      await onAttachContact(payload);

      return;
    }

    if (!isTauri()) {
      return;
    }

    await voiceService.upsertVoiceprintSpeaker({
      company: payload.company,
      contact_ref: payload.contact_ref,
      display_name: payload.display_name,
      email: payload.email,
      phone: payload.phone,
    });
    invalidateVoiceprintSpeakersCache();
  };

  const submit = async (
    to: string,
    explicitContact?: SpeakerContactMetadata | null
  ) => {
    const target = to.trim();

    if (!speaker || !target || target === speaker || saving) {
      return;
    }

    setSaving(true);

    try {
      await onRename(speaker, target);
      const contact = resolveContactForTarget(target, explicitContact);

      if (contact) {
        void attachContactMetadata(target, contact).catch((error) => {
          console.warn(
            "[SpeakerRenameDialog] Failed to attach contact metadata:",
            error
          );
        });
      }

      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handlePick = (item: SpeakerSuggestion) => {
    setName(item.name);
    setSelectedContact(item.contact ?? null);
    inputRef.current?.focus();
  };

  const handleCommit = (item: SpeakerSuggestion) => {
    setSelectedContact(item.contact ?? null);
    void submit(item.name, item.contact ?? null);
  };

  const peopleHeading = filtered.people.some((item) => !item.isMe)
    ? "People in this meeting"
    : "Quick picks";

  const isFiltering =
    name.trim().length > 0 &&
    name.trim().toLowerCase() !== (speaker ?? "").trim().toLowerCase();

  const hasAnyMatches =
    filtered.people.length > 0 ||
    filtered.transcript.length > 0 ||
    filtered.voiceprints.length > 0 ||
    filtered.contacts.length > 0;

  return (
    <Dialog
      open={speaker !== null}
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center">
            <UserPen className="mr-2 h-5 w-5 text-info" />
            Rename speaker
          </DialogTitle>
          <DialogDescription>
            Every line by {speaker ? <SpeakerChip speaker={speaker} /> : null}{" "}
            in this meeting gets the new name.
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(name);
          }}
        >
          <Input
            ref={inputRef}
            autoFocus
            value={name}
            onChange={(e) => {
              const next = e.target.value;
              setName(next);

              if (
                selectedContact &&
                selectedContact.display_name.trim() !== next.trim()
              ) {
                setSelectedContact(null);
              }
            }}
            placeholder="Type a name or filter speakers and contacts..."
            aria-label="Speaker name"
          />
          <div className="max-h-[55vh] min-w-0 space-y-3 overflow-x-hidden overflow-y-auto pr-1">
            <SuggestionChips
              label={peopleHeading}
              items={filtered.people}
              selectedName={name}
              saving={saving}
              onPick={handlePick}
              onCommit={handleCommit}
            />
            <SuggestionChips
              label="Merge with speaker"
              items={filtered.transcript}
              selectedName={name}
              saving={saving}
              onPick={handlePick}
              onCommit={handleCommit}
            />
            <SuggestionRows
              label="Voiceprints"
              items={filtered.voiceprints}
              selectedName={name}
              saving={saving}
              onPick={handlePick}
              onCommit={handleCommit}
            />
            <SuggestionRows
              label="Contacts"
              items={filtered.contacts}
              selectedName={name}
              selectedContact={selectedContact}
              saving={saving}
              onPick={handlePick}
              onCommit={handleCommit}
            />
            {loadingDirectory && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading speakers and contacts...
              </p>
            )}
            {isFiltering && !hasAnyMatches && !loadingDirectory && (
              <p className="text-xs text-muted-foreground">
                No existing match. Press Rename to use &quot;{name.trim()}
                &quot;.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={saving || !name.trim() || name.trim() === speaker}
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
