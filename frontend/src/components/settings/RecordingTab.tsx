"use client";

import { Mic, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { DeviceSelection } from "@/components/DeviceSelection";
import { Button } from "@/components/ui/button";
import { useConfig } from "@/contexts/ConfigContext";
import type { SelectedDevices } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useDesktopRuntime } from "@/hooks/useDesktopRuntime";
import { useSwitchAudioDevices } from "@/hooks/useSwitchAudioDevices";
import { voiceService, errorMessage } from "@/services/voiceService";
import type {
  AudioDevice,
  MicIsolationPreference,
  RecordingPreferences,
} from "@/types/voice";

import { SettingsSection, ToggleRow } from "./SettingsParts";

const VOICE_ISOLATION_OPTIONS: {
  value: MicIsolationPreference;
  label: string;
  detail: string;
}[] = [
  {
    detail:
      "Isolates your voice on headsets and Bluetooth mics during calls; stays open-room on laptop/webcam mics and in-person meetings.",
    label: "Auto (Recommended)",
    value: "auto",
  },
  {
    detail:
      "Always applies WebRTC noise suppression, Windows Voice Clarity, and close-mic gating to block background office voices.",
    label: "Always on",
    value: "on",
  },
  {
    detail:
      "Open room capture with no noise gate or suppression, so coworkers and conference table voices are picked up freely.",
    label: "Off (Open room)",
    value: "off",
  },
];

/** Settings → Recording: the default mic and call / system audio source, with a live level test. */
export function RecordingTab() {
  const { preferences, setPreferences } = useRecordingPreferences();

  const { isRecording, isStopping, micIsolationActive, micIsolationOverride } =
    useRecordingState();

  const { switchAudioDevices, switching } = useSwitchAudioDevices();

  const handleDeviceChange = async (
    devices: SelectedDevices,
    available: AudioDevice[]
  ) => {
    if (!preferences) {
      return;
    }

    setPreferences({
      ...preferences,
      preferred_mic_device: devices.micDevice,
      preferred_system_device: devices.systemDevice,
    });

    const saved = await switchAudioDevices(devices, available, preferences);

    if (saved) {
      setPreferences(saved);
    }
  };

  return (
    <div className="space-y-6">
      <SettingsSection title="Audio Devices" icon={<Mic className="h-5 w-5" />}>
        {isRecording && !isStopping && (
          <p
            role="status"
            className="rounded-md border border-muted bg-muted/40 p-2 text-sm text-muted-foreground"
          >
            Recording is active. Changing a device switches the live recording
            right away.
          </p>
        )}
        {preferences ? (
          <DeviceSelection
            selectedDevices={{
              micDevice: preferences.preferred_mic_device,
              systemDevice: preferences.preferred_system_device,
            }}
            onDeviceChange={handleDeviceChange}
            disabled={switching || isStopping}
            disableTest={isRecording}
          />
        ) : (
          <div className="h-32 animate-pulse rounded-lg bg-muted/40" />
        )}
      </SettingsSection>
      <VoiceIsolationSetting
        isRecording={isRecording && !isStopping}
        micIsolationActive={micIsolationActive}
        micIsolationOverride={micIsolationOverride}
        disabled={isStopping}
        onSaved={(pref) =>
          setPreferences((prev) =>
            prev ? { ...prev, mic_isolation: pref } : prev
          )
        }
        onSyncPreferences={() => {
          voiceService
            .getRecordingPreferences()
            .then(setPreferences)
            .catch(() => {
              // Keep current preferences if re-reading fails.
            });
        }}
      />
      <MeetingFocusSetting locked={isRecording || isStopping} />
    </div>
  );
}

export function hasLiveMicIsolationMismatch({
  isRecording,
  micIsolationPref,
  micIsolationActive,
  micIsolationOverride,
  liveApplyFailed,
}: {
  isRecording: boolean;
  micIsolationPref: MicIsolationPreference;
  micIsolationActive: boolean;
  micIsolationOverride: boolean | null;
  liveApplyFailed: boolean;
}): boolean {
  if (!isRecording || micIsolationOverride !== null) {
    return false;
  }

  if (micIsolationPref === "on" && !micIsolationActive) {
    return true;
  }

  if (micIsolationPref === "off" && micIsolationActive) {
    return true;
  }

  return liveApplyFailed;
}

export function formatLiveMicIsolationStatus({
  micIsolationActive,
  micIsolationOverride,
  liveMismatch,
}: {
  micIsolationActive: boolean;
  micIsolationOverride: boolean | null;
  liveMismatch: boolean;
}): string {
  const mode = micIsolationActive ? "Voice isolation on" : "Open room";

  if (micIsolationOverride !== null) {
    return `Active recording: ${mode} (overridden from the bottom audio bar).`;
  }

  if (liveMismatch) {
    return `Active recording: ${mode} (saved setting could not be applied to the active recording; click it again to retry).`;
  }

  return `Active recording: ${mode} (follows this setting immediately).`;
}

export function VoiceIsolationSetting({
  isRecording,
  micIsolationActive,
  micIsolationOverride,
  disabled,
  onSaved,
  onSyncPreferences,
}: {
  isRecording: boolean;
  micIsolationActive: boolean;
  micIsolationOverride: boolean | null;
  disabled: boolean;
  onSaved: (pref: MicIsolationPreference) => void;
  onSyncPreferences: () => void;
}) {
  const { micIsolationPref, saveMicIsolationPref } = useConfig();
  const [saving, setSaving] = useState(false);
  const [liveApplyFailed, setLiveApplyFailed] = useState(false);

  useEffect(() => {
    if (!isRecording || micIsolationOverride !== null) {
      setLiveApplyFailed(false);
    }
  }, [isRecording, micIsolationOverride]);

  const liveMismatch = hasLiveMicIsolationMismatch({
    isRecording,
    liveApplyFailed,
    micIsolationActive,
    micIsolationOverride,
    micIsolationPref,
  });

  async function select(next: MicIsolationPreference) {
    if (next === micIsolationPref && !liveMismatch) {
      return;
    }

    setSaving(true);

    try {
      await saveMicIsolationPref(next);
      setLiveApplyFailed(false);
      onSaved(next);
    } catch (error) {
      if (isRecording && micIsolationOverride === null) {
        setLiveApplyFailed(true);
      }

      onSyncPreferences();
      toast.error("Couldn’t update voice isolation", {
        description: errorMessage(error),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection
      title="Voice Isolation"
      icon={<ShieldCheck className="h-5 w-5" />}
      description="Filters out background office voices on your microphone. You can also toggle it live from the bottom audio bar during any recording."
    >
      <div className="space-y-2">
        {VOICE_ISOLATION_OPTIONS.map((option) => {
          const selected = micIsolationPref === option.value;

          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              disabled={disabled || saving}
              onClick={() => void select(option.value)}
              className={`block w-full rounded-md border px-3 py-2.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                selected
                  ? "border-foreground/30 bg-secondary/70"
                  : "border-border hover:bg-muted/40"
              }`}
            >
              <p className="text-sm font-medium text-foreground">
                {option.label}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {option.detail}
              </p>
            </button>
          );
        })}
      </div>
      {isRecording && (
        <p role="status" className="text-xs text-muted-foreground">
          {formatLiveMicIsolationStatus({
            liveMismatch,
            micIsolationActive,
            micIsolationOverride,
          })}
        </p>
      )}
    </SettingsSection>
  );
}

function MeetingFocusSetting({ locked }: { locked: boolean }) {
  const available =
    useDesktopRuntime() && navigator.userAgent.includes("Windows NT");

  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!available) {
      return;
    }

    let active = true;
    setLoadError("");
    voiceService
      .meetingFocusEnabled()
      .then((value) => {
        if (active) {
          setEnabled(value);
        }
      })
      .catch((error) => {
        if (active) {
          setLoadError(errorMessage(error));
        }
      });

    return () => {
      active = false;
    };
  }, [attempt, available]);

  async function change(next: boolean) {
    setSaving(true);

    try {
      await voiceService.setMeetingFocus(next);
      setEnabled(next);
    } catch (error) {
      toast.error("Couldn’t change meeting focus", {
        description: errorMessage(error),
      });
      setEnabled(null);
      setAttempt((count) => count + 1);
    } finally {
      setSaving(false);
    }
  }

  if (!available) {
    return null;
  }

  return (
    <SettingsSection title="Meeting Focus">
      {loadError ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-muted-foreground">
            Couldn’t read the focus setting. {loadError}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAttempt((count) => count + 1)}
          >
            Retry
          </Button>
        </div>
      ) : enabled === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading setting…
        </p>
      ) : (
        <ToggleRow
          id="meeting-focus"
          label="Quit AI apps while recording"
          description="Meetily quits ChatGPT (Codex), Claude, and Gemini on this PC when recording starts. Running desktop tasks can be interrupted. After recording, Meetily reopens the apps it closed."
          checked={enabled}
          disabled={locked || saving}
          onChange={change}
        />
      )}
    </SettingsSection>
  );
}

/** `get_recording_preferences`, shared by the Recording and General tabs. */
export function useRecordingPreferences() {
  const [preferences, setPreferences] = useState<RecordingPreferences | null>(
    null
  );

  useEffect(() => {
    voiceService
      .getRecordingPreferences()
      .then(setPreferences)
      .catch(async (error) => {
        console.error("get_recording_preferences failed:", error);

        const saveFolder = await voiceService
          .getDefaultRecordingsFolderPath()
          .catch(() => "");

        setPreferences({
          preferred_mic_device: null,
          preferred_system_device: null,
          save_folder: saveFolder,
        });
      });
  }, []);

  return { preferences, setPreferences };
}
