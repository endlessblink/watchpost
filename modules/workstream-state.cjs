'use strict';
// Read-side only: task workflow state never grants authority or proves a running process.
function observeWorkstream({registeredRun, observation, now, staleAfterMs=30000}) {
    if (!registeredRun) return { state: 'not-observed' };
    const t=observation?.observedAt;
    if (!Number.isFinite(now)||!Number.isFinite(staleAfterMs)||staleAfterMs<0
        || !Number.isFinite(t)||t>now||now-t>staleAfterMs) return { state: 'unknown' };
    if (!registeredRun.id||!registeredRun.invocationId||observation.id!==registeredRun.id
        || observation.invocationId!==registeredRun.invocationId) return { state: 'unknown' };
    if (observation.activeState==='active'&&observation.subState==='running'
        && Number.isInteger(observation.pid)&&observation.pid>0) return { state: 'running', observedAt:t };
    if (observation.activeState==='failed') return { state: 'stopped', observedAt:t };
    if (observation.activeState==='inactive') return { state: 'stopped', observedAt:t };
    return { state: 'unknown' };
}
module.exports={observeWorkstream};
