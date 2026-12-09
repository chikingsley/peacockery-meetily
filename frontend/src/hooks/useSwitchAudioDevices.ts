"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useConfig } from "@/contexts/ConfigContext";
import type { SelectedDevices } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { selectionLabel } from "@/lib/audio-devices";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { AudioDevice, RecordingPreferences } from "@/types/voice";

/**
 * Persists selected audio devices and immediately hot-swaps streams when a recording is active.
 * Shared by the live recording audio popover, silence alert quick-fix, and Settings → Recording.
 */
export function useSwitchAudioDevices() {
  const { isRecording, isStopping } = useRecordingState();
  const { setSelectedDevices } = useConfig();
  const [switching, setSwitching] = useState(false);

  const switchAudioDevices = useCallback(
    async (
      devices: SelectedDevices,
      available: AudioDevice[],
      existingPrefs?: RecordingPreferences | null
    ): Promise<RecordingPreferences | null> => {
      setSwitching(true);
      setSelectedDevices(devices);

      const live = isRecording && !isStopping;

      try {
        const base =
          existingPrefs ?? (await voiceService.getRecordingPreferences());

        const next: RecordingPreferences = {
          ...base,
          preferred_mic_device: devices.micDevice,
          preferred_system_device: devices.systemDevice,
        };

        await voiceService.setRecordingPreferences(next);

        if (live) {
          await voiceService.switchRecordingDevices(
            devices.micDevice,
            devices.systemDevice
          );
          toast.success("Switched live recording devices", {
            description: `Microphone: ${selectionLabel(devices.micDevice, available)} · System: ${selectionLabel(devices.systemDevice, available)}`,
          });
        } else {
          toast.success("Devices saved", {
            description: `Microphone: ${selectionLabel(devices.micDevice, available)} · System: ${selectionLabel(devices.systemDevice, available)}`,
          });
        }

        return next;
      } catch (error) {
        toast.error(
          live
            ? "Failed to switch live recording devices"
            : "Failed to save devices",
          {
            description: errorMessage(error),
          }
        );

        return null;
      } finally {
        setSwitching(false);
      }
    },
    [isRecording, isStopping, setSelectedDevices]
  );

  return { switchAudioDevices, switching };
}
