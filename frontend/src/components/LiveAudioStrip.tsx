"use client";

import { isTauri } from "@tauri-apps/api/core";
import {
  Check,
  ChevronUp,
  Mic,
  MicOff,
  RefreshCw,
  TriangleAlert,
  Volume2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { useConfig } from "@/contexts/ConfigContext";
import type { SelectedDevices } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import {
  nextSystemSilenceSeconds,
  useAudioLevelsCallback,
} from "@/hooks/useAudioLevels";
import { useDesktopRuntime } from "@/hooks/useDesktopRuntime";
import { useSwitchAudioDevices } from "@/hooks/useSwitchAudioDevices";
import {
  ALL_SYSTEM_SELECTION,
  CHROME_APP_SELECTION,
  compactDeviceLabel,
  deviceLabel,
  deviceValue,
  inputDevices as inputsOf,
  selectionLabel,
  shortHardwareName,
  systemDevices as systemsOf,
} from "@/lib/audio-devices";
import { voiceService } from "@/services/voiceService";
import { ALL_SYSTEM_DEVICE, CHROME_APP_DEVICE } from "@/types/voice";
import type { AudioDevice, AudioLevels } from "@/types/voice";

const LED_SEGMENTS = [
  { id: "led-0", zone: "ok" },
  { id: "led-1", zone: "ok" },
  { id: "led-2", zone: "ok" },
  { id: "led-3", zone: "ok" },
  { id: "led-4", zone: "ok" },
  { id: "led-5", zone: "ok" },
  { id: "led-6", zone: "ok" },
  { id: "led-7", zone: "ok" },
  { id: "led-8", zone: "warm" },
  { id: "led-9", zone: "warm" },
  { id: "led-10", zone: "hot" },
  { id: "led-11", zone: "hot" },
] as const;

const PEAK_HOLD_TICKS = 7;
const PEAK_DECAY_STEP = 0.08;

function paintLedBar(
  container: HTMLDivElement | null,
  level: number,
  peak: number
) {
  if (!container) {
    return;
  }

  const count = LED_SEGMENTS.length;
  const clampedLevel = Math.min(1, Math.max(0, level));
  const clampedPeak = Math.min(1, Math.max(0, peak));
  const litCount = Math.round(clampedLevel * count);
  const peakIndex = Math.round(clampedPeak * count) - 1;
  const { children } = container;

  for (let i = 0; i < children.length; i++) {
    const el = children[i];

    if (el instanceof HTMLElement) {
      if (i < litCount) {
        el.dataset.led = "lit";
      } else if (i === peakIndex && peakIndex >= 0) {
        el.dataset.led = "peak";
      } else {
        el.dataset.led = "off";
      }
    }
  }
}

function AudioLedBar({
  barRef,
  widthClass = "w-full",
}: {
  barRef: React.RefObject<HTMLDivElement | null>;
  widthClass?: string;
}) {
  return (
    <div
      ref={barRef}
      aria-hidden="true"
      className={`grid h-1.5 grid-cols-12 gap-0.5 ${widthClass}`}
    >
      {LED_SEGMENTS.map((segment) => (
        <span
          key={segment.id}
          className="audio-led"
          data-zone={segment.zone}
          data-led="off"
        />
      ))}
    </div>
  );
}

function DeviceOptionRow({
  label,
  detail,
  selected,
  disabled,
  onSelect,
}: {
  label: string;
  detail?: string | null;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-50 ${
        selected
          ? "border-border bg-secondary font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {detail && (
          <span className="block truncate text-xs font-normal text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
    </button>
  );
}

function AudioSourcesPopoverBody({
  activeMicName,
  devices,
  isRecording,
  loadError,
  micError,
  popoverMicRef,
  popoverSysRef,
  refreshing,
  selectedDevices,
  switching,
  systemSilentSeconds,
  systemWarning,
  onRefresh,
  onSelectMic,
  onSelectSystem,
}: {
  activeMicName: string | null;
  devices: AudioDevice[];
  isRecording: boolean;
  loadError: string | null;
  micError: boolean;
  popoverMicRef: React.RefObject<HTMLDivElement | null>;
  popoverSysRef: React.RefObject<HTMLDivElement | null>;
  refreshing: boolean;
  selectedDevices: SelectedDevices;
  switching: boolean;
  systemSilentSeconds: number;
  systemWarning: boolean;
  onRefresh: () => void;
  onSelectMic: (device: string | null) => void;
  onSelectSystem: (device: string | null) => void;
}) {
  const inputDevices = useMemo(() => inputsOf(devices), [devices]);
  const outputDevices = useMemo(() => systemsOf(devices), [devices]);

  const pseudoOutputs = useMemo(
    () =>
      outputDevices.filter(
        (d) => d.name === ALL_SYSTEM_DEVICE || d.name === CHROME_APP_DEVICE
      ),
    [outputDevices]
  );

  const endpointOutputs = useMemo(
    () =>
      outputDevices.filter(
        (d) => d.name !== ALL_SYSTEM_DEVICE && d.name !== CHROME_APP_DEVICE
      ),
    [outputDevices]
  );

  const hasChromeOption = outputDevices.some(
    (d) => d.name === CHROME_APP_DEVICE
  );

  const isAllSystemSelected =
    selectedDevices.systemDevice === null ||
    selectedDevices.systemDevice === ALL_SYSTEM_SELECTION;

  const isChromeSelected =
    selectedDevices.systemDevice === CHROME_APP_SELECTION;

  const micMissing =
    selectedDevices.micDevice !== null &&
    devices.length > 0 &&
    !inputDevices.some((d) => deviceValue(d) === selectedDevices.micDevice);

  const systemMissing =
    selectedDevices.systemDevice !== null &&
    !isAllSystemSelected &&
    devices.length > 0 &&
    !outputDevices.some((d) => deviceValue(d) === selectedDevices.systemDevice);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-semibold text-foreground">Audio sources</p>
          <p className="text-xs text-muted-foreground">
            {isRecording
              ? "Switches live without stopping"
              : "Applied to the recording"}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onRefresh}
          disabled={refreshing || switching}
          title="Refresh audio devices"
          aria-label="Refresh audio devices"
        >
          <RefreshCw
            className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
          />
        </Button>
      </div>

      {loadError && (
        <p
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {loadError}
        </p>
      )}

      {micError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          <MicOff className="mt-0.5 size-3.5 shrink-0" />
          <span>
            No microphone connected. Meetily will reconnect automatically, or
            pick a mic below.
          </span>
        </div>
      )}

      {systemWarning && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-warning"
        >
          <span className="min-w-0">
            No call audio for {systemSilentSeconds}s
          </span>
          {hasChromeOption && !isChromeSelected && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={switching}
              onClick={() => onSelectSystem(CHROME_APP_SELECTION)}
            >
              Switch to Chrome
            </Button>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Mic className="size-3.5 text-muted-foreground" />
            Microphone
          </span>
          <AudioLedBar barRef={popoverMicRef} widthClass="w-24" />
        </div>
        <div className="max-h-36 space-y-0.5 overflow-y-auto">
          <DeviceOptionRow
            label="Default microphone"
            detail={
              selectedDevices.micDevice === null && activeMicName
                ? `Active: ${shortHardwareName(activeMicName)}`
                : null
            }
            selected={selectedDevices.micDevice === null}
            disabled={switching}
            onSelect={() => onSelectMic(null)}
          />
          {micMissing && selectedDevices.micDevice && (
            <DeviceOptionRow
              label={selectionLabel(selectedDevices.micDevice, devices)}
              detail="Not connected · using Windows default"
              selected
              disabled={switching}
              onSelect={() => onSelectMic(selectedDevices.micDevice)}
            />
          )}
          {inputDevices.map((device) => {
            const value = deviceValue(device);

            return (
              <DeviceOptionRow
                key={value}
                label={deviceLabel(device)}
                selected={selectedDevices.micDevice === value}
                disabled={switching}
                onSelect={() => onSelectMic(value)}
              />
            );
          })}
        </div>
      </div>

      <Separator />

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Volume2 className="size-3.5 text-muted-foreground" />
            Call &amp; system audio
          </span>
          <AudioLedBar barRef={popoverSysRef} widthClass="w-24" />
        </div>
        <div className="max-h-40 space-y-0.5 overflow-y-auto">
          <DeviceOptionRow
            label="All computer audio (recommended)"
            selected={isAllSystemSelected}
            disabled={switching}
            onSelect={() => onSelectSystem(null)}
          />
          {pseudoOutputs
            .filter((d) => d.name !== ALL_SYSTEM_DEVICE)
            .map((device) => {
              const value = deviceValue(device);

              return (
                <DeviceOptionRow
                  key={value}
                  label={deviceLabel(device)}
                  selected={selectedDevices.systemDevice === value}
                  disabled={switching}
                  onSelect={() => onSelectSystem(value)}
                />
              );
            })}
          {systemMissing && selectedDevices.systemDevice && (
            <DeviceOptionRow
              label={selectionLabel(selectedDevices.systemDevice, devices)}
              detail="Not connected · using default"
              selected
              disabled={switching}
              onSelect={() => onSelectSystem(selectedDevices.systemDevice)}
            />
          )}
          {endpointOutputs.length > 0 && (
            <>
              <p className="px-2.5 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">
                Specific playback devices
              </p>
              {endpointOutputs.map((device) => {
                const value = deviceValue(device);

                return (
                  <DeviceOptionRow
                    key={value}
                    label={deviceLabel(device)}
                    selected={selectedDevices.systemDevice === value}
                    disabled={switching}
                    onSelect={() => onSelectSystem(value)}
                  />
                );
              })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Unified dual-channel live audio strip (Mic | System) with 12-segment peak-hold LED meters
 * driven via direct DOM refs (0 Hz React renders) and an upward live device switcher popover.
 */
export function LiveAudioStrip({
  isRecording,
  isPaused,
}: {
  isRecording: boolean;
  isPaused: boolean;
}) {
  const desktop = useDesktopRuntime();
  const { selectedDevices } = useConfig();
  const { activeMicName, micUnavailable } = useRecordingState();
  const { switchAudioDevices, switching } = useSwitchAudioDevices();

  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [systemSilentSeconds, setSystemSilentSeconds] = useState(0);

  const footerMicRef = useRef<HTMLDivElement>(null);
  const footerSysRef = useRef<HTMLDivElement>(null);
  const popoverMicRef = useRef<HTMLDivElement>(null);
  const popoverSysRef = useRef<HTMLDivElement>(null);
  const silentSecondsRef = useRef(0);

  const peaksRef = useRef({
    mic: 0,
    micHold: 0,
    sys: 0,
    sysHold: 0,
  });

  const fetchDevices = useCallback(async () => {
    if (!isTauri()) {
      return;
    }

    setRefreshing(true);

    try {
      setLoadError(null);
      setDevices(await voiceService.getAudioDevices());
    } catch (error) {
      console.error("get_audio_devices failed:", error);
      setLoadError("Could not load audio devices.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchDevices();
  }, [fetchDevices]);

  useEffect(() => {
    if (open) {
      void fetchDevices();
    }
  }, [open, fetchDevices]);

  const clearMeters = useCallback(() => {
    peaksRef.current = { mic: 0, micHold: 0, sys: 0, sysHold: 0 };
    paintLedBar(footerMicRef.current, 0, 0);
    paintLedBar(footerSysRef.current, 0, 0);
    paintLedBar(popoverMicRef.current, 0, 0);
    paintLedBar(popoverSysRef.current, 0, 0);

    if (silentSecondsRef.current !== 0) {
      silentSecondsRef.current = 0;
      setSystemSilentSeconds(0);
    }
  }, []);

  const handleLevels = useCallback((payload: AudioLevels) => {
    const state = peaksRef.current;

    if (payload.mic >= state.mic) {
      state.mic = payload.mic;
      state.micHold = PEAK_HOLD_TICKS;
    } else if (state.micHold > 0) {
      state.micHold -= 1;
    } else {
      state.mic = Math.max(0, state.mic - PEAK_DECAY_STEP);
    }

    if (payload.system >= state.sys) {
      state.sys = payload.system;
      state.sysHold = PEAK_HOLD_TICKS;
    } else if (state.sysHold > 0) {
      state.sysHold -= 1;
    } else {
      state.sys = Math.max(0, state.sys - PEAK_DECAY_STEP);
    }

    paintLedBar(footerMicRef.current, payload.mic, state.mic);
    paintLedBar(footerSysRef.current, payload.system, state.sys);
    paintLedBar(popoverMicRef.current, payload.mic, state.mic);
    paintLedBar(popoverSysRef.current, payload.system, state.sys);

    const nextSilent = nextSystemSilenceSeconds(payload);

    if (nextSilent !== silentSecondsRef.current) {
      silentSecondsRef.current = nextSilent;
      setSystemSilentSeconds(nextSilent);
    }
  }, []);

  useAudioLevelsCallback(isRecording && !isPaused, handleLevels, clearMeters);

  const systemWarning = isRecording && !isPaused && systemSilentSeconds > 0;
  const micError = isRecording && micUnavailable;

  const micLabel = micError
    ? "No mic"
    : compactDeviceLabel(
        selectedDevices.micDevice,
        devices,
        "mic",
        activeMicName
      );

  const systemLabel = compactDeviceLabel(
    selectedDevices.systemDevice,
    devices,
    "system"
  );

  const micTooltip = micError
    ? "No microphone connected — click to choose a mic"
    : `Microphone: ${activeMicName ?? selectionLabel(selectedDevices.micDevice, devices)} — click to switch`;

  const systemTooltip = systemWarning
    ? `No system audio for ${systemSilentSeconds}s (${selectionLabel(selectedDevices.systemDevice, devices)}) — click to switch`
    : `System audio: ${selectedDevices.systemDevice ? selectionLabel(selectedDevices.systemDevice, devices) : "All computer audio (recommended)"} — click to switch`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={!desktop}
          aria-label="Audio sources and live levels"
          className={`inline-flex divide-x overflow-hidden rounded-lg border bg-muted/30 text-left transition-opacity outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 ${
            isPaused ? "opacity-50" : ""
          }`}
        >
          <span
            title={micTooltip}
            className={`flex h-10 w-36 flex-col justify-between px-2.5 py-1.5 transition-colors ${
              micError
                ? "bg-destructive/10 text-destructive"
                : "hover:bg-accent/50"
            }`}
          >
            <span className="flex items-center gap-1.5">
              {micError ? (
                <MicOff className="size-3.5 shrink-0" />
              ) : (
                <Mic className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate text-xs font-medium">
                {micLabel}
              </span>
              <ChevronUp
                className={`size-3 shrink-0 opacity-50 transition-transform duration-150 ${
                  open ? "rotate-180" : ""
                }`}
              />
            </span>
            <AudioLedBar barRef={footerMicRef} />
          </span>
          <span
            title={systemTooltip}
            className={`flex h-10 w-36 flex-col justify-between px-2.5 py-1.5 transition-colors ${
              systemWarning
                ? "bg-warning/10 text-warning"
                : "hover:bg-accent/50"
            }`}
          >
            <span className="flex items-center gap-1.5">
              {systemWarning ? (
                <TriangleAlert className="size-3.5 shrink-0" />
              ) : (
                <Volume2 className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate text-xs font-medium">
                {systemLabel}
              </span>
              <ChevronUp
                className={`size-3 shrink-0 opacity-50 transition-transform duration-150 ${
                  open ? "rotate-180" : ""
                }`}
              />
            </span>
            <AudioLedBar barRef={footerSysRef} />
          </span>
        </button>
      </PopoverTrigger>

      <PopoverContent side="top" align="start" className="w-80">
        <AudioSourcesPopoverBody
          activeMicName={activeMicName}
          devices={devices}
          isRecording={isRecording}
          loadError={loadError}
          micError={micError}
          popoverMicRef={popoverMicRef}
          popoverSysRef={popoverSysRef}
          refreshing={refreshing}
          selectedDevices={selectedDevices}
          switching={switching}
          systemSilentSeconds={systemSilentSeconds}
          systemWarning={systemWarning}
          onRefresh={() => void fetchDevices()}
          onSelectMic={(micDevice) => {
            void switchAudioDevices({ ...selectedDevices, micDevice }, devices);
          }}
          onSelectSystem={(systemDevice) => {
            void switchAudioDevices(
              { ...selectedDevices, systemDevice },
              devices
            );
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
