-- Down Migration 014: Rollback 6-Stage Media & IT Tracking (Non-production development use only)

BEGIN;

ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_status_history;

UPDATE nfas
SET media_it_status = CASE
    WHEN media_it_status IN ('poster_received', 'pending_media_review', 'scheduled_espro', 'scheduled_campus_displays', 'website_publication_pending') THEN 'in_review'
    WHEN media_it_status = 'completed' THEN 'processed'
    ELSE media_it_status
END
WHERE media_it_status NOT IN ('not_sent', 'notified', 'in_review', 'processed');

ALTER TABLE nfas DROP CONSTRAINT IF EXISTS nfas_media_it_status_check;
ALTER TABLE nfas ADD CONSTRAINT nfas_media_it_status_check
    CHECK (media_it_status IN ('not_sent', 'notified', 'in_review', 'processed'));

COMMIT;

