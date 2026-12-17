'use strict';
// Weekly VPS update check (Noam 15.12.2026, TASK-1866): "כדאי אולי שיהיה איזשהו תהליך שבודק עדכונים ואותם מציעים
// לעדכן או לא". Turns the server's read-only facts (scripts/vps-updates/collect.py) and registry lookups into items.
// Each item is one card: what it is, current -> new, how old, the risk in one line, the one-line rollback.
// Items with action "yes-no" can be applied after Noam's yes; "info" items (pinned on purpose, built here, a major
// runtime change) are shown and never applied. Nothing here changes the server.
const { parseRef, localDigest } = require('./registry');

const DAY = 86400000;
const FLOATING = /^(latest|stable|main|master|release|lts|edge|nightly|[a-z-]*latest)$/i;
const SEMVER = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/;
const RISKY = /(breaking|⚠|no longer supported|action required)/i;
// Packages worth naming on the apt card: the ones the services stand on.
const NOTABLE = /^(caddy|docker-ce|docker-ce-cli|containerd\.io|nodejs|tailscale|doppler|openssh-server|systemd|libc6|python3\.\d+|linux-image-.*|sudo|openssl|libssl3t64)$/;

const daysSince = (iso, now) => (iso ? Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / DAY)) : null);
function ago(days) {
    if (days == null) return '';
    if (days < 2) return 'מהיום-אתמול';
    if (days < 60) return `${days} ימים`;
    return `${Math.round(days / 30)} חודשים`;
}
const cmpSemver = (a, b) => { for (let i = 1; i <= 3; i++) { const d = (+a[i] || 0) - (+b[i] || 0); if (d) return d; } return 0; };

// Newest tag of the same shape as the pinned one (same "v" prefix, same number of parts), above it.
function newerPinned(tag, tags) {
    const cur = SEMVER.exec(tag);
    if (!cur) return '';
    const parts = tag.replace(/^v/, '').split('.').length;
    const same = tags.filter(t => SEMVER.test(t) && t.startsWith('v') === tag.startsWith('v') && t.replace(/^v/, '').split('.').length === parts);
    const best = same.map(t => [t, SEMVER.exec(t)]).filter(([, m]) => cmpSemver(m, cur) > 0).sort((x, y) => cmpSemver(y[1], x[1]))[0];
    return best ? best[0] : '';
}

// One line from the release notes between the running version and the new one, or an honest "unknown".
function riskLine(notes, current, next) {
    const a = /^v?(\d+)\./.exec(String(current || '')), b = /^v?(\d+)\./.exec(String(next || ''));
    const major = a && b && a[1] !== b[1] ? `קפיצה של גרסה ראשית (${a[1]} ← ${b[1]}), ייתכנו שינויים שוברים. ` : '';
    return major + riskBody(notes, current);
}
function riskBody(notes, current) {
    if (!notes) return 'אין הערות שחרור שאפשר לקרוא, הסיכון לא ידוע';
    const cur = String(current || '').replace(/^v/, '');
    const newer = [];
    for (const n of notes) {
        if (cur && String(n.tag).replace(/^v/, '') === cur) break;
        newer.push(n);
    }
    if (!newer.length) return 'אין הערות שחרור לגרסה החדשה, הסיכון לא ידוע';
    for (const n of newer) {
        const line = String(n.body).split('\n').map(l => l.replace(/^[\s#*>-]+/, '').trim()).find(l => RISKY.test(l));
        if (line) return `בהערות של ${n.tag}: ${line.slice(0, 160)}`;
    }
    return `בהערות השחרור (${newer.length} גרסאות) לא כתוב על שינוי שובר`;
}

// The same name apply.py gives the kept image: the ref without its tag.
const backupName = ref => (ref.split('/').pop().includes(':') ? ref.slice(0, ref.lastIndexOf(':')) : ref);
// "5:29.1.5-1~ubuntu.24.04~noble" -> "29.1.5": short enough for a phone.
const shortVer = v => String(v).replace(/^\d+:/, '').replace(/~.*$/, '');
const shortPair = (a, b) => { const x = shortVer(a), y = shortVer(b); const bx = x.split('-')[0], by = y.split('-')[0]; return bx === by ? [x, y] : [bx, by]; };

function matches(ref, patterns) {
    return (patterns || []).some(p => new RegExp('^' + p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*') + '$').test(ref));
}

// lookups: { [image_ref]: { latest?: {digest, version, created}, tags?: [...], notes?: [...], error?: '...' } }
function dockerItems(facts, lookups, policy, now) {
    const items = [];
    for (const c of facts.containers || []) {
        const ref = c.image_ref;
        const { tag } = parseRef(ref);
        const age = daysSince(c.image_created, now);
        const look = lookups[ref] || {};
        const current = c.image_version || tag;
        const base = { name: c.name, image: ref, current, age_days: age, security: false };
        const builtHere = !(c.repo_digests || []).length || look.local;
        if (builtHere) {
            if (age != null && age >= (policy.stale_local_days || 90)) {
                items.push({ ...base, key: `docker:${c.name}`, kind: 'built-here', action: 'info', latest: '',
                    what: `${c.name}: נבנה כאן לפני ${ago(age)}`, risk: 'נבנה בשרת עצמו, אין גרסה חדשה לבדוק מול האינטרנט',
                    rollback: '', do: `לרענן דרך הפרויקט שלו (${c.compose_dir || 'בלי תיקייה ידועה'})` });
            }
            continue;
        }
        if (look.error) {
            items.push({ ...base, key: `docker:${c.name}`, kind: 'lookup-failed', action: 'info', latest: '',
                what: `${c.name}: לא הצלחתי לבדוק אם יש גרסה חדשה`, risk: look.error.slice(0, 160), rollback: '', do: '' });
            continue;
        }
        const pinned = matches(ref, policy.info_only);
        if (!FLOATING.test(tag)) {
            const newer = newerPinned(tag, look.tags || []);
            if (newer) items.push({ ...base, key: `docker:${c.name}`, kind: 'pinned', action: 'info', latest: newer,
                what: `${c.name}: נעול על ${tag}${pinned ? ' בכוונה' : ''}, יש ${newer}`, risk: riskLine(look.notes, tag, newer),
                rollback: '', do: 'רק לידיעה: עדכון כאן הוא שינוי של קובץ ההגדרות, בבקשה נפרדת' });
            continue;
        }
        const latest = look.latest || {};
        const have = localDigest(c);
        if (!latest.digest || latest.digest === have) continue; // up to date
        const meaningful = v => v && !FLOATING.test(v);
        const newVersion = meaningful(latest.version) ? latest.version : `גרסה מ-${String(latest.created || '').slice(0, 10) || 'לא ידוע'}`;
        const shownCurrent = meaningful(c.image_version) ? c.image_version : `גרסה מ-${String(c.image_created || '').slice(0, 10)}`;
        const canApply = !pinned && c.compose_dir && c.compose_service;
        items.push({ ...base, key: `docker:${c.name}`, kind: 'docker', action: canApply ? 'yes-no' : 'info', latest: newVersion,
            latest_digest: latest.digest,
            current: shownCurrent,
            what: `${c.name}: ${shownCurrent} ← ${newVersion}`,
            risk: riskLine(look.notes, c.image_version, latest.version),
            rollback: canApply ? `הגרסה הנוכחית נשמרת בשם ${backupName(ref)}:before-<תאריך> וחוזרים אליה לבד אם הבדיקה נכשלת` : '',
            do: canApply ? 'לענות כן/לא בכרטיס' : (pinned ? 'רק לידיעה: נעול בכוונה' : 'רק לידיעה: לא הופעל עם docker compose, מעדכנים ידנית'),
            apply: canApply ? { container: c.name, image_ref: ref, image_id: c.image_id, compose_dir: c.compose_dir,
                compose_files: c.compose_files, service: c.compose_service, ports: c.ports || [], had_health: !!c.health } : undefined });
    }
    return items;
}

function aptItems(facts) {
    const ups = (facts.apt && facts.apt.upgrades) || [];
    const items = [];
    const groups = [
        ['apt-security', ups.filter(u => /-security/.test(u.origins)), true],
        ['apt', ups.filter(u => !/-security/.test(u.origins)), false],
    ];
    for (const [key, list, security] of groups) {
        if (!list.length) continue;
        const named = list.filter(u => NOTABLE.test(u.name)).map(u => { const [a, b] = shortPair(u.from, u.to); return `${u.name} ${a} ← ${b}`; });
        const back = list.filter(u => u.rollback_ok).length;
        items.push({ key, kind: key, action: 'yes-no', security, name: security ? 'עדכוני אבטחה של המערכת' : 'חבילות המערכת',
            current: `${list.length} חבילות`, latest: '', age_days: null,
            what: `${security ? 'עדכוני אבטחה' : 'עדכוני מערכת'}: ${list.length} חבילות מחכות`,
            risk: named.length ? `כולל: ${named.slice(0, 4).join(', ')}` : 'עדכונים קטנים של אובונטו, בלי שירותים מרכזיים',
            rollback: `רשימת הגרסאות הנוכחיות נשמרת; אפשר להחזיר ${back} מתוך ${list.length} חבילות לגרסה הקודמת`,
            do: 'לענות כן/לא בכרטיס', apply: { packages: list.map(u => ({ name: u.name, from: u.from, to: u.to, rollback_ok: !!u.rollback_ok })) } });
    }
    for (const name of (facts.apt && facts.apt.kept_back) || []) {
        items.push({ key: `apt-held:${name}`, kind: 'apt-held', action: 'info', security: false, name, current: '', latest: '', age_days: null,
            what: `${name}: עדכון מחכה אבל אובונטו מעכבת אותו`, risk: 'צריך חבילות חדשות כדי להתעדכן, לכן לא מעדכנים אותו לבד', rollback: '', do: 'רק לידיעה' });
    }
    return items;
}

function rebootItem(facts, now) {
    const r = facts.reboot || {};
    if (!r.required) return [];
    const age = daysSince(r.since, now);
    return [{ key: 'reboot', kind: 'reboot', action: 'yes-no', security: true, name: 'הפעלה מחדש של השרת',
        current: (facts.versions || {}).booted || '', latest: '', age_days: age,
        what: `השרת מבקש הפעלה מחדש כדי שעדכוני אבטחה ייכנסו לתוקף (${(r.packages || []).join(', ')})`,
        risk: 'כל האתרים והבוטים נופלים לכ-2 עד 5 דקות',
        rollback: 'אין חזרה אוטומטית להפעלה מחדש; אחריה בודקים שכל שירות וקונטיינר שרץ קודם רץ שוב, ומדווחים מה לא',
        do: 'לענות כן/לא בכרטיס', apply: {} }];
}

// node: the running major and the release schedule (https://github.com/nodejs/Release schedule.json).
function runtimeItems(facts, lookups, now) {
    const items = [];
    const node = (facts.versions || {}).node;
    const sched = lookups._node_schedule;
    if (node && sched) {
        const major = `v${node.split('.')[0]}`;
        const s = sched[major];
        if (s && s.end && Date.parse(s.end) < now.getTime()) {
            items.push({ key: `runtime:node${major}`, kind: 'runtime', action: 'info', security: true, name: 'Node.js',
                current: node, latest: '', age_days: null,
                what: `Node.js ${node}: לא מקבל תיקוני אבטחה כבר ${ago(daysSince(s.end, now))} (מאז ${s.end})`,
                risk: 'מעבר לגרסה ראשית חדשה יכול לשבור אפליקציות; צריך לבדוק כל אחת', rollback: '',
                do: 'רק לידיעה: מעבר כזה עושים כמשימה נפרדת' });
        }
    }
    return items;
}

function buildItems(facts, lookups = {}, { policy = {}, now = new Date() } = {}) {
    const items = [...rebootItem(facts, now), ...aptItems(facts), ...dockerItems(facts, lookups, policy, now), ...runtimeItems(facts, lookups, now)];
    // Security first, then things Noam can say yes to, then information.
    const rank = i => (i.security ? 0 : 2) + (i.action === 'yes-no' ? 0 : 1);
    return items.sort((a, b) => rank(a) - rank(b));
}

// The card text for one item, very simple Hebrew (Noam reads it on the phone).
function cardText(item) {
    const lines = [`${item.security ? '🔒 עדכון אבטחה · ' : ''}${item.what}`];
    if (item.age_days != null && item.kind !== 'reboot') lines.push(`הגרסה שרצה היום: בת ${ago(item.age_days)}`);
    if (item.kind === 'reboot' && item.age_days != null) lines.push(`מחכה ${ago(item.age_days)}`);
    lines.push(`סיכון: ${item.risk}`);
    if (item.rollback) lines.push(`חזרה: ${item.rollback}`);
    if (item.action !== 'yes-no') lines.push(item.do);
    return lines.join('\n');
}

// The monitor door (docs/monitoring.md) gets the open questions only: what waits for Noam's yes or no.
function monitorFindings(items, decisions = {}) {
    return items.filter(i => i.action === 'yes-no' && !declined(i, decisions)).map(i => ({
        key: i.key, kind: i.security ? 'security-update' : 'update', what: i.what.slice(0, 380),
        do: 'לענות כן/לא בכרטיס העדכון', hold_hours: 0 }));
}

// Noam's "no" holds for that version: the same item comes back only when something newer appears.
const versionOf = i => i.latest_digest || i.latest || (i.apply && i.apply.packages ? i.apply.packages.map(p => `${p.name}=${p.to}`).join(',') : i.current);
function declined(item, decisions) {
    const d = decisions[item.key];
    return !!(d && d.answer === 'no' && d.version === versionOf(item));
}

module.exports = { backupName, shortVer, buildItems, cardText, monitorFindings, declined, versionOf, riskLine, newerPinned, dockerItems, aptItems, ago };
