#!/usr/bin/env node
// A planner for the AI Work Factory that uses a local model through Ollama (no cloud call, no cost). For trials and
// small projects; real work keeps a signed-in agent. It reads the factory's brief and the project's tracked source
// (small projects only), and writes the plan JSON to FACTORY_PLAN_FILE. The factory's rules then accept or refuse it.
//   planner settings: { "name": "ollama-planner", "argv": ["node", "<this file>"] }   model: $FACTORY_OLLAMA_MODEL
'use strict';
const fs = require('fs');
const { execFileSync } = require('child_process');

const model = process.env.FACTORY_OLLAMA_MODEL || 'gemma4:e4b';
const url = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const MAX = 30000;

(async () => {
    const brief = process.env.FACTORY_BRIEF_TEXT || '';
    let source = '';
    for (const f of execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(f => f && !/\.(png|jpg|lock|sqlite)$/.test(f))) {
        const text = fs.readFileSync(f, 'utf8');
        if (source.length + text.length > MAX) { source += `\n(more files not shown)\n`; break; }
        source += `\n--- ${f}\n${text}`;
    }
    const prompt = `${brief}\n\nThe project's files:${source}\n\nAnswer with the plan JSON only.`;
    const r = await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, stream: false, format: 'json', options: { temperature: /previous plan was refused/.test(brief) ? 0.4 : 0, num_ctx: 16384 } }) });
    if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
    const text = (await r.json()).response || '';
    JSON.parse(text);
    fs.writeFileSync(process.env.FACTORY_PLAN_FILE, text);
    console.log(`plan written by ${model} (${text.length} characters)`);
})().catch(e => { console.error(e.message); process.exit(1); });
