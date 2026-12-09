"use client";

import { Loader2, UserPen } from "lucide-react";
import { useEffect, useRef, useState } from "react";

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
import type {
  SpeakerSuggestion,
  SpeakerSuggestionGroups,
} from "@/lib/speaker-suggestions";

interface SpeakerRenameDialogProps {
  /** Speaker being renamed; null closes the dialog. */
  speaker: string | null;
  /** Categorized quick-pick names (people in the meeting + other transcript speakers). */
  suggestions: SpeakerSuggestionGroups;
  onClose: () => void;
  onRename: (from: string, to: string) => Promise<void>;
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
  onPick: (value: string) => void;
  onCommit: (value: string) => void;
}) {
  if (items.length === 0) {
    return null;
  }

  const normalizedSelected = selectedName.trim().toLowerCase();

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto py-0.5">
        {items.map((item) => {
          const isSelected =
            normalizedSelected === item.name.trim().toLowerCase();

          const showYou = item.isMe && item.name.trim().toLowerCase() !== "me";

          return (
            <button
              type="button"
              key={item.name}
              disabled={saving}
              onClick={() => onPick(item.name)}
              onDoubleClick={() => onCommit(item.name)}
              title="Click to prefill, double-click to apply"
              className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${chipClassName(item, isSelected)}`}
            >
              <span>{item.name}</span>
              {showYou && <span className="ml-1 text-xs opacity-70">You</span>}
              {item.badge && (
                <span className="ml-1.5 rounded bg-info/15 px-1 py-px text-xs font-medium text-info">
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
  onClose,
  onRename,
}: SpeakerRenameDialogProps) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!speaker) {
      return;
    }

    setName(speaker);
    const frame = requestAnimationFrame(() => inputRef.current?.select());

    return () => cancelAnimationFrame(frame);
  }, [speaker]);

  const submit = async (to: string) => {
    const target = to.trim();

    if (!speaker || !target || target === speaker || saving) {
      return;
    }

    setSaving(true);

    try {
      await onRename(speaker, target);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const peopleHeading = suggestions.people.some((item) => !item.isMe)
    ? "People in this meeting"
    : "Quick picks";

  return (
    <Dialog
      open={speaker !== null}
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-[440px]">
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
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(name);
          }}
        >
          <Input
            ref={inputRef}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Speaker name"
          />
          <SuggestionChips
            label={peopleHeading}
            items={suggestions.people}
            selectedName={name}
            saving={saving}
            onPick={(value) => {
              setName(value);
              inputRef.current?.focus();
            }}
            onCommit={(value) => void submit(value)}
          />
          <SuggestionChips
            label="Merge with speaker"
            items={suggestions.transcript}
            selectedName={name}
            saving={saving}
            onPick={(value) => {
              setName(value);
              inputRef.current?.focus();
            }}
            onCommit={(value) => void submit(value)}
          />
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
