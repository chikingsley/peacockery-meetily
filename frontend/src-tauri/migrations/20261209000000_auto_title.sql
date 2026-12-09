-- 1 when a meeting started with an auto-generated placeholder or call title that
-- post-call review may refine once the transcript is analyzed; 0 = authoritative.
ALTER TABLE meetings ADD COLUMN auto_title INTEGER NOT NULL DEFAULT 0;
