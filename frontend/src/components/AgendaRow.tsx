import type { ReactNode } from "react";

export function AgendaRow({
  time,
  title,
  detail,
  status,
  actions,
  onSelect,
  selected,
  muted,
  completed,
}: {
  time: string;
  title: string;
  detail?: string;
  status?: string;
  actions?: ReactNode;
  onSelect?: () => void;
  selected?: boolean;
  muted?: boolean;
  completed?: boolean;
}) {
  const content = (
    <>
      {time && (
        <span className="text-sm font-medium whitespace-nowrap tabular-nums">
          {time}
        </span>
      )}
      <span className="min-w-0">
        <span
          className={`block text-sm font-medium ${completed ? "line-through" : ""}`}
        >
          {title}
        </span>
        {detail && (
          <span className="block text-xs text-muted-foreground">{detail}</span>
        )}
        {status && <span className="block text-xs font-medium">{status}</span>}
      </span>
    </>
  );

  const layout = time
    ? "grid min-w-0 flex-1 grid-cols-[4.75rem_minmax(0,1fr)] items-baseline gap-2 px-3 py-2 text-left"
    : "grid min-w-0 flex-1 grid-cols-1 items-baseline gap-1 px-3 py-2 text-left";

  return (
    <div
      className={`flex items-center rounded-md border ${selected ? "border-primary bg-accent" : ""} ${muted || completed ? "text-muted-foreground" : ""}`}
    >
      {onSelect ? (
        <button
          type="button"
          aria-pressed={selected}
          onClick={onSelect}
          className={`${layout} rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring`}
        >
          {content}
        </button>
      ) : (
        <div className={layout}>{content}</div>
      )}
      {actions && (
        <div className="flex shrink-0 items-center gap-1 pr-2">{actions}</div>
      )}
    </div>
  );
}
