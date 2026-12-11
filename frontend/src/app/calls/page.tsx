"use client";

import { CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useRef, useState } from "react";
import { toast } from "sonner";

import { AgendaRow } from "@/components/AgendaRow";
import { CallAttempts } from "@/components/CallAttempts";
import { CallTaskActions } from "@/components/CallTaskActions";
import { MeetingBrief } from "@/components/MeetingBrief";
import { PublicationChoice } from "@/components/Publication";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { navigateWorkspace } from "@/components/WorkspaceLink";
import { useCalendar } from "@/contexts/CalendarContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useRecordingStop } from "@/contexts/RecordingStopContext";
import { useRecordingStart } from "@/hooks/useRecordingStart";
import {
  callContacts,
  callPurpose,
  callRecordingTitle,
  formatAgendaDay,
  formatAgendaTime,
  orderedCalls,
} from "@/lib/recording-context";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { CallTask, CallContact } from "@/types/voice";

export default function Calls() {
  return (
    <Suspense>
      <CallsRoute />
    </Suspense>
  );
}

function CallsRoute() {
  const params = useSearchParams();
  const task = params.get("task") ?? "";

  return (
    <CallsContent
      key={params.toString()}
      initialTask={task.startsWith("task:") ? task : ""}
    />
  );
}

function mapCallItem(c: CallTask, now: number) {
  const validDue = Boolean(c.due && Number.isFinite(Date.parse(c.due)));

  return {
    key: `task:${c.id}`,
    editable: c.editable,
    completed: Boolean(c.completed),
    pendingStatus: c.pendingStatus ?? null,
    title: c.title,
    detail: callPurpose(c),
    company: c.company.split(" | ")[0],
    day: validDue ? formatAgendaDay(c.due) : "Date needed",
    time: validDue ? formatAgendaTime(c.due) : "",
    contacts: callContacts(c),
    high: c.highPriority,
    overdue: Boolean(c.due && Date.parse(c.due) < now),
    number: c.number,
  };
}

type MappedCallItem = ReturnType<typeof mapCallItem>;

function CompletedCallsSection({
  calls,
  expanded,
  selectedKey,
  onToggle,
  onSelect,
}: {
  calls: MappedCallItem[];
  expanded: boolean;
  selectedKey: string;
  onToggle: () => void;
  onSelect: (key: string) => void;
}) {
  if (!calls.length) {
    return null;
  }

  return (
    <section className="space-y-2 pt-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-left text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        {expanded ? (
          <ChevronDown className="size-4 shrink-0" />
        ) : (
          <ChevronRight className="size-4 shrink-0" />
        )}
        <CheckCircle2 className="size-4 shrink-0" />
        <span>Completed ({calls.length})</span>
      </button>
      {expanded && (
        <div className="space-y-2">
          {calls.map((row) => (
            <AgendaRow
              key={row.key}
              completed
              time=""
              title={row.company || row.title}
              detail={[row.contacts[0]?.name, row.detail]
                .filter(Boolean)
                .join(" · ")}
              status={row.pendingStatus || "Completed"}
              selected={row.key === selectedKey}
              onSelect={() => onSelect(row.key)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function CallsContent({ initialTask }: { initialTask: string }) {
  const { snapshot, now, checked, error, refresh } = useCalendar();
  const [selected, setSelected] = useState(initialTask);
  const [showCompleted, setShowCompleted] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [switching, setSwitching] = useState(false);
  const switchingRef = useRef(false);

  const {
    isRecording,
    isStartingRecording,
    isStopping,
    meetingId: recordingMeetingId,
  } = useRecordingState();

  const { stopRecording } = useRecordingStop();

  const { startRecording } = useRecordingStart(() =>
    toast.error("Activate recording in Settings.")
  );

  const rawCalls = snapshot?.calls ?? [];

  const openCalls = orderedCalls(
    rawCalls.filter((c) => !c.completed),
    now
  ).map((c) => mapCallItem(c, now));

  const completedCalls = rawCalls
    .filter((c) => c.completed)
    .toSorted(
      (a, b) =>
        Number(Boolean(b.pendingStatus)) - Number(Boolean(a.pendingStatus))
    )
    .map((c) => mapCallItem(c, now));

  const busy = isStartingRecording || isStopping || switching;

  const item =
    openCalls.find((x) => x.key === selected) ??
    completedCalls.find((x) => x.key === selected);

  async function start(contact?: CallContact) {
    if (!item || busy || switchingRef.current) {
      return;
    }

    let id: string | undefined;

    if (isRecording) {
      switchingRef.current = true;
      setSwitching(true);

      try {
        const stopped = await stopRecording({ navigate: false });

        if (!stopped) {
          return;
        }

        id = await startRecording(
          callRecordingTitle(item, contact),
          "phone",
          null,
          enabled,
          item.key,
          contact,
          { afterStop: true }
        );
      } finally {
        switchingRef.current = false;
        setSwitching(false);
      }
    } else {
      id = await startRecording(
        callRecordingTitle(item, contact),
        "phone",
        null,
        enabled,
        item.key,
        contact
      );
    }

    if (id) {
      navigateWorkspace("/");

      if (contact?.number) {
        try {
          await voiceService.dialPhone(contact.number);
        } catch (error_) {
          toast.error("Recording started. Open Google Voice in Chrome.", {
            description: errorMessage(error_),
          });
        }
      }
    }
  }

  return (
    <main className="mx-auto flex h-full w-full max-w-5xl flex-col overflow-hidden">
      <div
        className={
          item
            ? "grid min-h-0 flex-1 md:grid-cols-[22rem_minmax(0,1fr)]"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        <div
          className={
            item
              ? "hidden min-h-0 space-y-5 overflow-y-auto px-5 py-5 md:block"
              : "min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-6"
          }
        >
          <section className="space-y-2">
            {openCalls.map((row, i, rows) => (
              <Fragment key={row.key}>
                {row.day && row.day !== rows[i - 1]?.day && (
                  <h2 className="font-semibold not-first:pt-3">
                    {row.day}
                    {row.time && (
                      <small className="ml-1.5 text-xs font-normal text-muted-foreground">
                        Phoenix
                      </small>
                    )}
                  </h2>
                )}
                <AgendaRow
                  time={row.time}
                  title={row.company || row.title}
                  detail={[row.contacts[0]?.name, row.detail]
                    .filter(Boolean)
                    .join(" · ")}
                  status={[
                    row.overdue && "Past due",
                    row.high && "High priority",
                    row.pendingStatus,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  selected={row.key === selected}
                  onSelect={() => setSelected(row.key)}
                />
              </Fragment>
            ))}
            {snapshot?.calls_stale && (
              <p role="status" className="text-sm text-muted-foreground">
                Task sync is delayed. Showing the last available call list.
              </p>
            )}
            {checked && !snapshot?.calls_stale && !openCalls.length && (
              <p className="text-sm text-muted-foreground">
                No open calls in this agenda.
              </p>
            )}
          </section>
          <CompletedCallsSection
            calls={completedCalls}
            expanded={showCompleted}
            selectedKey={selected}
            onToggle={() => setShowCompleted((value) => !value)}
            onSelect={setSelected}
          />
          {error && (
            <p role="status" className="text-sm">
              {error}
            </p>
          )}
        </div>
        {item && (
          <div
            key={item.key}
            className="min-h-0 space-y-4 overflow-y-auto px-6 py-5 md:border-l md:border-border"
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="md:hidden"
              onClick={() => setSelected("")}
            >
              Back to calls
            </Button>
            <div className="space-y-1">
              <h2 className="text-lg font-semibold tracking-tight">
                {item.company || item.title}
              </h2>
              <p className="text-xs text-muted-foreground tabular-nums">
                {item.day} {item.time && `${item.time} Phoenix`}
              </p>
              {item.detail !== (item.company || item.title) && (
                <p className="pt-1 text-sm text-foreground/90">{item.detail}</p>
              )}
            </div>
            <CallAttempts
              taskKey={item.key}
              contacts={item.contacts}
              activeRecordingMeetingId={isRecording ? recordingMeetingId : null}
              isRecordingActive={isRecording}
              disabled={busy}
              onCall={(c) => void start(c)}
            />
            {!item.contacts.length && (
              <Button disabled={busy} onClick={() => void start()}>
                {isRecording ? "End & start recording" : "Start recording"}
              </Button>
            )}
            <MeetingBrief
              itemKey={item.key}
              label="Call prep"
              variant="card"
              showAttempts={false}
            />
            <Separator />
            <div className="space-y-3">
              {item.editable && (
                <CallTaskActions
                  id={item.key.slice(5)}
                  completed={item.completed}
                  pendingStatus={item.pendingStatus}
                  onChanged={() => void refresh()}
                />
              )}
              <PublicationChoice enabled={enabled} onChange={setEnabled} />
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
