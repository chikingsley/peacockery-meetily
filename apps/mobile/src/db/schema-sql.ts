/**
 * Pure SQLite schema maintenance & cleanup SQL shared between the Expo SQLite
 * runtime (`database.ts`) and Bun unit tests (`database-cleanup.test.ts`).
 */

export const CAPTION_TRANSLATIONS_UPSERT_SQL = `INSERT INTO caption_translations_v2 (source_lang, target_lang, source_text, translated_text, meeting_id)
 VALUES (?, ?, ?, ?, ?)
 ON CONFLICT(source_lang, target_lang, source_text)
 DO UPDATE SET
   translated_text = excluded.translated_text,
   meeting_id = CASE
     WHEN caption_translations_v2.meeting_id IS NULL THEN excluded.meeting_id
     WHEN excluded.meeting_id IS NULL THEN NULL
     WHEN caption_translations_v2.meeting_id = excluded.meeting_id THEN caption_translations_v2.meeting_id
     ELSE NULL
   END`;

export const DELETE_MEETING_SQL_STEPS: readonly string[] = [
  "DELETE FROM caption_translations_v2 WHERE meeting_id = ?",
  "DELETE FROM voiceprints WHERE source_id = ?",
  "DELETE FROM meetings WHERE id = ?",
];

export const VOICEPRINT_LEGACY_NORMALIZATION_SQL: readonly string[] = [
  `DELETE FROM voiceprints
   WHERE LOWER(TRIM(speaker_label)) = 'turn:chi'
     AND (
       EXISTS (
         SELECT 1 FROM voiceprints AS dup
         WHERE dup.source_id = voiceprints.source_id
           AND dup.source_kind = voiceprints.source_kind
           AND LOWER(TRIM(dup.speaker_label)) = 'turn:chi ejimofor'
       )
       OR rowid NOT IN (
         SELECT MIN(rowid) FROM voiceprints
         WHERE LOWER(TRIM(speaker_label)) = 'turn:chi'
         GROUP BY source_id, source_kind
       )
     )`,
  `UPDATE voiceprints
   SET speaker_label = 'turn:Chi Ejimofor',
       speaker_name = 'Chi Ejimofor'
   WHERE LOWER(TRIM(speaker_label)) = 'turn:chi'`,
  `DELETE FROM voiceprints
   WHERE LOWER(TRIM(speaker_label)) = 'chi'
     AND (
       EXISTS (
         SELECT 1 FROM voiceprints AS dup
         WHERE dup.source_id = voiceprints.source_id
           AND dup.source_kind = voiceprints.source_kind
           AND LOWER(TRIM(dup.speaker_label)) = 'chi ejimofor'
       )
       OR rowid NOT IN (
         SELECT MIN(rowid) FROM voiceprints
         WHERE LOWER(TRIM(speaker_label)) = 'chi'
         GROUP BY source_id, source_kind
       )
     )`,
  `UPDATE voiceprints
   SET speaker_label = 'Chi Ejimofor',
       speaker_name = 'Chi Ejimofor'
   WHERE LOWER(TRIM(speaker_label)) = 'chi'`,
  `UPDATE voiceprints
   SET speaker_name = 'Chi Ejimofor'
   WHERE LOWER(TRIM(speaker_name)) IN (
     'chi',
     'chi ejimofor',
     'chibuzor',
     'chibuzor ejimofor',
     'simon',
     'simon peacocks'
   )
     AND speaker_name != 'Chi Ejimofor'`,
];
