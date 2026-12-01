// Polygraph report files attached to a result: a PDF or a picture, so View Report can always open it in the browser.
// Mirrors backend/lib/polyReports.js (backend/test/sharedRules.test.js checks they match).
export const POLY_REPORT_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];
export const POLY_REPORT_ACCEPT = '.pdf,.png,.jpg,.jpeg,.gif,.webp,.bmp';
export const POLY_REPORT_MAX_BYTES = 25 * 1024 * 1024;

// Why a chosen report file can't be used, or '' when it can
export const polyReportFileProblem = (file: { type: string; size: number }): string => {
  if (!POLY_REPORT_TYPES.includes(file.type.toLowerCase())) return 'The polygraph report must be a PDF or a picture (PNG, JPG, GIF, WebP or BMP).';
  if (file.size === 0) return 'That file is empty.';
  if (file.size > POLY_REPORT_MAX_BYTES) return 'The polygraph report is larger than 25 MB.';
  return '';
};
