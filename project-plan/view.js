'use strict';

(function () {
    const params = new URLSearchParams(location.search);
    const project = params.get('project') || 'imaginebox';
    const termfleet = project === 'termfleet';
    const selectedIds = termfleet ? new Set((params.get('tasks') || '').split(',')
        .map(id => id.trim()).filter(id => /^S\d+-\d+$/.test(id)).slice(0, 40)) : new Set();
    if (termfleet) {
        document.querySelector('.lede').textContent = 'מצב המשימות לפי תוכנית TermFleet. מצב בתוכנית אינו חיווי על תהליך שרץ עכשיו.';
        const fullPlan = document.querySelector('details summary');
        if (fullPlan) fullPlan.textContent = 'תוכנית מלאה, החלטות ותנאי סיום';
        const all = document.querySelector('[data-category="all"]');
        if (selectedIds.size && all) all.textContent = 'כל משימות TermFleet';
        document.querySelectorAll('thead th')[3].textContent = 'מצב בתוכנית';
    }
    const category = params.get('category') || '';
    document.getElementById('title').textContent = project === 'imaginebox' ? 'ImagineBox project plan' : project === 'finetuned' ? 'Finetuned project plan' : project + ' project plan';
    if (termfleet) document.getElementById('title').textContent = selectedIds.size ? 'מסלולי העבודה ב־TermFleet' : 'תוכנית TermFleet';
    for (const link of document.querySelectorAll('[data-category]')) {
        const query = new URLSearchParams({ project });
        if (link.dataset.category) query.set('category', link.dataset.category);
        link.href = '?' + query;
        if (link.dataset.category === category) link.setAttribute('aria-current', 'page');
    }
    for (const link of document.querySelectorAll('[data-project]')) {
        if (!category && link.dataset.project === project) link.setAttribute('aria-current', 'page');
    }

    async function refresh() {
        const notice = document.getElementById('notice');
        notice.textContent = 'Loading saved plan…';
        try {
            const response = await fetch('/api/project-plan?' + new URLSearchParams({ project }), { cache: 'no-store' });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Plan request failed');
            const rows = termfleet ? parseTermFleetRows(data.content) : parseRows(data.content);
            const effectiveCategory = category === 'all' ? '' : category || data.category || '';
            const selected = rows.filter(row => (!effectiveCategory || row[5] === effectiveCategory) && (!selectedIds.size || selectedIds.has(row[0])));
            const body = document.getElementById('tasks');
            body.replaceChildren();
            for (const row of selected) {
                const tr = document.createElement('tr');
                for (const [index,value] of row.entries()) {
                    const td = document.createElement('td');
                    td.textContent = value;
                    if (termfleet && index === 1) {
                        td.dir = 'auto';
                        const sep = value.indexOf(' — Progress: ');
                        if (sep !== -1) {
                            td.textContent = value.slice(0, sep);
                            const detail = document.createElement('details');
                            const summary = document.createElement('summary');
                            summary.textContent = 'עדכונים';
                            const notes = document.createElement('div');
                            notes.textContent = value.slice(sep + ' — Progress: '.length);
                            detail.append(summary, notes);
                            td.append(detail);
                        }
                    }
                    tr.appendChild(td);
                }
                body.appendChild(tr);
            }
            document.getElementById('plan').textContent = data.content;
            document.getElementById('updated').textContent = 'Read at ' + new Date().toLocaleString() + ' · Saved plan SHA-256: ' + data.sha256;
            notice.textContent = termfleet ? selected.length + ' משימות · הסטטוס משקף את התוכנית האחרונה שנשמרה.' : selected.length + ' tasks' + (effectiveCategory ? ' in ' + effectiveCategory : '') + '. READY means verification recorded; DONE also requires owner acceptance.';
        } catch (error) {
            notice.textContent = 'Could not load this project: ' + error.message;
            document.getElementById('tasks').replaceChildren();
        }
    }

    function parseTermFleetRows(content) {
        const decode = value => value.replace(/&#(\d{1,6});|&(amp|lt|gt|quot);/g, (entity, numeric, name) => {
            if (name) return { amp: '&', lt: '<', gt: '>', quot: '"' }[name];
            const n = Number(numeric);
            return n <= 0x10FFFF && ![0, 13, 10].includes(n) ? String.fromCodePoint(n) : entity;
        });
        return content.split('\n').filter(line => /^\| S\d+-\d+ \|/.test(line))
            .map(line => line.split('|').slice(1, -1).map(cell => decode(cell.trim())))
            .filter(row => row.length === 7 && /^S\d+\.\d+$/.test(row[6]))
            .map(([id, lane, task, status, priority, deps]) => [id, task, priority, status, deps, lane]);
    }

    // Match only canonical roadmap rows. Detail headings and acceptance tables
    // are preserved in the full document without being mistaken for new tasks.
    function parseRows(content) {
        return content.split('\n').filter(line => /^\| [A-Z]+-\d+ \|/.test(line)).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
            .filter(row => row.length === 6 && /^P[123]$/.test(row[2]) && ['PLANNED', 'IN PROGRESS', 'READY', 'DONE'].includes(row[3]) && ['finetuned', 'imagine-box'].includes(row[5]));
    }

    document.getElementById('refresh').addEventListener('click', refresh);
    refresh();
}());
