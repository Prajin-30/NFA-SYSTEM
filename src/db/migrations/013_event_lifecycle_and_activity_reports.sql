-- Migration 013: Complete Connected Institutional NFA Lifecycle
-- Adds:
--   1. Resource person profile fields (presentation_title, profile_bio, optional bank details)
--   2. Supporting documents, Approved Poster Upload & Gate, Media & IT Processing, Activity Report status columns on NFAs
--   3. Media & IT Support notification delivery & retry tracking table (with deduplication)
--   4. Event Activity Reports table (1:1 unique per NFA with versioning & verification)
--   5. Activity Report Annexures table (with GPS EXIF metadata audit fields & cascade delete)
-- Safe, additive, backward-compatible migration preserving all existing institutional records.

BEGIN;

-- 1. Enhance resource_person_bank_details for multiple resource person profiles + optional bank details
ALTER TABLE resource_person_bank_details ADD COLUMN IF NOT EXISTS presentation_title TEXT;
ALTER TABLE resource_person_bank_details ADD COLUMN IF NOT EXISTS profile_bio TEXT;
ALTER TABLE resource_person_bank_details ADD COLUMN IF NOT EXISTS has_bank_details BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE resource_person_bank_details ALTER COLUMN account_holder_name DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN bank_name DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN encrypted_account_number DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN iv DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN auth_tag DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN masked_account_number DROP NOT NULL;
ALTER TABLE resource_person_bank_details ALTER COLUMN ifsc_code DROP NOT NULL;

-- 2. Enhance nfas table with separate lifecycle statuses (never mixed with financial approval status)
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS supporting_documents JSONB DEFAULT '[]'::jsonb;

-- Poster workflow (defaults to 'not_required' for existing historical/purchase NFAs; set to 'pending_upload' on final approval of Event NFAs)
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS poster_status TEXT NOT NULL DEFAULT 'not_required';
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS poster_attachment JSONB;
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS poster_submitted_at TIMESTAMPTZ;
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS poster_submitted_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL;

-- Media & IT Processing status
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_status TEXT NOT NULL DEFAULT 'not_sent';
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_processed_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL;
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_processed_by_name TEXT;
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_processed_at TIMESTAMPTZ;
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS media_it_remarks TEXT;

-- Activity Report Submission & Verification statuses (separate from approval & completion statuses)
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS activity_report_status TEXT NOT NULL DEFAULT 'not_started';
ALTER TABLE nfas ADD COLUMN IF NOT EXISTS activity_report_verification_status TEXT NOT NULL DEFAULT 'not_submitted';

-- Expand event_completion_status check to include in_progress and pending_verification
ALTER TABLE nfas DROP CONSTRAINT IF EXISTS nfas_event_completion_status_check;
ALTER TABLE nfas ADD CONSTRAINT nfas_event_completion_status_check
    CHECK (event_completion_status IN ('not_started', 'scheduled', 'in_progress', 'pending_verification', 'completed', 'cancelled'));

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nfas_poster_status_check') THEN
        ALTER TABLE nfas ADD CONSTRAINT nfas_poster_status_check
        CHECK (poster_status IN ('not_required', 'pending_upload', 'submitted'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nfas_media_it_status_check') THEN
        ALTER TABLE nfas ADD CONSTRAINT nfas_media_it_status_check
        CHECK (media_it_status IN ('not_sent', 'notified', 'in_review', 'processed'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nfas_activity_report_status_check') THEN
        ALTER TABLE nfas ADD CONSTRAINT nfas_activity_report_status_check
        CHECK (activity_report_status IN ('not_started', 'draft', 'submitted', 'returned'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nfas_activity_report_verification_check') THEN
        ALTER TABLE nfas ADD CONSTRAINT nfas_activity_report_verification_check
        CHECK (activity_report_verification_status IN ('not_submitted', 'pending', 'verified', 'returned'));
    END IF;
END $$;

-- 3. Media & IT Support Email Notification Tracking Table
CREATE TABLE IF NOT EXISTS media_it_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nfa_id UUID NOT NULL REFERENCES nfas(id) ON DELETE CASCADE,
    nfa_ref_no TEXT NOT NULL,
    poster_hash TEXT NOT NULL,
    recipient_group TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    body_html TEXT,
    poster_filename TEXT,
    poster_storage_path TEXT,
    delivery_status TEXT NOT NULL DEFAULT 'queued' CHECK (
        delivery_status IN ('queued', 'sent', 'delivered', 'mock_delivered', 'failed')
    ),
    provider TEXT NOT NULL DEFAULT 'mock',
    provider_message_id TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    failure_reason TEXT,
    queued_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    sent_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    last_attempt_at TIMESTAMPTZ,
    triggered_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_media_it_notif_nfa_id ON media_it_notifications(nfa_id);
CREATE INDEX IF NOT EXISTS idx_media_it_notif_dedupe ON media_it_notifications(nfa_id, poster_hash);
CREATE INDEX IF NOT EXISTS idx_media_it_notif_status ON media_it_notifications(delivery_status);

-- 4. Event Activity Reports Table (Strict 1:1 per NFA with Version & History)
CREATE TABLE IF NOT EXISTS event_activity_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nfa_id UUID NOT NULL UNIQUE REFERENCES nfas(id) ON DELETE CASCADE,
    nfa_ref_no TEXT NOT NULL,
    department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
    school_id UUID REFERENCES schools(id) ON DELETE SET NULL,
    financial_year_id UUID REFERENCES financial_years(id) ON DELETE SET NULL,
    version INTEGER NOT NULL DEFAULT 1,
    submission_status TEXT NOT NULL DEFAULT 'draft' CHECK (
        submission_status IN ('draft', 'submitted', 'returned')
    ),
    verification_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (
        verification_status IN ('not_submitted', 'pending', 'verified', 'returned')
    ),
    -- Auto-populated & verified institutional header / General Information
    school_name TEXT,
    department_name TEXT,
    activity_type TEXT,
    activity_title TEXT,
    event_dates TEXT,
    event_time TEXT,
    venue TEXT,
    collaboration_sponsor TEXT,
    -- Resource persons snapshot (multiple speakers preserved independently)
    resource_persons JSONB DEFAULT '[]'::jsonb,
    -- Participant's Profile
    participant_types JSONB DEFAULT '[]'::jsonb,
    participant_counts JSONB DEFAULT '{}'::jsonb,
    total_participants INTEGER,
    -- SDG Alignment (auto-populated SDGs + faculty-entered actual impact per goal)
    sdg_alignments JSONB DEFAULT '[]'::jsonb,
    -- Synopsis of the Activity
    highlights JSONB DEFAULT '[]'::jsonb,
    key_takeaways JSONB DEFAULT '[]'::jsonb,
    activity_summary TEXT,
    follow_up_plan TEXT,
    -- Report Prepared by
    rapporteur_name TEXT,
    rapporteur_email TEXT,
    rapporteur_contact TEXT,
    rapporteur_signature TEXT,
    -- Execution date / remarks
    actual_completion_date DATE,
    -- Submission & Verification Metadata
    created_by UUID NOT NULL REFERENCES user_profiles(id) ON DELETE RESTRICT,
    submitted_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
    submitted_at TIMESTAMPTZ,
    verified_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
    verified_by_name TEXT,
    verified_by_role TEXT,
    verified_at TIMESTAMPTZ,
    verification_remarks TEXT,
    return_reason TEXT,
    submission_history JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_activity_reports_nfa_id ON event_activity_reports(nfa_id);
CREATE INDEX IF NOT EXISTS idx_activity_reports_dept_id ON event_activity_reports(department_id);
CREATE INDEX IF NOT EXISTS idx_activity_reports_school_id ON event_activity_reports(school_id);
CREATE INDEX IF NOT EXISTS idx_activity_reports_fy_id ON event_activity_reports(financial_year_id);
CREATE INDEX IF NOT EXISTS idx_activity_reports_verification ON event_activity_reports(verification_status);

-- 5. Activity Report Annexures Table (All 7 institutional categories + GPS EXIF Audit)
CREATE TABLE IF NOT EXISTS activity_report_annexures (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    activity_report_id UUID NOT NULL REFERENCES event_activity_reports(id) ON DELETE CASCADE,
    nfa_id UUID NOT NULL REFERENCES nfas(id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK (
        category IN (
            'speaker_profile',
            'geotagged_photo',
            'event_poster',
            'attendance_list',
            'feedback_analysis',
            'impact_analysis',
            'supporting_document'
        )
    ),
    sub_label TEXT,
    caption TEXT,
    file_id TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    file_hash TEXT,
    mime_type TEXT NOT NULL,
    -- Geotagged Photo EXIF Inspection Metadata (never fabricated)
    has_gps BOOLEAN,
    gps_latitude DOUBLE PRECISION,
    gps_longitude DOUBLE PRECISION,
    gps_status TEXT CHECK (gps_status IS NULL OR gps_status IN ('verified_gps', 'missing_gps', 'not_applicable')),
    camera_model TEXT,
    captured_at TEXT,
    uploaded_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_annexures_report_id ON activity_report_annexures(activity_report_id);
CREATE INDEX IF NOT EXISTS idx_annexures_nfa_id ON activity_report_annexures(nfa_id);
CREATE INDEX IF NOT EXISTS idx_annexures_category ON activity_report_annexures(category);

-- 6. Expand audit_logs entity_type CHECK constraint
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_entity_type_check;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_entity_type_check
    CHECK (entity_type IN (
        'nfa', 'project', 'department_budget', 'excel_sync',
        'user_account', 'bank_detail', 'purchase_invoice', 'event_revenue',
        'event_poster', 'media_it_notification', 'activity_report'
    ));

-- 7. Enable Row Level Security (RLS) on new tables
ALTER TABLE media_it_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_activity_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_report_annexures ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    tbl text;
    tables text[] := ARRAY['media_it_notifications', 'event_activity_reports', 'activity_report_annexures'];
BEGIN
    FOREACH tbl IN ARRAY tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I_backend_all ON %I;', tbl, tbl);
        EXECUTE format('CREATE POLICY %I_backend_all ON %I FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);', tbl, tbl);
    END LOOP;
END $$;

-- Authenticated direct-read RLS (strictly scoped to creator or verified institutional roles)
DROP POLICY IF EXISTS event_activity_reports_auth_read ON event_activity_reports;
CREATE POLICY event_activity_reports_auth_read ON event_activity_reports
    FOR SELECT TO authenticated
    USING (
        auth.uid() = created_by
        OR verification_status = 'verified'
        OR EXISTS (
            SELECT 1 FROM user_profiles
            WHERE user_profiles.id = auth.uid()
              AND user_profiles.role IN ('hod', 'dean', 'associate_dean', 'deans_office', 'director', 'finance', 'finance_head', 'super_admin')
        )
    );

DROP POLICY IF EXISTS activity_report_annexures_auth_read ON activity_report_annexures;
CREATE POLICY activity_report_annexures_auth_read ON activity_report_annexures
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM event_activity_reports r
            WHERE r.id = activity_report_annexures.activity_report_id
              AND (
                  r.created_by = auth.uid()
                  OR r.verification_status = 'verified'
                  OR EXISTS (
                      SELECT 1 FROM user_profiles
                      WHERE user_profiles.id = auth.uid()
                        AND user_profiles.role IN ('hod', 'dean', 'associate_dean', 'deans_office', 'director', 'finance', 'finance_head', 'super_admin')
                  )
              )
        )
    );

DROP POLICY IF EXISTS media_it_notifications_admin_read ON media_it_notifications;
CREATE POLICY media_it_notifications_admin_read ON media_it_notifications
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM user_profiles
            WHERE user_profiles.id = auth.uid()
              AND user_profiles.role IN ('super_admin', 'it_admin', 'director', 'dean', 'associate_dean', 'deans_office')
        )
    );

COMMIT;
