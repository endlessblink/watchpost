'use strict';
const {observeRegisteredUnit}=require('./workstream-observer.cjs');

const lanes=Object.freeze({'S2.134':'design','S2.138':'bot','S2.148':'mobile'});

// Registrations are supplied at server startup by a trusted local controller.
// No browser identifiers are accepted as units, registrations or invocations.
function createTaskObservations(registrations=[], observe=observeRegisteredUnit) {
    if (!Array.isArray(registrations) || registrations.length>3) throw Error('Invalid run registry');
    const byTask=new Map(), units=new Set();
    for (const row of registrations) {
        const {taskId,id,invocationId}=row??{};
        const lane=Object.hasOwn(lanes,taskId)&&lanes[taskId];
        if (!lane || typeof id!=='string' || typeof invocationId!=='string' ||
            !new RegExp('^termfleet-'+lane+'-private-[0-9a-f]{4,12}\\.service$').test(id) ||
            !/^[0-9a-f]{32}$/.test(invocationId) || byTask.has(taskId) || units.has(id)) {
            throw Error('Untrusted or ambiguous run registration');
        }
        byTask.set(taskId,Object.freeze({id,invocationId}));
        units.add(id);
    }
    return async function decorate(tasks,binding) {
        if (binding!=='termfleet') return tasks;
        const observed=new Map();
        await Promise.all(tasks.filter(task=>task.dot_managed===true && Object.hasOwn(lanes,task.sourceId))
            .map(task=>{
                const id=task.sourceId;
                if (!observed.has(id)) observed.set(id,Promise.resolve().then(async()=>{
                    const registration=byTask.get(id);
                    if (!registration) return {state:'not-observed'};
                    const result=await observe({registration});
                    // Project only the status and timestamp, never unit/PID/args.
                    if (['running','stopped'].includes(result?.state) && Number.isFinite(result.observedAt)) {
                        return {state:result.state,observedAt:result.observedAt};
                    }
                    return {state:'unknown'};
                }).catch(()=>({state:'unknown'})));
                return observed.get(id);
            }));
        return await Promise.all(tasks.map(async(task)=>observed.has(task.sourceId)&&task.dot_managed===true
            ? {...task,runtime:await observed.get(task.sourceId)} : task));
    };
}

module.exports={createTaskObservations};
