-- Backfill `content` for notes created before 003 (003 used `WHERE content IS NOT NULL` by mistake).
UPDATE notes SET content = body WHERE content IS NULL;
