"use client";

import { isTauri } from "@tauri-apps/api/core";
import { Loader2, Search, UserPen, X } from "lucide-react";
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
import { invalidateVoiceprintSpeakersCache } from "@/hooks/useSpeakerDirectory";
import {
  filterSpeakerSuggestions,
  isGenericSpeakerLabel,
} from "@/lib/speaker-suggestions";
import type {
  SpeakerContactMetadata,
  SpeakerSuggestion,
  SpeakerSuggestionGroups,
} from "@/lib/speaker-suggestions";
import { voiceService } from "@/services/voiceService";

interface SpeakerRenameDialogProps {
  /** Speaker being renamed; null closes the dialog. */
  speaker: string | null;
  /** Configured generic remote speaker label, used to clear the search box on open. */
  themLabel?: string | null;
  /** Categorized quick-pick names (on this call, related, transcript, voiceprints, contacts). */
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

type SuggestionOptionKind =
  | "person"
  | "related"
  | "transcript"
  | "vp"
  | "contact";

interface SelectableOption {
  key: string;
  name: string;
  contact: SpeakerContactMetadata | null;
}

interface KeyedSuggestion {
  key: string;
  item: SpeakerSuggestion;
}

interface PickerLayout {
  contacts: KeyedSuggestion[];
  customActionKey: string | null;
  people: KeyedSuggestion[];
  related: KeyedSuggestion[];
  showCustomAction: boolean;
  transcript: KeyedSuggestion[];
  visibleOptions: SelectableOption[];
  voiceprints: KeyedSuggestion[];
}

type RegisterOptionRef = (key: string, el: HTMLButtonElement | null) => void;

function buildSuggestionBaseKey(
  kind: SuggestionOptionKind,
  item: SpeakerSuggestion
): string {
  switch (kind) {
    case "person": {
      return `person:${item.name}:${item.contact?.contact_ref || item.contact?.email || item.subtitle || ""}`;
    }

    case "related": {
      return `related:${item.contact?.contact_ref || item.contact?.email || item.name}:${item.name}`;
    }

    case "transcript": {
      return `transcript:${item.name}`;
    }

    case "vp": {
      return `vp:${item.name}:${item.contact?.contact_ref || item.contact?.email || item.subtitle || ""}`;
    }

    default: {
      return `contact:${item.contact?.contact_ref || item.contact?.email || `${item.name}:${item.subtitle ?? ""}`}`;
    }
  }
}

function createKeyAllocator(): (baseKey: string) => string {
  const counts = new Map<string, number>();

  return (baseKey: string): string => {
    const seen = counts.get(baseKey) ?? 0;
    counts.set(baseKey, seen + 1);

    return seen === 0 ? baseKey : `${baseKey}#${seen}`;
  };
}

function chipClassName(item: SpeakerSuggestion, isActive: boolean): string {
  if (isActive) {
    return "border-info bg-info/15 font-medium text-foreground ring-1 ring-info/40";
  }

  if (item.isMe) {
    return "border-info/40 bg-info/10 text-foreground hover:bg-info/15";
  }

  return "border-border text-foreground hover:bg-muted/40";
}

function formatSearchPoolHint(
  voiceprintCount: number,
  contactCount: number
): string | null {
  const parts: string[] = [];

  if (voiceprintCount > 0) {
    parts.push(
      `${voiceprintCount} ${voiceprintCount === 1 ? "voiceprint" : "voiceprints"}`
    );
  }

  if (contactCount > 0) {
    parts.push(
      `${contactCount} ${contactCount === 1 ? "contact" : "contacts"}`
    );
  }

  if (parts.length === 0) {
    return null;
  }

  return `Type to search ${parts.join(" and ")} by name, company, or email.`;
}

function PeopleRows({
  label,
  items,
  activeKey,
  saving,
  registerRef,
  onSelect,
}: {
  label: string;
  items: KeyedSuggestion[];
  activeKey: string | null;
  saving: boolean;
  registerRef: RegisterOptionRef;
  onSelect: (item: SpeakerSuggestion) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="max-h-44 min-w-0 divide-y overflow-x-hidden overflow-y-auto rounded-md border">
        {items.map(({ key: optionKey, item }) => {
          const isActive = activeKey === optionKey;
          const showYou = item.isMe && item.name.trim().toLowerCase() !== "me";

          const rowTone = isActive
            ? "bg-info/15 font-medium text-foreground"
            : item.isMe
              ? "bg-info/5 text-foreground hover:bg-info/10"
              : "text-foreground hover:bg-muted/40";

          return (
            <button
              type="button"
              key={optionKey}
              ref={(el) => registerRef(optionKey, el)}
              disabled={saving}
              data-active={isActive ? "true" : undefined}
              onClick={() => onSelect(item)}
              title={item.subtitle ?? item.name}
              className={`flex w-full min-w-0 items-center justify-between gap-2 overflow-hidden px-2.5 py-1.5 text-left text-xs transition-colors ${rowTone}`}
            >
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{item.name}</span>
                  {showYou && (
                    <span className="shrink-0 rounded bg-info/15 px-1 py-px text-xs font-medium text-info">
                      You
                    </span>
                  )}
                </span>
                {item.subtitle && (
                  <span className="block truncate text-xs font-normal text-muted-foreground">
                    {item.subtitle}
                  </span>
                )}
              </span>
              {item.badge && (
                <span className="shrink-0 rounded bg-info/15 px-1.5 py-0.5 text-xs font-medium text-info">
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

function SuggestionChips({
  label,
  items,
  activeKey,
  saving,
  registerRef,
  onSelect,
}: {
  label: string;
  items: KeyedSuggestion[];
  activeKey: string | null;
  saving: boolean;
  registerRef: RegisterOptionRef;
  onSelect: (item: SpeakerSuggestion) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex max-h-40 min-w-0 flex-wrap gap-1.5 overflow-x-hidden overflow-y-auto py-0.5">
        {items.map(({ key: optionKey, item }) => {
          const isActive = activeKey === optionKey;
          const showYou = item.isMe && item.name.trim().toLowerCase() !== "me";

          return (
            <button
              type="button"
              key={optionKey}
              ref={(el) => registerRef(optionKey, el)}
              disabled={saving}
              data-active={isActive ? "true" : undefined}
              onClick={() => onSelect(item)}
              title={item.subtitle ?? `Merge with ${item.name}`}
              className={`inline-flex max-w-full items-center rounded-full border px-2.5 py-0.5 text-xs transition-colors ${chipClassName(item, isActive)}`}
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

function SuggestionRows({
  label,
  items,
  activeKey,
  showCount = true,
  saving,
  registerRef,
  onSelect,
}: {
  label: string;
  items: KeyedSuggestion[];
  activeKey: string | null;
  showCount?: boolean;
  saving: boolean;
  registerRef: RegisterOptionRef;
  onSelect: (item: SpeakerSuggestion) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        {showCount && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {items.length}
          </span>
        )}
      </div>
      <div className="max-h-44 min-w-0 divide-y overflow-x-hidden overflow-y-auto rounded-md border">
        {items.map(({ key: optionKey, item }) => {
          const isActive = activeKey === optionKey;

          return (
            <button
              type="button"
              key={optionKey}
              ref={(el) => registerRef(optionKey, el)}
              disabled={saving}
              data-active={isActive ? "true" : undefined}
              onClick={() => onSelect(item)}
              title={item.subtitle ?? item.name}
              className={`flex w-full min-w-0 items-center justify-between gap-2 overflow-hidden px-2.5 py-1.5 text-left text-xs transition-colors ${
                isActive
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

/**
 * Contact metadata is attached ONLY when the user explicitly clicked or
 * keyboard-selected a suggestion item whose display name matches the target.
 * Typing or editing a plain name and pressing Enter never auto-matches metadata.
 */
function resolveContactForTarget(
  target: string,
  explicitContact: SpeakerContactMetadata | null
): SpeakerContactMetadata | null {
  if (!explicitContact) {
    return null;
  }

  return explicitContact.display_name.trim() === target.trim()
    ? explicitContact
    : null;
}

/** Rename one speaker across this meeting's transcript; picking an existing name merges them. */
export function SpeakerRenameDialog({
  speaker,
  themLabel,
  suggestions,
  loadingDirectory = false,
  onQueryChange,
  onClose,
  onRename,
  onAttachContact,
}: SpeakerRenameDialogProps) {
  const [name, setName] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const inFlightRef = useRef(false);
  const themLabelRef = useRef(themLabel);
  themLabelRef.current = themLabel;

  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const registerOptionRef: RegisterOptionRef = (optionKey, el) => {
    if (el) {
      optionRefs.current.set(optionKey, el);
    } else {
      optionRefs.current.delete(optionKey);
    }
  };

  useEffect(() => {
    inFlightRef.current = false;

    if (!speaker) {
      setName("");
      setActiveKey(null);

      return;
    }

    const generic = isGenericSpeakerLabel(speaker, themLabelRef.current);
    setName(generic ? "" : speaker);
    setActiveKey(null);

    const frame = requestAnimationFrame(() => {
      if (generic) {
        inputRef.current?.focus();
      } else {
        inputRef.current?.select();
      }
    });

    return () => cancelAnimationFrame(frame);
  }, [speaker]);

  const filtered = useMemo(
    () => filterSpeakerSuggestions(suggestions, name, speaker),
    [suggestions, name, speaker]
  );

  const trimmed = name.trim();
  const currentNorm = (speaker ?? "").trim().toLowerCase();

  const isFiltering =
    trimmed.length > 0 && trimmed.toLowerCase() !== currentNorm;

  const effectiveQuery = !speaker || !isFiltering ? "" : trimmed;

  useEffect(() => {
    onQueryChange?.(effectiveQuery);
  }, [effectiveQuery, onQueryChange]);

  const layout = useMemo<PickerLayout>(() => {
    const nextKey = createKeyAllocator();

    const keyGroup = (
      kind: SuggestionOptionKind,
      items: SpeakerSuggestion[]
    ): KeyedSuggestion[] =>
      items.map((item) => ({
        item,
        key: nextKey(buildSuggestionBaseKey(kind, item)),
      }));

    if (!isFiltering) {
      const people = keyGroup("person", filtered.people);
      const related = keyGroup("related", filtered.related);
      const transcript = keyGroup("transcript", filtered.transcript);

      const visibleOptions: SelectableOption[] = [
        ...people.map(({ key, item }) => ({
          contact: item.contact ?? null,
          key,
          name: item.name,
        })),
        ...related.map(({ key, item }) => ({
          contact: item.contact ?? null,
          key,
          name: item.name,
        })),
        ...transcript.map(({ key, item }) => ({
          contact: null,
          key,
          name: item.name,
        })),
      ];

      return {
        contacts: [],
        customActionKey: null,
        people,
        related,
        showCustomAction: false,
        transcript,
        visibleOptions,
        voiceprints: [],
      };
    }

    const people = keyGroup("person", filtered.people);
    const transcript = keyGroup("transcript", filtered.transcript);
    const voiceprints = keyGroup("vp", filtered.voiceprints);
    const contacts = keyGroup("contact", filtered.contacts);

    const visibleOptions: SelectableOption[] = [
      ...people.map(({ key, item }) => ({
        contact: item.contact ?? null,
        key,
        name: item.name,
      })),
      ...transcript.map(({ key, item }) => ({
        contact: null,
        key,
        name: item.name,
      })),
      ...voiceprints.map(({ key, item }) => ({
        contact: item.contact ?? null,
        key,
        name: item.name,
      })),
      ...contacts.map(({ key, item }) => ({
        contact: item.contact ?? null,
        key,
        name: item.name,
      })),
    ];

    const hasExactVisibleMatch = visibleOptions.some(
      (option) => option.name.trim() === trimmed
    );

    const showCustomAction =
      trimmed.length > 0 && trimmed !== speaker && !hasExactVisibleMatch;

    const customActionKey = showCustomAction
      ? nextKey(`custom:${trimmed}`)
      : null;

    if (customActionKey) {
      visibleOptions.push({
        contact: null,
        key: customActionKey,
        name: trimmed,
      });
    }

    return {
      contacts,
      customActionKey,
      people,
      related: [],
      showCustomAction,
      transcript,
      visibleOptions,
      voiceprints,
    };
  }, [filtered, isFiltering, speaker, trimmed]);

  const activeOption = activeKey
    ? (layout.visibleOptions.find((option) => option.key === activeKey) ?? null)
    : null;

  const activeIndex = activeOption
    ? layout.visibleOptions.indexOf(activeOption)
    : -1;

  const resolvedActiveKey = activeOption ? activeOption.key : null;

  useEffect(() => {
    if (activeKey !== null && activeOption === null) {
      setActiveKey(null);
    }
  }, [activeKey, activeOption]);

  useEffect(() => {
    if (activeIndex >= 0 && resolvedActiveKey) {
      optionRefs.current.get(resolvedActiveKey)?.scrollIntoView?.({
        block: "nearest",
      });
    }
  }, [activeIndex, resolvedActiveKey]);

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
    explicitContact: SpeakerContactMetadata | null
  ) => {
    const target = to.trim();

    if (
      !speaker ||
      !target ||
      target === speaker ||
      saving ||
      inFlightRef.current
    ) {
      return;
    }

    inFlightRef.current = true;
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
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  const handleSelectItem = (item: SpeakerSuggestion) => {
    void submit(item.name, item.contact ?? null);
  };

  const handleSelectTranscriptItem = (item: SpeakerSuggestion) => {
    void submit(item.name, null);
  };

  const submitCurrentOrActive = () => {
    if (activeOption !== null && activeOption.key === activeKey) {
      void submit(activeOption.name, activeOption.contact);
    } else {
      void submit(name, null);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      e.nativeEvent?.isComposing ||
      e.key === "Process" ||
      e.keyCode === 229 ||
      e.nativeEvent?.keyCode === 229
    ) {
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();

      if (layout.visibleOptions.length > 0) {
        setActiveKey((prevKey) => {
          const prevIdx = prevKey
            ? layout.visibleOptions.findIndex((o) => o.key === prevKey)
            : -1;

          const nextIdx =
            prevIdx < 0 ? 0 : (prevIdx + 1) % layout.visibleOptions.length;

          return layout.visibleOptions[nextIdx]?.key ?? null;
        });
      }

      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();

      if (layout.visibleOptions.length > 0) {
        setActiveKey((prevKey) => {
          const prevIdx = prevKey
            ? layout.visibleOptions.findIndex((o) => o.key === prevKey)
            : -1;

          const prevTarget =
            prevIdx <= 0 ? layout.visibleOptions.length - 1 : prevIdx - 1;

          return layout.visibleOptions[prevTarget]?.key ?? null;
        });
      }

      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      submitCurrentOrActive();
    }
  };

  const peopleHeading = suggestions.people.some(
    (item) => !item.isMe && !item.badge
  )
    ? "On this call"
    : "Quick picks";

  const searchPoolHint = formatSearchPoolHint(
    suggestions.voiceprints.length,
    suggestions.contacts.length
  );

  return (
    <Dialog
      open={speaker !== null}
      onOpenChange={(open) => {
        if (!open && !saving && !inFlightRef.current) {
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
          <DialogDescription className="min-w-0 break-words">
            Every line by{" "}
            {speaker ? (
              <SpeakerChip
                speaker={speaker}
                className="max-w-full truncate align-bottom"
              />
            ) : null}{" "}
            in this meeting gets the new name.
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            submitCurrentOrActive();
          }}
        >
          <div className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-transparent px-2.5 shadow-xs transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/50 dark:bg-input/30">
            <Search
              aria-hidden="true"
              className="pointer-events-none h-3.5 w-3.5 shrink-0 text-muted-foreground"
            />
            <input
              ref={inputRef}
              autoFocus
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setActiveKey(null);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder="Search people, company, or type a name..."
              aria-label="Speaker name"
              className="h-full min-w-0 flex-1 bg-transparent text-base outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
            />
            {name.length > 0 && !saving && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setName("");
                  setActiveKey(null);
                  inputRef.current?.focus();
                }}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="max-h-[55vh] min-w-0 space-y-3 overflow-x-hidden overflow-y-auto pr-1">
            {isFiltering ? (
              <>
                <PeopleRows
                  label={peopleHeading}
                  items={layout.people}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectItem}
                />
                <SuggestionChips
                  label="Merge with speaker"
                  items={layout.transcript}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectTranscriptItem}
                />
                <SuggestionRows
                  label="Voiceprints"
                  items={layout.voiceprints}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectItem}
                />
                <SuggestionRows
                  label="Contacts"
                  items={layout.contacts}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectItem}
                />
                {loadingDirectory && (
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Searching speakers and contacts...
                  </p>
                )}
                {layout.showCustomAction && layout.customActionKey && (
                  <button
                    type="button"
                    key={layout.customActionKey}
                    ref={(el) => {
                      if (layout.customActionKey) {
                        registerOptionRef(layout.customActionKey, el);
                      }
                    }}
                    disabled={saving}
                    data-active={
                      resolvedActiveKey === layout.customActionKey
                        ? "true"
                        : undefined
                    }
                    onClick={() => void submit(trimmed, null)}
                    className={`flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                      resolvedActiveKey === layout.customActionKey
                        ? "border-info bg-info/15 font-medium text-foreground"
                        : "border-border text-foreground hover:bg-muted/40"
                    }`}
                  >
                    <UserPen className="h-3.5 w-3.5 shrink-0 text-info" />
                    <span className="min-w-0 flex-1 truncate">
                      {`Rename to "${trimmed}"`}
                    </span>
                  </button>
                )}
              </>
            ) : (
              <>
                <PeopleRows
                  label={peopleHeading}
                  items={layout.people}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectItem}
                />
                <SuggestionRows
                  label="Related to this meeting"
                  items={layout.related}
                  activeKey={resolvedActiveKey}
                  showCount={false}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectItem}
                />
                <SuggestionChips
                  label="Merge with speaker"
                  items={layout.transcript}
                  activeKey={resolvedActiveKey}
                  saving={saving}
                  registerRef={registerOptionRef}
                  onSelect={handleSelectTranscriptItem}
                />
                {loadingDirectory && (
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Loading speakers and contacts...
                  </p>
                )}
                {searchPoolHint && (
                  <p className="text-xs text-muted-foreground">
                    {searchPoolHint}
                  </p>
                )}
              </>
            )}
          </div>
          <DialogFooter className="min-w-0 sm:items-center sm:justify-between">
            <p className="hidden text-xs text-muted-foreground sm:block">
              Up/Down to pick, Enter to rename
            </p>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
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
                disabled={saving || !trimmed || trimmed === speaker}
              >
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Rename
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
