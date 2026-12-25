'use strict';
// "להזכיר לי" on a task (Q-74, Noam approved 19.12.2026). One shared file for every project, the same one the
// TermFleet desktop board, the phone and the bridge read (termfleet termcontrol/bridge/task-reminders.mjs):
//   ~/.local/share/termfleet/task-reminders.json   (TERMFLEET_TASK_REMINDERS_FILE overrides)
// Entries: { key "<project>#<TASKID>", project (lower case), taskId (upper case, dots -> dashes), title, remindAt,
// setAt, setBy, notifiedAt }. Writes are atomic (temp file + rename). Mounted after the write guard.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { readForUpdate } = require('../lib/read-for-update');

const defaultFile = (env = process.env) => env.TERMFLEET_TASK_REMINDERS_FILE
    || path.join(os.homedir(), '.local', 'share', 'termfleet', 'task-reminders.json');

const normalizeTaskId = (id) => String(id).trim().toUpperCase().replace(/\./g, '-');
// Watchpost names some projects with their parent folder ("apps-and-tools/arthouse"); the key uses the folder alone.
const normalizeProject = (p) => String(p).trim().toLowerCase().split('/').filter(Boolean).pop() || '';
const reminderKey = (project, taskId) => `${normalizeProject(project)}#${normalizeTaskId(taskId)}`;

// forUpdate: stop on a file that cannot be read, instead of reading it as empty and saving over it.
function readReminders(file, { forUpdate = false } = {}) {
    if (forUpdate) readForUpdate(file);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!text.trim()) return { version: 1, reminders: [] };
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { version: 1, reminders: [] }; }
    const reminders = (Array.isArray(parsed && parsed.reminders) ? parsed.reminders : [])
        .filter((r) => r && typeof r.project === 'string' && typeof r.taskId === 'string' && Number.isFinite(Date.parse(r.remindAt)))
        .map((r) => ({ ...r, key: reminderKey(r.project, r.taskId) }));
    return { version: 1, reminders };
}

function writeReminders(data, file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, reminders: data.reminders }, null, 2)}\n`);
    fs.renameSync(tmp, file);
}

function setReminder({ project, taskId, title = '', remindAt, setBy = 'desktop' }, { file, now = new Date() }) {
    const when = new Date(remindAt);
    if (!Number.isFinite(when.getTime())) throw Object.assign(new Error('Invalid reminder time'), { status: 400 });
    if (!normalizeProject(project || '') || !String(taskId || '').trim()) throw Object.assign(new Error('Project and task id are required'), { status: 400 });
    const data = readReminders(file, { forUpdate: true });
    const key = reminderKey(project, taskId);
    const entry = { key, project: normalizeProject(project), taskId: normalizeTaskId(taskId), title: String(title).trim().slice(0, 200),
        remindAt: when.toISOString(), setAt: now.toISOString(), setBy, notifiedAt: null };
    data.reminders = [...data.reminders.filter((r) => r.key !== key), entry];
    writeReminders(data, file);
    return entry;
}

function clearReminder({ project, taskId }, { file }) {
    const data = readReminders(file, { forUpdate: true });
    const key = reminderKey(project, taskId);
    const before = data.reminders.length;
    data.reminders = data.reminders.filter((r) => r.key !== key);
    if (data.reminders.length !== before) writeReminders(data, file);
    return data.reminders.length !== before;
}

function mountTaskReminders(app, { env = process.env } = {}) {
    const file = () => defaultFile(env);
    app.get('/api/task-reminders', (_req, res) => {
        try { res.set('Cache-Control', 'no-store').json(readReminders(file())); } catch (e) { res.status(500).json({ error: e.message }); }
    });
    app.post('/api/task-reminders', express.json(), (req, res) => {
        try {
            const b = req.body || {};
            res.json({ ok: true, reminder: setReminder({ project: b.project, taskId: b.taskId, title: b.title, remindAt: b.remindAt, setBy: 'desktop' }, { file: file() }) });
        } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
    });
    app.post('/api/task-reminders/clear', express.json(), (req, res) => {
        try { const b = req.body || {}; res.json({ ok: true, cleared: clearReminder({ project: b.project, taskId: b.taskId }, { file: file() }) }); }
        catch (e) { res.status(500).json({ error: e.message }); }
    });
}

module.exports = { mountTaskReminders, readReminders, setReminder, clearReminder, reminderKey, normalizeProject, normalizeTaskId, defaultFile };
