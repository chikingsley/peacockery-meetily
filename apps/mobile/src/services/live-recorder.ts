import { Directory, File, Paths } from "expo-file-system";

import { getPcmRecorderModule } from "../../modules/pcm-recorder";
import {
  createMeeting,
  deleteMeeting,
  finishMeeting,
  insertTranscriptRow,
} from "../db/database";
import {
  FRAME_DURATION_SECONDS,
  LiveRecordingControllerCore,
  type DiscardLiveRecordingResult,
  type LivePreviewState,
  type LiveRecorderCallbacks,
  type LiveRecorderDeps,
  type LiveSessionStatus,
  type PcmRecorderLike,
  type StopLiveRecordingResult,
} from "./live-recorder-core";
import {
  clearLiveTranslationsForMeeting,
  prefetchCommittedLine,
} from "./translations";
import {
  cleanupDiscardedMeetingVoiceprints,
  identifyMeetingSpeakers,
} from "./voiceprints";

export {
  FRAME_DURATION_SECONDS,
  LiveRecordingControllerCore,
  type DiscardLiveRecordingResult,
  type LivePreviewState,
  type LiveRecorderCallbacks,
  type LiveRecorderDeps,
  type LiveSessionStatus,
  type PcmRecorderLike,
  type StopLiveRecordingResult,
};

function defaultExpoDeps(): LiveRecorderDeps {
  return {
    prepareAudioPath: (meetingId: string) => {
      const recordingsDir = new Directory(Paths.document, "recordings");
      if (!recordingsDir.exists) {
        recordingsDir.create({ intermediates: true });
      }
      const wavFile = new File(recordingsDir, `${meetingId}.wav`);
      return wavFile.uri;
    },
    deleteAudioFile: async (audioPath: string) => {
      if (!audioPath) return;
      const uri = audioPath.startsWith("file://")
        ? audioPath
        : `file://${audioPath}`;
      const file = new File(uri);
      if (file.exists) {
        file.delete();
      }
    },
    getRecorder: () => getPcmRecorderModule(),
    createMeeting,
    finishMeeting,
    deleteMeeting,
    insertTranscriptRow,
    prefetchCommittedLine,
    clearLiveTranslationsForMeeting,
    cleanupDiscardedVoiceprints: cleanupDiscardedMeetingVoiceprints,
    identifyMeetingSpeakers,
  };
}

export class LiveRecordingController extends LiveRecordingControllerCore {
  constructor(
    callbacks: LiveRecorderCallbacks,
    deps?: Partial<LiveRecorderDeps>
  ) {
    super(callbacks, { ...defaultExpoDeps(), ...deps });
  }
}
