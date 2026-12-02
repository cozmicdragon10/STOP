-- Payments and fees are looked up by the attendance they belong to (the Completed assessments list reads each one's
-- payment comments; deleting or editing a check-in finds its rows). Without this each lookup read the whole table.
CREATE INDEX IF NOT EXISTS idx_financialtransactions_attendance ON FinancialTransactions (AttendanceId) WHERE AttendanceId IS NOT NULL;
