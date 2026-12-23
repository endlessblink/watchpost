'use strict';
// Tailscale Serve tells us who is calling with a Tailscale-User-Login header. Serve strips a forged copy from
// tailnet requests, but any program on this machine can talk to our TCP port directly and write that header itself.
// So the login is trusted only on requests that arrived through a unix socket that only Serve is pointed at
// (tailscale serve --https=8443 unix:/run/watchpost-hub/serve.sock). On the TCP port the header is ignored.
const fs = require('node:fs');
const http = require('node:http');

const VIA_SERVE = Symbol('watchpost.viaServe');

// The caller's Tailscale login, lowercased, or '' when the request did not come through Serve's socket.
function trustedLogin(req) {
    if (!req.socket?.[VIA_SERVE]) return '';
    return String(req.get?.('tailscale-user-login') ?? req.headers['tailscale-user-login'] ?? '').trim().toLowerCase();
}

// Serve the same app on a unix socket for Tailscale Serve. Returns the server, or null when no socket is set.
function listenServe(app, socketPath = process.env.WATCHPOST_SERVE_SOCKET, { mode = 0o600, log = console.log } = {}) {
    if (!socketPath) return null;
    try { if (fs.statSync(socketPath).isSocket()) fs.unlinkSync(socketPath); } catch { /* not there */ }
    const server = http.createServer(app);
    server.on('connection', s => { s[VIA_SERVE] = true; });
    server.listen(socketPath, () => { try { fs.chmodSync(socketPath, mode); } catch { /* ignore */ } log(`Serve socket: ${socketPath}`); });
    return server;
}

module.exports = { trustedLogin, listenServe, VIA_SERVE };
