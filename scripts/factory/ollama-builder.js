#!/usr/bin/env node
// A builder for the AI Work Factory that uses a local model through Ollama (no cloud call, no cost). For small
// tasks and for trials; real work keeps the default agent. It reads the factory brief, writes each file the task
// touches, saves the work and reports progress.
//   builder settings: { "name": "ollama-qwen", "argv": ["node", "<this file>"] }   model: $FACTORY_OLLAMA_MODEL
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const model = process.env.FACTORY_OLLAMA_MODEL || 'qwen2.5:7b';
const url = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const progress = note => fs.writeFileSync(process.env.FACTORY_PROGRESS, JSON.stringify({ note, spentUsd: 0, ...(note === 'done' ? { done: true } : {}) }));

(async () => {
    const brief = fs.readFileSync(process.env.FACTORY_BRIEF, 'utf8');
    const files = (process.env.FACTORY_TOUCHES || '').split('\n').filter(Boolean);
    if (!files.length) throw new Error('the task does not say which files it touches');
    for (const file of files) {
        progress(`writing ${file}`);
        const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '(the file does not exist yet)';
        const prompt = `${brief}\n\nWrite the complete new content of the file ${file}.\nCurrent content:\n${current}\n\n` +
            'Answer with the file content only, inside one fenced code block. No explanation.';
        const r = await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            // First attempt: the most likely answer. A retry must not repeat it word for word.
            body: JSON.stringify({ model, prompt, stream: false, options: { temperature: Number(process.env.FACTORY_ATTEMPT || 1) > 1 ? 0.6 : 0 } }) });
        if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
        const text = (await r.json()).response || '';
        const block = text.match(/```[\w-]*\n([\s\S]*?)```/);
        const content = (block ? block[1] : text).replace(/\s*$/, '\n');
        fs.mkdirSync(path.dirname(file) || '.', { recursive: true });
        fs.writeFileSync(file, content);
        console.log(`--- ${file} (${model})\n${content}`);
    }
    execFileSync('git', ['add', '--', ...files]);
    execFileSync('git', ['-c', 'user.name=ollama-builder', '-c', 'user.email=builder@factory', 'commit', '-qm', `${process.env.FACTORY_TASK}: ${files.join(', ')}\n\nAgent: ollama ${model}\nBuilt: ${process.env.FACTORY_TASK}`]);
    progress('done');
})().catch(e => { console.error(e.message); process.exit(1); });
