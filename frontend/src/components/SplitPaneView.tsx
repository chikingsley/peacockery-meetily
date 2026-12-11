"use client";

import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export interface SplitPaneTab<T extends string> {
  value: T;
  label: string;
  icon: LucideIcon;
  indicator?: boolean;
}

interface SplitPaneViewProps<L extends string, R extends string> {
  left: ReactNode;
  right: ReactNode;
  leftTab: SplitPaneTab<L>;
  rightTab: SplitPaneTab<R>;
  activeTab: L | R;
  onTabChange: (tab: L | R) => void;
  rightOpen?: boolean;
  showMobileTabs?: boolean;
  storageKey: string;
  defaultRatio: number;
  minRatio: number;
  maxRatio: number;
  resizeLabel: string;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function readStoredRatio(
  storageKey: string,
  defaultRatio: number,
  minRatio: number,
  maxRatio: number
): number {
  if (typeof window === "undefined") {
    return defaultRatio;
  }

  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw === null ? Number.NaN : Number(raw);

    return Number.isFinite(parsed) && parsed >= minRatio && parsed <= maxRatio
      ? parsed
      : defaultRatio;
  } catch {
    return defaultRatio;
  }
}

function writeStoredRatio(storageKey: string, value: number): void {
  try {
    localStorage.setItem(storageKey, String(value));
  } catch {
    // Layout persistence is optional.
  }
}

/**
 * Shared two-pane desktop split view + narrow-screen tab switcher.
 * Preserves left-pane identity when `rightOpen` toggles and mutates pane width directly during drag for 60fps resizing.
 */
export function SplitPaneView<L extends string, R extends string>({
  left,
  right,
  leftTab,
  rightTab,
  activeTab,
  onTabChange,
  rightOpen = true,
  showMobileTabs = true,
  storageKey,
  defaultRatio,
  minRatio,
  maxRatio,
  resizeLabel,
}: SplitPaneViewProps<L, R>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const liveRatioRef = useRef(defaultRatio);
  const [ratio, setRatio] = useState(defaultRatio);
  const [isDesktop, setIsDesktop] = useState(true);

  useEffect(() => {
    const stored = readStoredRatio(
      storageKey,
      defaultRatio,
      minRatio,
      maxRatio
    );

    liveRatioRef.current = stored;
    setRatio(stored);
  }, [storageKey, defaultRatio, minRatio, maxRatio]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) {
      return;
    }

    const mediaQuery = window.matchMedia("(min-width: 768px)");
    const updateLayout = () => setIsDesktop(mediaQuery.matches);
    updateLayout();
    mediaQuery.addEventListener("change", updateLayout);

    return () => mediaQuery.removeEventListener("change", updateLayout);
  }, []);

  const commitRatio = useCallback(
    (next: number) => {
      const clamped = clamp(next, minRatio, maxRatio);
      liveRatioRef.current = clamped;
      setRatio(clamped);
      writeStoredRatio(storageKey, clamped);
    },
    [minRatio, maxRatio, storageKey]
  );

  const onPointerDown = useCallback((event: React.PointerEvent) => {
    event.preventDefault();
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => {
      if (!draggingRef.current || !containerRef.current) {
        return;
      }

      const rect = containerRef.current.getBoundingClientRect();

      if (rect.width <= 0) {
        return;
      }

      const next = clamp(
        (event.clientX - rect.left) / rect.width,
        minRatio,
        maxRatio
      );

      liveRatioRef.current = next;

      if (leftPaneRef.current) {
        leftPaneRef.current.style.setProperty(
          "--split-left-width",
          `${next * 100}%`
        );
      }
    },
    [minRatio, maxRatio]
  );

  const onPointerUp = useCallback(() => {
    if (!draggingRef.current) {
      return;
    }

    draggingRef.current = false;
    commitRatio(liveRatioRef.current);
  }, [commitRatio]);

  const onSeparatorKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const { current } = liveRatioRef;

      if (event.key === "Enter") {
        event.preventDefault();
        commitRatio(defaultRatio);

        return;
      }

      const next =
        event.key === "ArrowLeft"
          ? current - 0.05
          : event.key === "ArrowRight"
            ? current + 0.05
            : event.key === "Home"
              ? minRatio
              : event.key === "End"
                ? maxRatio
                : null;

      if (next === null) {
        return;
      }

      event.preventDefault();
      commitRatio(next);
    },
    [commitRatio, defaultRatio, minRatio, maxRatio]
  );

  const leftPanelProps = isDesktop
    ? { "aria-label": leftTab.label, role: "region" as const, tabIndex: -1 }
    : {};

  const rightPanelProps = isDesktop
    ? { "aria-label": rightTab.label, role: "region" as const, tabIndex: -1 }
    : {};

  const desktopSplit = isDesktop && rightOpen;
  const LeftIcon = leftTab.icon;
  const RightIcon = rightTab.icon;

  const leftPaneStyle:
    | (CSSProperties & { "--split-left-width": string })
    | undefined = desktopSplit
    ? { "--split-left-width": `${ratio * 100}%` }
    : undefined;

  return (
    <Tabs
      value={activeTab}
      onValueChange={(value) =>
        onTabChange(value === rightTab.value ? rightTab.value : leftTab.value)
      }
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {showMobileTabs && (
        <div className="shrink-0 border-b border-border bg-background px-2 py-1.5 md:hidden">
          <TabsList className="relative h-auto w-full justify-center">
            <TabsTrigger
              value={leftTab.value}
              className="relative z-10 flex items-center"
            >
              <LeftIcon className="size-4" />
              {leftTab.label}
            </TabsTrigger>
            <TabsTrigger
              value={rightTab.value}
              className="relative z-10 flex items-center"
            >
              <RightIcon className="size-4" />
              {rightTab.label}
              {rightTab.indicator && (
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-info"
                />
              )}
            </TabsTrigger>
          </TabsList>
        </div>
      )}
      <div
        ref={containerRef}
        className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row"
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <TabsContent
          ref={leftPaneRef}
          value={leftTab.value}
          forceMount
          style={leftPaneStyle}
          className={
            desktopSplit
              ? "mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden md:w-[var(--split-left-width)] md:flex-none md:data-[state=inactive]:flex"
              : "mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden md:data-[state=inactive]:flex"
          }
          {...leftPanelProps}
        >
          {left}
        </TabsContent>
        {rightOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={Math.round(ratio * 100)}
            aria-valuemin={Math.round(minRatio * 100)}
            aria-valuemax={Math.round(maxRatio * 100)}
            aria-valuetext={`${leftTab.label} panel ${Math.round(ratio * 100)} percent`}
            aria-label={resizeLabel}
            tabIndex={0}
            className="group relative z-10 hidden w-2 shrink-0 cursor-col-resize items-stretch justify-center focus-visible:ring-2 focus-visible:ring-info focus-visible:outline-none focus-visible:ring-inset md:flex"
            onPointerDown={onPointerDown}
            onKeyDown={onSeparatorKeyDown}
            onDoubleClick={() => commitRatio(defaultRatio)}
          >
            <div className="h-full w-px bg-border transition-all duration-150 ease-out group-hover:w-1 group-hover:bg-info group-active:w-1 group-active:bg-info" />
          </div>
        )}
        <TabsContent
          value={rightTab.value}
          forceMount
          className={
            rightOpen
              ? "mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden md:data-[state=inactive]:flex"
              : "mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden md:hidden"
          }
          {...rightPanelProps}
        >
          {right}
        </TabsContent>
      </div>
    </Tabs>
  );
}
