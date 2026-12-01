// Polygraph reports attached to results (routes/polygraphs.js, lib/polyReports.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isPolyReportType } = require('../lib/polyReports');
const { isAllowed: polygrapherAllowed } = require('../lib/polygrapherAccess');
const { isCounselorAllowed } = require('../lib/counselorAccess');

test('only PDFs and pictures are taken as polygraph reports', () => {
    assert.equal(isPolyReportType('application/pdf'), true);
    assert.equal(isPolyReportType('IMAGE/PNG'), true);
    assert.equal(isPolyReportType('text/html'), false);
    assert.equal(isPolyReportType('image/svg+xml'), false);
    assert.equal(isPolyReportType(''), false);
});

test('Polygraphers can attach and view reports; Counselors can only view them', () => {
    assert.equal(polygrapherAllowed('POST', '/api/polygraphs/results/42/report'), true);
    assert.equal(polygrapherAllowed('GET', '/api/attachments/7'), true);
    assert.equal(isCounselorAllowed('POST', '/api/polygraphs/results/42/report'), false);
    assert.equal(isCounselorAllowed('GET', '/api/attachments/7'), true);
});
