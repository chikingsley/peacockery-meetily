"use client";

import { Check, Languages } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useCaptionTranslationMode } from "@/lib/captions";
import type { CaptionTranslationMode } from "@/lib/captions";

interface CaptionTranslationOption {
  value: CaptionTranslationMode;
  buttonLabel: string;
  menuLabel: string;
  description: string;
  tooltip: string;
}

export const CAPTION_TRANSLATION_OPTIONS: readonly CaptionTranslationOption[] =
  [
    {
      buttonLabel: "EN",
      description: "Translate Chinese/foreign speech to English",
      menuLabel: "English",
      tooltip: "Translate foreign speech to English",
      value: "en",
    },
    {
      buttonLabel: "繁體中文",
      description: "Translate English speech to Traditional Chinese",
      menuLabel: "繁體中文",
      tooltip: "Translate English speech to Traditional Chinese",
      value: "zh-TW",
    },
    {
      buttonLabel: "EN ↔ 繁中",
      description: "Translate both directions",
      menuLabel: "Both (EN ↔ 繁中)",
      tooltip: "Translate both directions",
      value: "both",
    },
    {
      buttonLabel: "Off",
      description: "Hide inline translations",
      menuLabel: "Off",
      tooltip: "Hide inline translations",
      value: "off",
    },
  ];

interface CaptionTranslationToggleProps {
  align?: "start" | "center" | "end";
  className?: string;
}

export function CaptionTranslationToggle({
  align = "end",
  className,
}: CaptionTranslationToggleProps) {
  const [mode, setMode] = useCaptionTranslationMode();

  const activeOption =
    CAPTION_TRANSLATION_OPTIONS.find((option) => option.value === mode) ??
    CAPTION_TRANSLATION_OPTIONS[0];

  const variant =
    mode === "zh-TW" || mode === "both"
      ? "info-outline"
      : mode === "off"
        ? "muted-outline"
        : "outline";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant={variant}
          size="sm"
          title={activeOption.tooltip}
          aria-label={`Caption translation: ${activeOption.menuLabel}`}
          className={className}
        >
          <Languages />
          <span>{activeOption.buttonLabel}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-64">
        <DropdownMenuLabel>Caption translation</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {CAPTION_TRANSLATION_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.value}
            onSelect={() => setMode(option.value)}
            className="flex items-start justify-between"
          >
            <span className="min-w-0 pr-3">
              <span className="block font-medium">{option.menuLabel}</span>
              <span className="block text-xs text-muted-foreground">
                {option.description}
              </span>
            </span>
            {mode === option.value && (
              <Check className="mt-0.5 size-4 shrink-0 text-success" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
