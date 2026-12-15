// Attaches the old system's polygraph report files to the imported polygraph results. Run after importPolygraphs.js.
// Can only be committed once.
//
//   node import/importPolyReports.js [folder] [--commit]    dry run unless --commit
//        folder defaults to D:\DataImports (reads ClientPolygraphs.csv there and the files in <folder>\PolygraphReports)
//
// The old ClientPolygraphs.PolyFileName is the report's file name, usually without its extension. importPolygraphs.js kept
// it in the result's notes as "Old file: <name>.", so each old row is matched to its result by client, date and that note.
// A file is found by its full name, then by name without extension, then by letters and digits only (ignores spaces,
// commas and underscores). When a name has several files (a .doc and its .pdf), the PDF or picture is used. Only types
// View Report can show are attached (lib/polyReports.js); Word and other files are listed, not attached.
// Each file becomes one of the client's attachments (UploadedBy 'Data Import') linked by PolygraphResults.ReportAttachmentId;
// two old rows for the same client and file share one attachment. Everything not attached is written to
// <folder>\PolygraphReports_NotAttached.csv.
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { readCsv, text, num, date, ensureNotImported, logImport, runImport } = require('./csv');
const { POLY_REPORT_MAX_BYTES } = require('../lib/polyReports');

const args = process.argv.slice(2);
const COMMIT = args.includes('--commit');
const FOLDER = args.find(a => !a.startsWith('--')) || 'D:\\DataImports';
const FILES = path.join(FOLDER, 'PolygraphReports');
const ACTION = 'Polygraph Reports Import';

const VIEWABLE = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };

const lower = s => s.trim().toLowerCase().replace(/\s+/g, ' ');
const alnum = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const stemOf = name => name.slice(0, name.length - path.extname(name).length);
// Drops copy tags the files picked up: "[493801]", " (2)"
const cleanStem = name => stemOf(name).replace(/\[\d+\]/g, '').replace(/\s*\(\d+\)\s*$/, '');

const listFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p) : [{ path: p, name: e.name, ext: path.extname(e.name).toLowerCase() }];
});

const addTo = (map, key, file) => { if (key) (map.get(key) || map.set(key, []).get(key)).push(file); };

// Picks one file from the candidates: a viewable one if any; several viewable ones only resolve if one is an exact name
const pick = (candidates, oldName) => {
    const viewable = candidates.filter(f => VIEWABLE[f.ext]);
    if (viewable.length === 1) return { file: viewable[0] };
    if (viewable.length > 1) {
        const exact = viewable.filter(f => lower(f.name) === lower(oldName) || lower(stemOf(f.name)) === lower(oldName));
        return exact.length === 1 ? { file: exact[0] } : { problem: 'Several report files with this name', candidates: viewable };
    }
    return { problem: 'Report file is not a PDF or picture', candidates };
};

const csvCell = v => /[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? '');

runImport(pool, COMMIT, async (db) => {
    await ensureNotImported(db, ACTION);

    const files = listFiles(FILES);
    const byFull = new Map(), byStem = new Map(), byAlnum = new Map();
    for (const f of files) {
        addTo(byFull, lower(f.name), f);
        addTo(byStem, lower(stemOf(f.name)), f);
        addTo(byAlnum, alnum(cleanStem(f.name)), f);
    }
    const alnumKeys = [...byAlnum.keys()];
    const findFiles = (oldName) => {
        const withoutExt = oldName.replace(/\.[a-z]{2,4}"?$/i, '');
        const exact = byFull.get(lower(oldName)) || byStem.get(lower(oldName)) || byStem.get(lower(withoutExt))
            || byAlnum.get(alnum(withoutExt));
        if (exact) return exact;
        // Last try: files whose name starts with the old name plus a short examiner tag ("JohnSample010120" ->
        // "JohnSample010120FP.pdf"). Only names with a 6-digit date qualify, so a bare client name never matches.
        const key = alnum(withoutExt);
        if (!/\d{6}/.test(key)) return [];
        const keys = alnumKeys.filter(k => k.startsWith(key) && k.length - key.length <= 4);
        return keys.length === 1 ? byAlnum.get(keys[0]) : [];
    };

    // Imported results still waiting for a report, keyed by client + date + old file name
    const results = new Map();
    for (const r of (await db.query(
        `SELECT ResultId, Client, Date::text AS day, Notes FROM PolygraphResults
         WHERE ReportAttachmentId IS NULL AND Notes LIKE '%Old file: %' FOR UPDATE`)).rows) {
        const m = /Old file: (.*)\.$/s.exec(r.notes);
        if (m) addTo(results, `${r.client}|${r.day}|${m[1]}`, r.resultid);
    }

    const stats = { oldRows: 0, noFileName: 0, attached: 0, attachmentsCreated: 0, noFile: 0, notViewable: 0, ambiguous: 0,
        tooBig: 0, noResult: 0, megabytes: 0 };
    const notAttached = [];
    const skip = (r, oldName, reason, candidates = []) => notAttached.push(
        [r.RecNum, r.ClientId, date(r.Date), oldName, reason, candidates.map(f => path.relative(FILES, f.path)).join(' | ')]);
    const shared = new Map();      // client|file path -> AttachmentId
    const usedFiles = new Set();

    for (const r of readCsv(FOLDER, 'ClientPolygraphs.csv', { freeText: 'PolyFileName' }).rows) {
        stats.oldRows++;
        const oldName = text(r.PolyFileName);
        if (!oldName) { stats.noFileName++; continue; }
        const candidates = findFiles(oldName);
        if (!candidates.length) { stats.noFile++; skip(r, oldName, 'No report file with this name'); continue; }
        const { file, problem, candidates: shown } = pick(candidates, oldName);
        if (!file) {
            stats[problem.startsWith('Several') ? 'ambiguous' : 'notViewable']++;
            skip(r, oldName, problem, shown);
            continue;
        }
        const key = `${num(r.ClientId)}|${date(r.Date)}|${oldName}`;
        const ids = results.get(key) || [];
        if (!ids.length) { stats.noResult++; skip(r, oldName, 'No matching polygraph result in STOP (or it already has a report)', [file]); continue; }
        const resultId = ids.shift();
        usedFiles.add(file.path);

        const shareKey = `${num(r.ClientId)}|${file.path}`;
        let attachmentId = shared.get(shareKey);
        if (!attachmentId) {
            const data = fs.readFileSync(file.path);
            if (data.length > POLY_REPORT_MAX_BYTES) { stats.tooBig++; skip(r, oldName, 'File is over 25 MB', [file]); continue; }
            attachmentId = (await db.query(
                `INSERT INTO ClientAttachments (ClientId, FileName, ContentType, FileSize, Data, UploadedBy)
                 VALUES ($1, $2, $3, $4, $5, 'Data Import') RETURNING AttachmentId`,
                [num(r.ClientId), file.name.slice(0, 255), VIEWABLE[file.ext], data.length, data])).rows[0].attachmentid;
            shared.set(shareKey, attachmentId);
            stats.attachmentsCreated++;
            stats.megabytes += data.length / 1048576;
        }
        await db.query('UPDATE PolygraphResults SET ReportAttachmentId = $1 WHERE ResultId = $2', [attachmentId, resultId]);
        stats.attached++;
    }
    stats.megabytes = Math.round(stats.megabytes);

    const unused = files.filter(f => !usedFiles.has(f.path));
    const out = path.join(FOLDER, 'PolygraphReports_NotAttached.csv');
    fs.writeFileSync(out, [
        ['Old RecNum', 'ClientId', 'Date', 'Old file name', 'Reason', 'Files found'].join(','),
        ...notAttached.map(row => row.map(csvCell).join(',')),
        ...unused.map(f => ['', '', '', '', 'File not used by any old polygraph record', path.relative(FILES, f.path)].map(csvCell).join(',')),
    ].join('\r\n'));

    const summary = `Attached ${stats.attached} polygraph reports (${stats.attachmentsCreated} files, ${stats.megabytes} MB) from ${FILES}.`;
    await logImport(db, ACTION, summary);
    console.log(summary);
    console.log(stats);
    console.log(`Files in the folder: ${files.length}, not used: ${unused.length}. List of everything not attached: ${out}`);
})
    .catch(err => { console.error('Import failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
