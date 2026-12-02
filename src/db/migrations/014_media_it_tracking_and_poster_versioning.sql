-- Migration 014: 6-Stage Media & IT Processing Tracker & Status Audit History
-- Strictly additive, backward-compatible migration preserving all existing NFA & financial records.

BEGIN;

-- 1. Add immutable status history log on nfas for Media & IT processing transitions
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_status_history JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Expand media_it_status CHECK constraint to support all 6 institutional Media & IT stages
--    while preserving existing legacy values ('not_sent', 'notified', 'in_review', 'processed')
ALTER TABLE nfas DROP CONSTRAINT IF EXISTS nfas_media_it_status_check;
ALTER TABLE nfas ADD CONSTRAINT nfas_media_it_status_check
    CHECK (media_it_status IN (
        'not_sent',
        'notified',
        'in_review',
        'processed',
        'poster_received',
        'pending_media_review',
        'scheduled_espro',
        'scheduled_campus_displays',
        'website_publication_pending',
        'completed'
    ));

COMMIT;

