"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CALL_OUTCOME_LABELS,
  callAttemptStatusLabel,
  callContactButtonLabel,
  formatPhoenixDateTime,
} from "@/lib/recording-context";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { CallContact } from "@/types/voice";

type Attempt = Awaited<ReturnType<typeof voiceService.callAttempts>>[number];

export function CallAttempts({
  taskKey,
  contacts,
  disabled,
  onCall,
  activeRecordingMeetingId = null,
  isRecordingActive = false,
}: {
  taskKey: string;
  contacts: CallContact[];
  disabled: boolean;
  onCall: (contact: CallContact) => void;
  activeRecordingMeetingId?: string | null;
  isRecordingActive?: boolean;
}) {
  const [rows, setRows] = useState<Attempt[]>([]);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState("");
  const edits = useRef(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const revision = edits.current;
        const next = await voiceService.callAttempts(taskKey);

        if (active && edits.current === revision) {
          setRows(next);
          setError("");
        }
      } catch (error_) {
        if (active) {
          setError(errorMessage(error_));
        }
      } finally {
        if (active) {
          timer = setTimeout(() => void refresh(), 4000);
        }
      }
    }

    void refresh();

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [taskKey]);

  async function save(row: Attempt, value: string) {
    try {
      await voiceService.setCallOutcome(row.meeting_id, value);
      edits.current++;
      setRows(await voiceService.callAttempts(taskKey));
      setEditing("");
      setError("");
    } catch (error_) {
      setError(errorMessage(error_));
    }
  }

  function attempt(row: Attempt) {
    const { isLiveRecording, label } = callAttemptStatusLabel(
      row,
      activeRecordingMeetingId
    );

    return (
      <div
        key={row.meeting_id}
        className="flex flex-wrap items-center gap-2 text-sm"
      >
        <time className="tabular-nums">
          {row.created_at && formatPhoenixDateTime(row.created_at)}
        </time>
        {isLiveRecording ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 animate-pulse rounded-full bg-destructive"
            />
            {label}
          </span>
        ) : (
          <span>{label}</span>
        )}
        {row.editable &&
          (editing === row.meeting_id ? (
            <Select
              onValueChange={(value) => {
                if (value === "cancel") {
                  setEditing("");
                } else {
                  void save(row, value);
                }
              }}
            >
              <SelectTrigger aria-label="Correct outcome" className="h-8 w-48">
                <SelectValue placeholder="Select outcome" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="cancel">Cancel</SelectItem>
                <SelectItem value="automatic">Use automatic result</SelectItem>
                {Object.entries(CALL_OUTCOME_LABELS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {v}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setEditing(row.meeting_id)}
            >
              Edit outcome
            </Button>
          ))}
      </div>
    );
  }

  return (
    <section aria-label="Call contacts" className="divide-y">
      {contacts.map((c) => (
        <div key={c.number} className="space-y-1 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <strong>{c.name}</strong>
              <div className="text-sm text-muted-foreground tabular-nums">
                {c.number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3")}
              </div>
            </div>
            <Button
              className="h-auto min-h-9 shrink-0 whitespace-normal"
              disabled={disabled}
              onClick={() => onCall(c)}
            >
              {callContactButtonLabel(c.name, isRecordingActive)}
            </Button>
          </div>
          {rows.filter((r) => r.number === c.number).map(attempt)}
        </div>
      ))}
      {rows
        .filter((r) => !contacts.some((c) => c.number === r.number))
        .map((r) => (
          <div key={r.meeting_id} className="space-y-1 py-3">
            <div className="text-sm font-medium">
              {r.name ?? "Previous attempt"}
              {r.number && (
                <span className="ml-2 text-muted-foreground tabular-nums">
                  {r.number}
                </span>
              )}
            </div>
            {attempt(r)}
          </div>
        ))}
      {error && (
        <p role="alert" className="py-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
