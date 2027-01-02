'use strict';
// Turns the facts of collect.py into findings for the monitoring board (docs/vps-health.md). Pure: no clock, disk or net.
// Every key starts with the part of the facts it came from, so a part that could not be read keeps its old findings.
const PARTS = {   // part of the facts -> key prefixes that depend on it
    system: ['load', 'memory'], disks: ['disk', 'inodes'], boot: ['boot'], failed: ['failed'], units: ['service'],
    containers: ['bot'], cpu: ['cpu'], backups: ['backup'], watchdog: ['watchdog'],
};
const PART_HE = { system: 'העומס והזיכרון', disks: 'הדיסק', boot: 'ההפעלה האחרונה', failed: 'השירותים שנכשלו', units: 'השירותים',
    containers: 'הבוטים', cpu: 'מגבלות המעבד', backups: 'הגיבויים', watchdog: 'קובץ השמירה של Life-Boat' };
const SETTLE = 20 / 60;       // hours a bot or service may be down before it counts: a release takes a few minutes
const LASTING = 0.5;          // hours a load, memory or CPU-limit problem must hold, so a short peak is not news
const MIN_PERIODS = 300;      // 30 seconds of work under a limit; less says nothing

const key = s => String(s).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 90);
const time = s => new Date(s * 1000).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

// last: the "cpu" part of the run before, to see what the limits did since then and not since the service started.
function throttled(cpu, last, containers) {
    const names = new Map((containers || []).map(c => [c.id, c.name]));
    const before = new Map((last || []).map(g => [`${g.group}|${g.inode}`, g]));
    return cpu.map(g => {
        const old = before.get(`${g.group}|${g.inode}`);
        const periods = old ? g.periods - old.periods : 0, cut = old ? g.throttled - old.throttled : 0;
        const id = (/^docker-([0-9a-f]{64})\.scope$/.exec(g.group) || [])[1];
        return { name: (id && names.get(id)) || g.group, cpus: g.cpus, pct: periods >= MIN_PERIODS ? Math.round(100 * cut / periods) : null };
    });
}

function judge(facts, { policy, bots = [], lastCpu = null }) {
    const L = policy.limits, out = [];
    const add = (k, kind, what, todo = '', hold = 0) => out.push({ key: key(k).replace(/^([a-z]+)-/, '$1:'), kind, what, do: todo, hold_hours: hold });
    const has = part => facts[part] !== null && facts[part] !== undefined;

    if (has('system')) {
        const s = facts.system, free = Math.round(100 * s.mem_available_kb / s.mem_total_kb);
        if (s.load[2] > L.load_per_cpu * s.cpus) add('load-high', 'load', `השרת עמוס מאוד: עומס ${s.load[2]} על ${s.cpus} מעבדים`, 'לבדוק מה תופס את המעבד', LASTING);
        if (free < L.memory_free_pct) add('memory-low', 'memory', `כמעט נגמר הזיכרון בשרת: נשארו ${free}%`, 'לבדוק מה תופס את הזיכרון', LASTING);
    }
    if (has('disks')) for (const d of facts.disks) {
        if (d.used_pct >= L.disk_pct) add(`disk-${d.mount}`, 'disk', `הדיסק בשרת מתמלא: ${d.used_pct}% (${d.mount})`, 'לפנות מקום');
        if (d.inode_pct >= L.inode_pct) add(`inodes-${d.mount}`, 'disk', `יותר מדי קבצים קטנים בשרת: ${d.inode_pct}% מהמכסה (${d.mount})`, 'לפנות קבצים');
    }
    if (has('boot') && facts.boot.clean === false && facts.at - facts.boot.at < L.unclean_boot_hours * 3600) {
        add(`boot-${facts.boot.at}`, 'boot', `כל השרת נפל פתאום ועלה שוב ב-${time(facts.boot.at)}`, 'לבדוק מה הסיבה');
    }
    if (has('failed')) for (const u of facts.failed) add(`failed-${u}`, 'service', `השירות ${u} נכשל`, 'לבדוק למה');
    if (has('units')) for (const [u, state] of Object.entries(facts.units)) {
        // One line for one problem: a failed service already has its own.
        if (state !== 'active' && !(facts.failed || []).includes(u)) add(`service-${u}`, 'service', `השירות ${u} לא רץ`, 'לבדוק אם צריך להפעיל אותו', SETTLE);
    }
    if (has('containers')) {
        const byName = new Map(facts.containers.map(c => [c.name, c]));
        const expected = new Set([...policy.expect_containers, ...bots.flatMap(b => [b.dockerContainer, b.dockerContainerSecondary].filter(Boolean)),
            ...facts.containers.filter(c => ['always', 'unless-stopped', 'on-failure'].includes(c.restart) && !(c.restart === 'on-failure' && c.exit === 0)).map(c => c.name)]);
        const isBot = new Set([...policy.expect_containers, ...bots.filter(b => b.category === 'bots').flatMap(b => [b.dockerContainer, b.dockerContainerSecondary])]);
        for (const name of expected) {
            const who = `${isBot.has(name) || /bot/i.test(name) ? 'הבוט' : 'השירות'} ${name}`;
            if (Object.hasOwn(policy.stopped_on_purpose, name)) continue;
            const c = byName.get(name);
            // Stopped with its restart policy taken off: somebody switched it off. The bots we must have are told about anyway.
            if (c && c.state !== 'running' && c.restart === 'no' && !policy.expect_containers.includes(name)) continue;
            if (!c) add(`bot-${name}`, 'bot', `${who} לא קיים בשרת, והוא אמור לרוץ`, 'לבדוק אם השחרור האחרון נתקע', SETTLE);
            else if (c.state !== 'running') add(`bot-${name}`, 'bot', `${who} לא רץ${c.oom ? ', נגמר לו הזיכרון' : c.state === 'restarting' ? ', הוא נופל שוב ושוב' : ''}`, 'לבדוק אם צריך להפעיל אותו', SETTLE);
            else if (c.health === 'unhealthy') add(`bot-${name}`, 'bot', `${who} רץ אבל לא עונה כמו שצריך`, 'לבדוק מה קרה לו', SETTLE);
            else if (c.restarts >= 3 && facts.at - Date.parse(c.started) / 1000 < 1800) add(`bot-${name}`, 'bot', `${who} נופל ועולה שוב ושוב (${c.restarts} פעמים)`, 'לבדוק למה הוא נופל');
        }
    }
    if (has('cpu')) for (const g of throttled(facts.cpu, lastCpu, facts.containers)) {
        if (g.pct !== null && g.pct >= L.throttled_pct) add(`cpu-${g.name}`, 'cpu', `השירות ${g.name} נתקע כי מותר לו רק ${g.cpus} מעבד (נעצר ב-${g.pct}% מהזמן)`, 'להחליט אם להגדיל לו את המגבלה', LASTING);
    }
    if (has('backups')) for (const b of facts.backups) {
        const p = policy.backups.find(x => x.key === b.key);
        if (!p) continue;
        const hours = b.newest === null ? null : (facts.at - b.newest) / 3600;
        if (hours === null) add(`backup-${b.key}`, 'backup', `אין אף גיבוי של ${p.name}`, 'לבדוק את הגיבוי');
        else if (hours > p.max_hours) add(`backup-${b.key}`, 'backup', `הגיבוי האחרון של ${p.name} הוא מ-${time(b.newest)}`, 'לבדוק למה הגיבוי לא רץ');
    }
    if (has('watchdog') && facts.watchdog.state !== 'same') {
        const what = { changed: 'קובץ השמירה על הבוטים השתנה, והוא לא זה ש-Life-Boat מכיר', missing: 'קובץ השמירה על הבוטים נעלם מהשרת' }[facts.watchdog.state]
            || 'אין ל-Life-Boat ערך להשוות אליו את קובץ השמירה';
        add('watchdog-file', 'watchdog', what, 'לבדוק מי שינה אותו');
    }
    return out;
}

// A part that could not be read is a problem of its own, and what was open about it stays open.
function withUnread(findings, facts, open) {
    const out = [...findings], have = new Set(out.map(f => f.key));
    for (const part of Object.keys(facts.unread || {})) {
        if (!PARTS[part]) continue;
        out.push({ key: `unread:${part}`, kind: 'unread', what: `לא הצלחתי לבדוק את ${PART_HE[part]} בשרת`, do: 'לבדוק את הבדיקה עצמה', hold_hours: LASTING });
        for (const f of open) if (PARTS[part].includes(f.key.split(':')[0]) && !have.has(f.key)) out.push(f);
    }
    return out;
}

module.exports = { judge, withUnread, throttled, PARTS };
