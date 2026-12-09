import { AlertTriangle, Copy } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";

import { AudioDeviceWarning } from "@/components/AudioDeviceWarning";
import { LiveStatusBadges } from "@/components/LiveStatusBadges";
import { RecordingStatusBar } from "@/components/RecordingStatusBar";
import { Button } from "@/components/ui/button";
import { useConfig } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useTranscripts } from "@/contexts/TranscriptContext";
import { useAudioDeviceCheck } from "@/hooks/useAudioDeviceCheck";
import { useSystemSilenceSeconds } from "@/hooks/useAudioLevels";
import { useSwitchAudioDevices } from "@/hooks/useSwitchAudioDevices";
import { CHROME_APP_SELECTION } from "@/lib/audio-devices";
import { byChannel } from "@/lib/live-transcript";
import { voiceService } from "@/services/voiceService";

import { LiveQuickSettings } from "./LiveQuickSettings";
import { LiveTranscriptView } from "./LiveTranscriptView";

/** Isolated alert so 10 Hz audio-level ticks never re-render TranscriptPanel or LiveTranscriptView. */
function SystemSilenceAlert({ active }: { active: boolean }) {
  const silentSeconds = useSystemSilenceSeconds(active);
  const { selectedDevices } = useConfig();
  const { switchAudioDevices, switching } = useSwitchAudioDevices();

  if (silentSeconds <= 0) {
    return null;
  }

  const onChrome = selectedDevices.systemDevice === CHROME_APP_SELECTION;

  const switchToChrome = async () => {
    const devices = await voiceService.getAudioDevices().catch(() => []);
    await switchAudioDevices(
      { ...selectedDevices, systemDevice: CHROME_APP_SELECTION },
      devices
    );
  };

  return (
    <div
      role="alert"
      className="mx-auto mt-3 flex max-w-[750px] flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 p-2.5 text-sm text-warning"
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
        <span>
          No call/system audio detected for {silentSeconds} s. Switch the source
          in the audio strip below or{" "}
          <Link
            href="/settings?tab=recording"
            className="font-medium underline"
          >
            Settings
          </Link>
          .
        </span>
      </div>
      {!onChrome && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={switching}
          onClick={() => void switchToChrome()}
        >
          Switch to Chrome audio
        </Button>
      )}
    </div>
  );
}

/** Live transcript of the current recording, with the live model, session status and copy. */
export function TranscriptPanel() {
  const {
    lines,
    interims,
    liveStatus,
    transcriptContainerRef,
    copyTranscript,
  } = useTranscripts();

  const { meetingId, isRecording, isPaused, isStopping } = useRecordingState();
  const { voiceSettings } = useConfig();

  const { check, isChecking, hasMicrophone, hasSystemAudio } =
    useAudioDeviceCheck();

  const interimLines = useMemo(() => byChannel(interims), [interims]);

  return (
    <div
      ref={transcriptContainerRef}
      className="flex w-full flex-col overflow-y-auto border-r border-border bg-background"
    >
      <div className="sticky top-0 z-20 border-b border-border bg-background px-4 py-3">
        <div className="flex flex-wrap items-center justify-center gap-3">
          {isRecording && <RecordingStatusBar isPaused={isPaused} />}
          <LiveQuickSettings isRecording={isRecording} />
          {isRecording && <LiveStatusBadges liveStatus={liveStatus} />}
          {lines.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={copyTranscript}
              title="Copy transcript"
            >
              <Copy />
              <span className="hidden md:inline">Copy</span>
            </Button>
          )}
        </div>
        <SystemSilenceAlert active={isRecording && !isPaused} />
      </div>

      {!isRecording && !isChecking && (
        <div className="flex justify-center px-4 pt-4">
          <AudioDeviceWarning
            hasMicrophone={hasMicrophone}
            hasSystemAudio={hasSystemAudio}
            onRecheck={check}
            isRechecking={isChecking}
          />
        </div>
      )}

      <div className="pb-28">
        <div className="flex justify-center">
          <div className="w-2/3 max-w-[750px]">
            <LiveTranscriptView
              meetingId={meetingId}
              lines={lines}
              interims={interimLines}
              isRecording={isRecording}
              isPaused={isPaused}
              isStopping={isStopping}
              liveEnabled={voiceSettings?.live_enabled ?? true}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
