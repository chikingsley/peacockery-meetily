"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useConfig } from "@/contexts/ConfigContext";
import type { SelectedDevices } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { selectionLabel, systemSourceLabel } from "@/lib/audio-devices";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { AudioDevice, RecordingPreferences } from "@/types/voice";

/**
 * Persists selected audio devices via atomic device-only merge (`set_preferred_audio_devices`,
 * never overwriting concurrent `mic_isolation` changes) and hot-swaps streams when recording.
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
      _existingPrefs?: RecordingPreferences | null
    ): Promise<RecordingPreferences | null> => {
      setSwitching(true);

      const live = isRecording && !isStopping;

      try {
        if (live) {
          await voiceService.switchRecordingDevices(
            devices.micDevice,
            devices.systemDevice
          );
        }

        const saved = await voiceService.setPreferredAudioDevices(
          devices.micDevice,
          devices.systemDevice
        );

        setSelectedDevices({
          micDevice: saved.preferred_mic_device,
          systemDevice: saved.preferred_system_device,
        });

        const description = `Microphone: ${selectionLabel(saved.preferred_mic_device, available)} · System: ${systemSourceLabel(saved.preferred_system_device, available)}`;

        if (live) {
          toast.success("Switched live recording devices", { description });
        } else {
          toast.success("Devices saved", { description });
        }

        return saved;
      } catch (error) {
        try {
          const actual = await voiceService.getRecordingPreferences();
          setSelectedDevices({
            micDevice: actual.preferred_mic_device,
            systemDevice: actual.preferred_system_device,
          });
        } catch {
          // Keep current selectedDevices if re-reading preferences fails.
        }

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
