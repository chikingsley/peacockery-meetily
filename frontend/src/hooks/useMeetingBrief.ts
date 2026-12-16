"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { errorMessage, voiceService } from "@/services/voiceService";

const WORKSPACE_CHANGED_EVENT = "meetily-workspace-changed";

export type CallAttemptRow = Awaited<
  ReturnType<typeof voiceService.callAttempts>
>[number];

export interface BriefSplit {
  body: string;
  sources: string[];
}

export type BriefBlock =
  | { type: "heading"; text: string }
  | { type: "list"; items: string[] }
  | { type: "paragraph"; text: string };

/** Keep agent source URLs in the saved brief and out of the editable notes. */
export function splitBrief(notes: string): BriefSplit {
  const sources: string[] = [];

  const body = notes
    .split("\n")
    .filter((line) => {
      if (/^\s*(?:[^:\n]+:\s*)?https?:\/\/\S+\s*$/i.test(line)) {
        sources.push(line);

        return false;
      }

      return true;
    })
    .join("\n")
    .trimEnd();

  return { body, sources };
}

export function briefSectionTitle(itemKey: string): string {
  return itemKey.startsWith("task:") ? "Call prep" : "Meeting prep";
}

const BULLET_RE = /^\s*[-*•]\s+(.*)$/;
const HEADING_PREFIX_RE = /^#{1,3}\s+(.+)$/;
const SHORT_LABEL_RE = /^([A-Za-z0-9][^:\n]{1,46}):\s*$/;

const INLINE_LABEL_RE =
  /^(Objective|Purpose|Script(?:\s+[A-Z][^:\n]{0,36})?|Context|Contacts|Fallbacks|Key context(?:\s*&\s*fallbacks)?|Contacts\s*&\s*(?:fallbacks|next step)|Capture):\s+(.+)$/i;

/** Parse plain-text prep notes into lightweight structured blocks for read-first display. */
export function parseBriefBlocks(body: string): BriefBlock[] {
  const blocks: BriefBlock[] = [];
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  let paragraph: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ text: paragraph.join("\n"), type: "paragraph" });
      paragraph = [];
    }
  };

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ items: listItems, type: "list" });
      listItems = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const bulletMatch = BULLET_RE.exec(rawLine);

    if (bulletMatch) {
      flushParagraph();
      listItems.push(bulletMatch[1].trim());
      continue;
    }

    const headingMatch = HEADING_PREFIX_RE.exec(trimmed);

    if (headingMatch) {
      flushParagraph();
      flushList();
      blocks.push({ text: headingMatch[1].trim(), type: "heading" });
      continue;
    }

    const shortLabelMatch = SHORT_LABEL_RE.exec(trimmed);

    if (shortLabelMatch && !trimmed.includes("http")) {
      flushParagraph();
      flushList();
      blocks.push({ text: shortLabelMatch[1].trim(), type: "heading" });
      continue;
    }

    const inlineLabelMatch = INLINE_LABEL_RE.exec(trimmed);

    if (inlineLabelMatch) {
      flushParagraph();
      flushList();
      blocks.push({ text: inlineLabelMatch[1].trim(), type: "heading" });
      paragraph.push(inlineLabelMatch[2].trim());
      continue;
    }

    flushList();
    paragraph.push(rawLine);
  }

  flushParagraph();
  flushList();

  return blocks;
}

export interface UseMeetingBriefResult {
  itemKey: string | null;
  loaded: boolean;
  saved: { notes: string; version: number } | null;
  body: string;
  hasContent: boolean;
  attempts: CallAttemptRow[];
  error: string;
  saving: boolean;
  pendingPush: boolean;
  conflictNotes: string | null;
  conflictVersion: number | null;
  save: (nextBody: string) => Promise<boolean>;
  resolveConflict: (choice: "keep_local" | "use_remote") => Promise<boolean>;
}

export function useMeetingBrief(
  itemKey: string | null,
  options: { showAttempts?: boolean } = {}
): UseMeetingBriefResult {
  const showAttempts = options.showAttempts ?? true;

  const [saved, setSaved] = useState<{
    key: string;
    notes: string;
    version: number;
    pendingPush: boolean;
    conflictNotes: string | null;
    conflictVersion: number | null;
  } | null>(null);

  const [attemptsState, setAttemptsState] = useState<{
    key: string;
    rows: CallAttemptRow[];
  }>({ key: "", rows: [] });

  const [errorState, setErrorState] = useState<{
    key: string;
    message: string;
  }>({ key: "", message: "" });

  const [saving, setSaving] = useState(false);
  const [workspaceTick, setWorkspaceTick] = useState(0);
  const contextGenRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const onWorkspaceChanged = () => {
      contextGenRef.current += 1;
      setSaved(null);
      setErrorState({ key: "", message: "" });
      setSaving(false);
      setWorkspaceTick((tick) => tick + 1);
    };

    window.addEventListener(WORKSPACE_CHANGED_EVENT, onWorkspaceChanged);

    return () => {
      window.removeEventListener(WORKSPACE_CHANGED_EVENT, onWorkspaceChanged);
    };
  }, []);

  useEffect(() => {
    contextGenRef.current += 1;
    setSaving(false);

    if (!itemKey) {
      return () => {
        contextGenRef.current += 1;
      };
    }

    let active = true;

    if (showAttempts) {
      void voiceService
        .callAttempts(itemKey)
        .then((rows) => {
          if (active) {
            setAttemptsState({ key: itemKey, rows });
          }
        })
        .catch((error_) => {
          if (active) {
            setErrorState({ key: itemKey, message: errorMessage(error_) });
          }
        });
    }

    void voiceService
      .meetingBrief(itemKey)
      .then((value) => {
        if (active) {
          setSaved({
            conflictNotes: value.conflict_notes ?? null,
            conflictVersion: value.conflict_version ?? null,
            key: itemKey,
            notes: value.notes,
            pendingPush: Boolean(value.pending_push),
            version: value.version,
          });
          setErrorState({ key: itemKey, message: "" });
        }
      })
      .catch((error_) => {
        if (active) {
          setErrorState({ key: itemKey, message: errorMessage(error_) });
        }
      });

    return () => {
      active = false;
      contextGenRef.current += 1;
    };
  }, [itemKey, showAttempts, workspaceTick]);

  const currentSaved = itemKey && saved?.key === itemKey ? saved : null;
  const body = currentSaved ? splitBrief(currentSaved.notes).body : "";

  const attempts =
    itemKey && attemptsState.key === itemKey ? attemptsState.rows : [];

  const error = itemKey && errorState.key === itemKey ? errorState.message : "";

  const save = useCallback(
    async (nextBody: string): Promise<boolean> => {
      if (!itemKey || !currentSaved || saving) {
        return false;
      }

      const gen = contextGenRef.current;
      setSaving(true);

      try {
        const combined = [
          nextBody.trimEnd(),
          ...splitBrief(currentSaved.notes).sources,
        ]
          .filter(Boolean)
          .join("\n\n");

        const next = await voiceService.saveMeetingBrief(
          itemKey,
          combined,
          currentSaved.version
        );

        if (gen !== contextGenRef.current) {
          return false;
        }

        setSaved({
          conflictNotes: next.conflict_notes ?? null,
          conflictVersion: next.conflict_version ?? null,
          key: itemKey,
          notes: next.notes,
          pendingPush: Boolean(next.pending_push),
          version: next.version,
        });
        setErrorState({ key: itemKey, message: "" });
        toast.success("Prep saved");

        return true;
      } catch (error_) {
        if (gen !== contextGenRef.current) {
          return false;
        }

        setErrorState({ key: itemKey, message: errorMessage(error_) });

        return false;
      } finally {
        if (gen === contextGenRef.current) {
          setSaving(false);
        }
      }
    },
    [currentSaved, itemKey, saving]
  );

  const resolveConflict = useCallback(
    async (choice: "keep_local" | "use_remote"): Promise<boolean> => {
      if (!itemKey || saving) {
        return false;
      }

      const gen = contextGenRef.current;
      setSaving(true);

      try {
        const next = await voiceService.resolveBriefConflict(itemKey, choice);

        if (gen !== contextGenRef.current) {
          return false;
        }

        setSaved({
          conflictNotes: next.conflict_notes ?? null,
          conflictVersion: next.conflict_version ?? null,
          key: itemKey,
          notes: next.notes,
          pendingPush: Boolean(next.pending_push),
          version: next.version,
        });
        setErrorState({ key: itemKey, message: "" });
        toast.success(
          choice === "use_remote"
            ? "Loaded server prep version"
            : "Queued your local prep edits to sync"
        );

        return true;
      } catch (error_) {
        if (gen !== contextGenRef.current) {
          return false;
        }

        setErrorState({ key: itemKey, message: errorMessage(error_) });

        return false;
      } finally {
        if (gen === contextGenRef.current) {
          setSaving(false);
        }
      }
    },
    [itemKey, saving]
  );

  return {
    attempts,
    body,
    conflictNotes: currentSaved?.conflictNotes ?? null,
    conflictVersion: currentSaved?.conflictVersion ?? null,
    error,
    hasContent: body.trim().length > 0,
    itemKey,
    loaded: Boolean(currentSaved),
    pendingPush: currentSaved?.pendingPush ?? false,
    resolveConflict,
    save,
    saved: currentSaved
      ? { notes: currentSaved.notes, version: currentSaved.version }
      : null,
    saving,
  };
}
