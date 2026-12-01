-- Down Migration 013: Rollback Event Lifecycle & Activity Reports
-- Strictly for non-production development rollback testing only.

BEGIN;

DROP TABLE IF EXISTS activity_report_annexures CASCADE;
DROP TABLE IF EXISTS event_activity_reports CASCADE;
DROP TABLE IF EXISTS media_it_notifications CASCADE;

ALTER TABLE nfas DROP COLUMN IF EXISTS activity_report_verification_status;
ALTER TABLE nfas DROP COLUMN IF EXISTS activity_report_status;
ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_remarks;
ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_processed_at;
ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_processed_by_name;
ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_processed_by;
ALTER TABLE nfas DROP COLUMN IF EXISTS media_it_status;
ALTER TABLE nfas DROP COLUMN IF EXISTS poster_submitted_by;
ALTER TABLE nfas DROP COLUMN IF EXISTS poster_submitted_at;
ALTER TABLE nfas DROP COLUMN IF EXISTS poster_attachment;
ALTER TABLE nfas DROP COLUMN IF EXISTS poster_status;
ALTER TABLE nfas DROP COLUMN IF EXISTS supporting_documents;

ALTER TABLE resource_person_bank_details DROP COLUMN IF EXISTS has_bank_details;
ALTER TABLE resource_person_bank_details DROP COLUMN IF EXISTS profile_bio;
ALTER TABLE resource_person_bank_details DROP COLUMN IF EXISTS presentation_title;

COMMIT;
