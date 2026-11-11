#!/usr/bin/env node
// A plan judge for the AI Work Factory that uses a local model through Ollama (no cloud call, no cost), for trials.
// It reads the judge brief and the plan file, and writes its answer (ending in PASS or FAIL: <reason>) to argv[2].
//   planJudge settings: { "name": "ollama-judge", "argv": ["node", "<this file>", "{answerFile}"] }
//   model: $FACTORY_OLLAMA_JUDGE_MODEL (default qwen2.5:7b, a different model from the local planner)
'use strict';
const fs = require('fs');
const model = process.env.FACTORY_OLLAMA_JUDGE_MODEL || 'qwen2.5:7b';
const url = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
(async () => {
    const plan = fs.readFileSync(process.env.FACTORY_PLAN_FILE, 'utf8');
    const prompt = `${process.env.FACTORY_BRIEF_TEXT}\n\nThe plan:\n${plan}\n\nList what he asked for, one line each, and say which task covers it and whether its test expects what he asked. Then the last line.`;
    const r = await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, stream: false, options: { temperature: 0, num_ctx: 16384 } }) });
    if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
    const text = (await r.json()).response || '';
    fs.writeFileSync(process.argv[2], text);
    console.log(text.split('\n').filter(Boolean).pop());
})().catch(e => { console.error(e.message); process.exit(1); });
