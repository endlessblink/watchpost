'use strict';
const { randomUUID } = require('crypto');
// AI Work Factory: every agent (builder, designer, QA, reviewer, AI judge) starts with a clean, explicit
// environment, never the parent's. A factory started from inside an agent session (the desktop app, a terminal
// agent) would otherwise hand its own session markers to the agents it starts, and the owner's rules would treat a
// headless builder as that interactive session (11.11.2026: real Claude builders were asked for a task-list tool
// they do not have, because they inherited CLAUDE_CODE_ENTRYPOINT=claude-desktop).
// Only what an agent needs passes: where programs are, who and where the user is, language, temp folders, the
// sign-in of the agent tools, and the FACTORY_* values of the task. A project may add names in "agentEnv".
const PASS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TERM',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OLLAMA_URL', 'FACTORY_OLLAMA_MODEL', 'WATCHPOST_URL', 'WATCHPOST_URL_FILE',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];
const PASS_PREFIX = ['LC_', 'FACTORY_'];
// Never passed, even if a project asks: markers of the session that started the factory, and every model-provider
// key, token or provider switch (Noam, 11.11.2026: "never use paid credits, only CLI auth"). The agent CLIs then
// fall back to their own signed-in accounts, which signin.js checks before an agent starts.
const NEVER = /^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_SESSION|CODEX_COMPANION|CODEX_SESSION|TERMFLEET_|CCD_|MCP_|VSCODE_|INVOCATION_ID$|ANTHROPIC_|OPENAI_|AZURE_OPENAI|AWS_|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_PROJECT$|VERTEX|BEDROCK|GEMINI_|GROQ_|MISTRAL_|OPENROUTER_|COHERE_|DEEPSEEK_|XAI_)|(_API_KEY|_AUTH_TOKEN|_ACCESS_TOKEN|_SECRET_KEY)$/;

function agentEnv(extra = {}, { from = process.env, allow = [] } = {}) {
    const env = {};
    for (const [k, v] of Object.entries(from)) {
        if (v === undefined || NEVER.test(k) || k === 'WP_AGENT_ID') continue;
        if (PASS.includes(k) || PASS_PREFIX.some(p => k.startsWith(p)) || allow.includes(k)) env[k] = v;
    }
    for (const [k, v] of Object.entries(extra)) if (!NEVER.test(k) && v !== undefined) env[k] = String(v);
    // A child must never renew or change its parent's task under an inherited identity.
    if (!env.WP_AGENT_ID) env.WP_AGENT_ID = `factory:${randomUUID()}`;
    return env;
}
// Is this process itself running inside an agent session? (The factory check warns about it.)
function insideAgentSession(from = process.env) {
    return Object.keys(from).filter(k => /^(CLAUDE_CODE_ENTRYPOINT|CLAUDECODE|CODEX_COMPANION_SESSION_ID|CODEX_SESSION_ID)$/.test(k));
}

module.exports = { agentEnv, insideAgentSession, NEVER };
