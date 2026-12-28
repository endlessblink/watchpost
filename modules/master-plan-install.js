'use strict';
// Install Master Plan in a registered project from the board (Noam 27.12.2026: "installable from Watchpost").
// Everything is done by Master Plan's own `install`; this module only finds that command and passes on what it says.
//
//   GET  /api/projects/:name/master-plan   { available, state: ready|installed|has_list|no_git, why? }; changes nothing
//   POST /api/projects/:name/master-plan   installs it. Only Noam's own tap: an agent asks him instead.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// Where Master Plan is on this computer: its own settings file says. Null when it is not here.
function masterPlanCommand(env = process.env) {
    const home = env.MASTER_PLAN_HOME || path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local', 'share'), 'master-plan');
    try {
        const { command } = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
        return typeof command === 'string' && fs.statSync(command).isFile() ? command : null;
    } catch { return null; }
}

// { ok, body } with Master Plan's own answer, or { ok: false, error } with its own words for a person.
function install(root, args = [], env = process.env) {
    const command = masterPlanCommand(env);
    if (!command) return Promise.resolve({ ok: false, error: 'Master Plan is not on this computer.' });
    const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CLAUDE|CODEX|MASTER_PLAN_(BY|TOOL_LINE|OP)$)/.test(k)));
    return new Promise(resolve => {
        execFile('python3', [command, '--cwd', root, 'install', ...args], { encoding: 'utf8', timeout: 60000, env: clean }, (error, stdout, stderr) => {
            let body = null;
            try { body = JSON.parse(stdout); } catch { /* its words are on stderr */ }
            if (!error && body?.ok) return resolve({ ok: true, body });
            const said = String(stderr || '').trim().split('\n').pop().replace(/^refused: /, '');
            // An older Master Plan does not know `install`: argparse's usage text is no answer for a person.
            resolve({ ok: false, error: error?.code === 2 && /invalid choice/.test(stderr) ? 'This Master Plan is too old to be installed from here.' : said || 'Master Plan could not be installed.' });
        });
    });
}

function mountMasterPlanInstall(app, { readProjects, who, attachPlan }) {
    const find = (req, res) => {
        const project = readProjects().projects.find(p => p.name === req.params.name);
        if (!project) res.status(404).json({ error: `Project "${req.params.name}" not found` });
        else if (!project.root || !fs.existsSync(project.root)) res.status(400).json({ error: 'The project folder does not exist.' });
        else return project;
        return null;
    };
    app.get('/api/projects/:name/master-plan', async (req, res) => {
        const project = find(req, res);
        if (!project) return;
        const got = await install(project.root, ['--check']);
        res.json(got.ok ? { available: true, state: got.body.state, connected: got.body.connected, why: got.body.why } : { available: false, why: got.error });
    });
    app.post('/api/projects/:name/master-plan', async (req, res) => {
        if (!['noam', 'page'].includes(who(req)) || (req.body && req.body.agent)) return res.status(403).json({ error: 'only Noam installs Master Plan in a project, from the board' });
        const project = find(req, res);
        if (!project) return;
        const got = await install(project.root, ['--by', 'noam']);
        if (!got.ok) return res.status(409).json({ error: got.error });
        attachPlan(project.name, path.join(project.root, 'MASTER_PLAN.md'));
        res.json({ state: got.body.state, new: got.body.new, note: got.body.note });
    });
}

module.exports = { mountMasterPlanInstall, masterPlanCommand, install };
