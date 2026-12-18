'use strict';

// Ownership changes only. Status, completion and evidence still belong to the
// project's canonical editor. Match the actual route, not an arbitrary prefix.
function isOwnershipWrite(req) {
    const pathname = String(req.originalUrl || '').split('?')[0];
    return req.method === 'POST' && /^\/api\/task\/(?:next|[^/]+\/(?:claim|lease))\/?$/.test(pathname);
}

function createCanonicalTaskWriteGuard({ projectForRequest, hasTermFleetPlan, resolvePlanForRequest, isTermFleetPlanPath }) {
    return (req, res, next) => {
        if (['GET', 'HEAD'].includes(req.method)) return next();
        const selected = projectForRequest(req);
        const registered = hasTermFleetPlan(selected);
        const canonicalPath = isTermFleetPlanPath(resolvePlanForRequest(req));
        const named = req.query?.project === 'termfleet' || req.body?.project === 'termfleet';
        if (!named && !registered && !canonicalPath) return next();
        if (registered && canonicalPath && isOwnershipWrite(req)) return next();
        return res.status(409).json({
            error: 'Use the canonical TermFleet plan editor; this view does not write through the legacy task cache.',
            code: 'CANONICAL_PLAN_WRITE_REQUIRED',
        });
    };
}

module.exports = { createCanonicalTaskWriteGuard, isOwnershipWrite };
