import { Check, CheckCircle2, RotateCcw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { phoenixDateTimeToIso } from "@/lib/recording-context";
import { errorMessage, voiceService } from "@/services/voiceService";

export function CallTaskActions({
  id,
  completed = false,
  pendingStatus = null,
  onChanged,
}: {
  id: string;
  completed?: boolean;
  pendingStatus?: string | null;
  onChanged?: () => void;
}) {
  const dueInputId = useId();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState("");
  const prevStatusRef = useRef("");
  const onChangedRef = useRef(onChanged);

  onChangedRef.current = onChanged;

  useEffect(() => {
    let alive = true;

    async function poll() {
      try {
        const value = await voiceService.callChangeStatus(id);

        if (!alive) {
          return;
        }

        const next = value ?? "";

        if (
          prevStatusRef.current === "Queued for Trello" &&
          next !== "Queued for Trello"
        ) {
          onChangedRef.current?.();
        }

        prevStatusRef.current = next;
        setStatus(next);
      } catch (error) {
        if (alive) {
          setStatus(errorMessage(error));
        }
      }
    }

    void poll();
    const timer = setInterval(() => void poll(), 4000);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  async function save(due: string | null, reopen = false) {
    setBusy(true);

    try {
      await voiceService.changeCallTask(id, due, reopen);

      const nextStatus = reopen && pendingStatus ? "" : "Queued for Trello";

      prevStatusRef.current = nextStatus;
      setStatus(nextStatus);
      setEditing(false);

      if (reopen) {
        toast.success("Moved back to Calls");
      } else if (due === null) {
        toast.success("Moved to Completed");
      } else {
        toast.success("Rescheduled");
      }

      onChanged?.();
    } catch (error) {
      setStatus(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (completed) {
    const showError =
      status && status !== "Queued for Trello" && status !== "Saved";

    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-sm font-medium">
            <CheckCircle2 className="size-4 text-success" />
            {pendingStatus ? "Completed · Syncing to Trello" : "Completed"}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto"
            disabled={busy}
            onClick={() => void save(null, true)}
          >
            <RotateCcw className="size-3.5" />
            {pendingStatus ? "Undo" : "Reopen"}
          </Button>
        </div>
        {showError && (
          <p role="status" className="text-sm text-destructive">
            {status}
          </p>
        )}
      </div>
    );
  }

  const locked = busy || status === "Queued for Trello";

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={locked}
          onClick={() => void save(null)}
        >
          <Check className="size-3.5" />
          Mark complete
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={locked}
          onClick={() => setEditing(!editing)}
        >
          {editing ? "Cancel" : "Reschedule"}
        </Button>
      </div>
      {editing && (
        <div className="space-y-1.5">
          <Label htmlFor={dueInputId}>New date and time (Phoenix)</Label>
          <div className="flex gap-2">
            <Input
              id={dueInputId}
              type="datetime-local"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
            <Button
              type="button"
              size="sm"
              disabled={locked || !date}
              onClick={() => void save(phoenixDateTimeToIso(date))}
            >
              Save
            </Button>
          </div>
        </div>
      )}
      {status && (
        <p role="status" className="text-sm text-muted-foreground">
          {status}
        </p>
      )}
    </div>
  );
}
