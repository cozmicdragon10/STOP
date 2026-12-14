-- Case note category 'Old System Internal': old-system account entries that the first import showed as attendance
-- (lib/oldLedger.js accountNoteCategory). The office's own records, so the monthly PO reports leave them out
-- (routes/agentReports.js). import/markOldInternalNotes.js moves the notes import/fixAccountAttendance.js added.
ALTER TABLE Notes DROP CONSTRAINT IF EXISTS notes_category_check;
ALTER TABLE Notes ADD CONSTRAINT notes_category_check CHECK (Category IN (
    'Therapist', 'Admin', 'Call-In', 'Polygraph', 'Attendance', 'Discharge', 'Activation', 'Group Cancel', 'Group Reschedule',
    'Assessment', 'Bus Pass', 'Old System Internal'));
