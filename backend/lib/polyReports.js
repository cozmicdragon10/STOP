// Polygraph reports attached to a result (PolygraphResults.ReportAttachmentId). The file is saved as one of the
// client's attachments. Only types the browser can show are taken, so View Report always opens it; this mirrors
// POLY_REPORT_TYPES in frontend/src/utils/polyReports.ts.
const POLY_REPORT_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];
const POLY_REPORT_MAX_BYTES = 25 * 1024 * 1024;

const isPolyReportType = (contentType) => POLY_REPORT_TYPES.includes(String(contentType || '').toLowerCase());

module.exports = { POLY_REPORT_TYPES, POLY_REPORT_MAX_BYTES, isPolyReportType };
