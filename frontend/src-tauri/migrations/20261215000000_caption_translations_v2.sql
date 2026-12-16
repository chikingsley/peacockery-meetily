CREATE TABLE IF NOT EXISTS caption_translations_v2 (
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    source_text TEXT NOT NULL,
    translated_text TEXT NOT NULL,
    PRIMARY KEY (source_lang, target_lang, source_text)
);
INSERT OR IGNORE INTO caption_translations_v2(source_lang, target_lang, source_text, translated_text)
SELECT source_lang, 'en', source_text, english FROM caption_translations;
