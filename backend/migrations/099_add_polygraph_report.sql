-- The examiner's polygraph report for a result. The file itself is one of the client's attachments (so it also shows on
-- the Attachments tab); deleting that attachment just unlinks it from the result.
ALTER TABLE PolygraphResults ADD COLUMN IF NOT EXISTS ReportAttachmentId INT REFERENCES ClientAttachments(AttachmentId) ON DELETE SET NULL;
