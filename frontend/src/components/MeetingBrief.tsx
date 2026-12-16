"use client";

import { Pencil, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  briefSectionTitle,
  parseBriefBlocks,
  useMeetingBrief,
} from "@/hooks/useMeetingBrief";
import type { UseMeetingBriefResult } from "@/hooks/useMeetingBrief";
import { formatCallOutcome, formatPhoenixDate } from "@/lib/recording-context";

/**
 * Read-first preparation notes keyed by calendar occurrence or CRM call task.
 * Renders clean typography by default; Edit (or double-click) opens an auto-growing editor.
 */
export function MeetingBrief({
  itemKey,
  brief: externalBrief,
  label,
  variant = "card",
  showAttempts = true,
  showHeader = true,
  editing: controlledEditing,
  onEditingChange,
}: {
  itemKey: string;
  brief?: UseMeetingBriefResult;
  label?: string;
  variant?: "card" | "pane";
  showAttempts?: boolean;
  showHeader?: boolean;
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
}) {
  const internalBrief = useMeetingBrief(externalBrief ? null : itemKey, {
    showAttempts,
  });

  const brief = externalBrief ?? internalBrief;
  const heading = label ?? briefSectionTitle(itemKey);

  const addLabel = itemKey.startsWith("task:")
    ? "Add call prep"
    : "Add meeting prep";

  const [localEditing, setLocalEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const isEditing = controlledEditing ?? localEditing;

  const setEditing = (next: boolean) => {
    if (onEditingChange) {
      onEditingChange(next);
    } else {
      setLocalEditing(next);
    }
  };

  useEffect(() => {
    if (isEditing) {
      setDraft(brief.body);
      textareaRef.current?.focus();
    }
  }, [isEditing, brief.body]);

  const blocks = useMemo(() => parseBriefBlocks(brief.body), [brief.body]);
  const isDirty = draft.trimEnd() !== brief.body.trimEnd();

  async function handleSave() {
    if (!isDirty || brief.saving) {
      return;
    }

    const ok = await brief.save(draft);

    if (ok) {
      setEditing(false);
    }
  }

  function handleCancel() {
    setDraft(brief.body);
    setEditing(false);
    globalThis.requestAnimationFrame?.(() => {
      editButtonRef.current?.focus();
    });
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void handleSave();
    } else if (event.key === "Escape") {
      event.preventDefault();
      handleCancel();
    }
  }

  const containerClass =
    variant === "card"
      ? "space-y-3 rounded-lg border border-border/70 bg-muted/20 p-4"
      : "space-y-3";

  return (
    <section aria-label={heading} className={containerClass}>
      {showHeader && (
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {heading}
          </h3>
          {brief.loaded && !isEditing && brief.hasContent && (
            <Button
              ref={editButtonRef}
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setEditing(true)}
            >
              <Pencil className="size-3" />
              Edit
            </Button>
          )}
        </div>
      )}

      {isEditing ? (
        <div className="space-y-2.5">
          <Textarea
            ref={textareaRef}
            id={`meeting-brief-${itemKey}`}
            aria-label={heading}
            value={draft}
            disabled={!brief.loaded || brief.saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            className="field-sizing-content max-h-[60vh] min-h-36 resize-y"
            placeholder="Purpose, script, part numbers, contacts, and open questions"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              Ctrl+Enter to save · Esc to cancel
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={brief.saving}
                onClick={handleCancel}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={!isDirty || brief.saving}
                onClick={() => void handleSave()}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      ) : brief.loaded ? (
        brief.hasContent ? (
          <div
            className="space-y-2.5"
            onDoubleClick={() => setEditing(true)}
            title="Double-click to edit prep"
          >
            {blocks.map((block, index) => {
              if (block.type === "heading") {
                return (
                  <h4
                    key={`h-${index}-${block.text}`}
                    className="pt-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase first:pt-0"
                  >
                    {block.text}
                  </h4>
                );
              }

              if (block.type === "list") {
                return (
                  <ul
                    key={`l-${index}`}
                    className="list-disc space-y-1.5 pl-4 text-sm leading-relaxed text-foreground tabular-nums marker:text-muted-foreground/60"
                  >
                    {block.items.map((entry, itemIndex) => (
                      <li key={`li-${index}-${itemIndex}`}>{entry}</li>
                    ))}
                  </ul>
                );
              }

              return (
                <p
                  key={`p-${index}`}
                  className="max-w-[65ch] text-sm leading-relaxed whitespace-pre-wrap text-foreground tabular-nums"
                >
                  {block.text}
                </p>
              );
            })}
          </div>
        ) : (
          <button
            ref={editButtonRef}
            type="button"
            onClick={() => setEditing(true)}
            className="flex w-full items-center gap-2 rounded-md border border-dashed border-border/80 px-3 py-2.5 text-left text-sm text-muted-foreground transition-colors hover:border-border hover:bg-background/60 hover:text-foreground"
          >
            <Plus className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-foreground/90">
                {addLabel}
              </span>
              <span className="block text-xs text-muted-foreground">
                Purpose, script, part numbers, open questions
              </span>
            </span>
          </button>
        )
      ) : (
        <p className="text-xs text-muted-foreground">Loading prep…</p>
      )}

      {showAttempts && brief.attempts.length > 0 && (
        <div className="space-y-1 border-t border-border/60 pt-3">
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Previous attempts
          </h4>
          {brief.attempts.map((attempt) => (
            <p
              key={attempt.meeting_id}
              className="text-xs text-muted-foreground tabular-nums"
            >
              {formatPhoenixDate(attempt.created_at)} ·{" "}
              {attempt.manual_outcome
                ? formatCallOutcome(attempt.manual_outcome)
                : attempt.outcomes.length > 0
                  ? attempt.outcomes
                      .map((o) => formatCallOutcome(o.kind))
                      .join(", ")
                  : "Recorded call"}
            </p>
          ))}
        </div>
      )}

      {brief.conflictNotes !== null && (
        <div
          role="alert"
          className="space-y-2 rounded-md border border-warning/60 bg-warning/10 p-3 text-xs"
        >
          <p className="font-medium text-foreground">
            Sync conflict: a newer server version (v
            {brief.conflictVersion ?? "?"}) exists. Your local edits were
            preserved.
          </p>
          <pre className="max-h-28 overflow-y-auto rounded bg-background/80 p-2 whitespace-pre-wrap text-muted-foreground">
            {brief.conflictNotes}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={brief.saving}
              onClick={() => void brief.resolveConflict("keep_local")}
            >
              Keep local &amp; push
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={brief.saving}
              onClick={() => void brief.resolveConflict("use_remote")}
            >
              Use server version
            </Button>
          </div>
        </div>
      )}

      {brief.error && (
        <p role="alert" className="text-sm text-destructive">
          {brief.error}
        </p>
      )}
    </section>
  );
}
