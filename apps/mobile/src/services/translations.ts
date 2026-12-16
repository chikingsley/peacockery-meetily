import {
  getCachedTranslationFromDb,
  saveTranslationToDb,
} from "../db/database";
import {
  clearLiveTranslationsForMeeting,
  clearTranslationsForTexts,
  configureTranslationDb,
  getMemoryCachedTranslation,
  isMeetingDiscarded,
  prefetchCommittedLine,
  rememberLiveInterimTranslation,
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
  clearTranslationsForTexts,
  getMemoryCachedTranslation,
  isMeetingDiscarded,
  prefetchCommittedLine,
  rememberLiveInterimTranslation,
  rememberTranslatedCaption,
  translateCommittedCaption,
};
