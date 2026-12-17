import { cn } from "cn";

import { useConfig } from "@/contexts/ConfigContext";
import { speakerColorClass } from "@/lib/speaker-colors";

/** Coloured speaker label; "Me" is always blue, every other speaker gets its own colour. */
export function SpeakerChip({
  speaker,
  onClick,
  title,
  className: extraClassName,
}: {
  speaker: string;
  onClick?: () => void;
  title?: string;
  className?: string;
}) {
  const { voiceSettings } = useConfig();

  const chipClassName = cn(
    "inline-block max-w-full truncate rounded px-1.5 py-0.5 align-bottom text-xs font-semibold not-italic",
    speakerColorClass(speaker, voiceSettings?.me_label),
    extraClassName
  );

  if (!onClick) {
    return (
      <span title={title ?? speaker} className={chipClassName}>
        {speaker}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title ?? speaker}
      className={cn(
        chipClassName,
        "hover:ring-2 hover:ring-ring hover:ring-offset-1 focus-visible:ring-2 focus-visible:ring-info focus-visible:outline-none"
      )}
    >
      {speaker}
    </button>
  );
}
