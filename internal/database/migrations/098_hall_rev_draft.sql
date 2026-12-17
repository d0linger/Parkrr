-- Hallenansicht and layout editor (space-management redesign).
--
-- rev: a counter that every write of halls.geometry increments. A client sends
-- the revision it loaded; a mismatch is answered with 409 instead of silently
-- replacing what another session saved in the meantime.
--
-- draft_*: the layout editor works on a draft. The draft autosaves here, so it
-- survives a reload and a change of device, and becomes the live geometry only
-- through "Übernehmen". One draft per hall; draft_base_rev is the live revision
-- the draft started from.
--
-- All additive: existing halls get rev 0 and no draft.
ALTER TABLE halls ADD COLUMN IF NOT EXISTS rev            INTEGER NOT NULL DEFAULT 0;
ALTER TABLE halls ADD COLUMN IF NOT EXISTS draft_geometry JSONB;
ALTER TABLE halls ADD COLUMN IF NOT EXISTS draft_base_rev INTEGER;
ALTER TABLE halls ADD COLUMN IF NOT EXISTS draft_by       BIGINT;
ALTER TABLE halls ADD COLUMN IF NOT EXISTS draft_by_name  TEXT NOT NULL DEFAULT '';
ALTER TABLE halls ADD COLUMN IF NOT EXISTS draft_at       TIMESTAMPTZ;
