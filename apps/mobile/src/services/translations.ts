import {
  getCachedTranslationFromDb,
  saveTranslationToDb,
} from "../db/database";
import {
  clearLiveTranslationsForMeeting,
  configureTranslationDb,
  getMemoryCachedTranslation,
  isMeetingDiscarded,
  prefetchCommittedLine,
  rememberTranslatedCaption,
  translateCommittedCaption,
} from "./translations-core";

configureTranslationDb({
  getCachedTranslationFromDb,
  saveTranslationToDb,
});

export {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";
export {
  clearLiveTranslationsForMeeting,
  getMemoryCachedTranslation,
  isMeetingDiscarded,
  prefetchCommittedLine,
  rememberTranslatedCaption,
  translateCommittedCaption,
};
