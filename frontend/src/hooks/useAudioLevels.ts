import { useCallback, useEffect, useRef, useState } from "react";

import { SYSTEM_SILENCE_WARN_SECONDS } from "@/lib/live-transcript";
import { voiceService } from "@/services/voiceService";
import type { AudioLevels } from "@/types/voice";

const SILENT: AudioLevels = { mic: 0, system: 0, system_silent_seconds: 0 };

/** Rounded warning seconds when system silence exceeds the threshold; 0 otherwise. */
export function nextSystemSilenceSeconds(levels: AudioLevels): number {
  return levels.system_silent_seconds > SYSTEM_SILENCE_WARN_SECONDS
    ? Math.round(levels.system_silent_seconds)
    : 0;
}

/**
 * Subscribe to `audio-levels` while `active` and the document is visible.
 * Avoids 10 Hz React state updates when the window is hidden/minimized.
 */
function useSubscribedAudioLevels(
  active: boolean,
  onLevels: (levels: AudioLevels) => void,
  onInactive: () => void
) {
  useEffect(() => {
    if (!active) {
      onInactive();

      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const isHidden = () => typeof document !== "undefined" && document.hidden;
    let hidden = isHidden();

    const handleVisibilityChange = () => {
      hidden = isHidden();

      if (hidden) {
        onInactive();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    voiceService
      .onAudioLevels((payload) => {
        if (!hidden) {
          onLevels(payload);
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch((error) =>
        console.error("Native event synchronization failed", error)
      );

    return () => {
      cancelled = true;
      unlisten?.();

      if (typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          handleVisibilityChange
        );
      }
    };
  }, [active, onInactive, onLevels]);
}

/**
 * Subscribe to `audio-levels` while `active` and the document is visible without forcing React
 * state updates (ideal for ref-driven LED meters and canvas visualizers).
 */
export function useAudioLevelsCallback(
  active: boolean,
  onLevels: (levels: AudioLevels) => void,
  onInactive: () => void
) {
  useSubscribedAudioLevels(active, onLevels, onInactive);
}

/** Latest `audio-levels` payload while `active` and visible; zeros otherwise. */
export function useAudioLevels(active: boolean): AudioLevels {
  const [levels, setLevels] = useState<AudioLevels>(SILENT);

  const handleInactive = useCallback(() => setLevels(SILENT), []);

  useSubscribedAudioLevels(active, setLevels, handleInactive);

  return levels;
}

/** Whole seconds of system audio silence past the warning threshold (0 when healthy). */
export function useSystemSilenceSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  const secondsRef = useRef(0);

  const handleLevels = useCallback((payload: AudioLevels) => {
    const next = nextSystemSilenceSeconds(payload);

    if (next !== secondsRef.current) {
      secondsRef.current = next;
      setSeconds(next);
    }
  }, []);

  const handleInactive = useCallback(() => {
    if (secondsRef.current !== 0) {
      secondsRef.current = 0;
      setSeconds(0);
    }
  }, []);

  useSubscribedAudioLevels(active, handleLevels, handleInactive);

  return seconds;
}
