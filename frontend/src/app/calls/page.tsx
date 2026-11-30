"use client";

import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useState } from "react";
import { toast } from "sonner";

import { AgendaRow } from "@/components/AgendaRow";
import { CallAttempts } from "@/components/CallAttempts";
import { CallTaskActions } from "@/components/CallTaskActions";
import { MeetingBrief } from "@/components/MeetingBrief";
import {
  PublicationChoice,
  usePublicationDefault,
} from "@/components/Publication";
import { Button } from "@/components/ui/button";
import { navigateWorkspace } from "@/components/WorkspaceLink";
import { useCalendar } from "@/contexts/CalendarContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useRecordingStart } from "@/hooks/useRecordingStart";
import {
  callContacts,
  callPurpose,
  formatAgendaDay,
  formatAgendaTime,
  orderedCalls,
} from "@/lib/recording-context";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { CalendarSnapshot, CallContact } from "@/types/voice";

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

function callItems(snapshot: CalendarSnapshot | null | undefined, now: number) {
  return orderedCalls(snapshot?.calls ?? [], now).map((c) => {
    const validDue = Boolean(c.due && Number.isFinite(Date.parse(c.due)));

    return {
      key: `task:${c.id}`,
      editable: c.editable,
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
  });
}

function CallsContent({ initialTask }: { initialTask: string }) {
  const { snapshot, now, checked, error } = useCalendar();
  const [selected, setSelected] = useState(initialTask);
  const { enabled, setEnabled } = usePublicationDefault();
  const { isRecording, isStartingRecording, isStopping } = useRecordingState();

  const { startRecording } = useRecordingStart(() =>
    toast.error("Activate recording in Settings.")
  );

  const calls = callItems(snapshot, now);

  const busy =
    enabled === null || isRecording || isStartingRecording || isStopping;

  const item = calls.find((x) => x.key === selected);

  async function start(contact?: CallContact) {
    if (!item || enabled === null) {
      return;
    }

    const id = await startRecording(
      item.title,
      "phone",
      null,
      enabled,
      item.key,
      contact
    );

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
    <main className="mx-auto h-full w-full max-w-4xl overflow-y-auto px-6 py-6">
      <div
        className={
          item ? "grid items-start gap-6 md:grid-cols-2" : "grid items-start"
        }
      >
        <div className={item ? "hidden space-y-5 md:block" : "space-y-5"}>
          <section className="space-y-2">
            {calls.map((row, i, rows) => (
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
            {checked && !snapshot?.calls_stale && !calls.length && (
              <p className="text-sm text-muted-foreground">
                No assigned calls in this agenda.
              </p>
            )}
          </section>
          {error && (
            <p role="status" className="text-sm">
              {error}
            </p>
          )}
        </div>
        {item && (
          <div key={item.key} className="space-y-4 md:sticky md:top-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="md:hidden"
              onClick={() => setSelected("")}
            >
              Back to calls
            </Button>
            <h2 className="font-semibold">{item.company || item.title}</h2>
            <p className="text-sm text-muted-foreground">
              {item.day} {item.time && `${item.time} Phoenix`}
            </p>
            {item.detail !== (item.company || item.title) && (
              <p className="text-sm">{item.detail}</p>
            )}
            <CallAttempts
              taskKey={item.key}
              contacts={item.contacts}
              disabled={busy}
              onCall={(c) => void start(c)}
            />
            {item.editable && <CallTaskActions id={item.key.slice(5)} />}
            <details className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">
                Call notes
              </summary>
              <div className="mt-3">
                <MeetingBrief
                  itemKey={item.key}
                  showAttempts={false}
                  showLabel={false}
                />
              </div>
            </details>
            <PublicationChoice enabled={enabled} onChange={setEnabled} />
            {!item.contacts.length && (
              <Button disabled={busy} onClick={() => void start()}>
                Start recording
              </Button>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
