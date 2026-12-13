'use strict';
const {observeWorkstream}=require('./workstream-state.cjs');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const props=['Id','InvocationID','ActiveState','SubState','ExecMainPID'];
function parseSystemdProperties(stdout,expected) {
    const fields={};
    for (const line of String(stdout).split('\n').filter(Boolean)) {
        const split=line.indexOf('=');const key=line.slice(0,split);
        if(split<1||!props.includes(key)||Object.hasOwn(fields,key))return null;
        fields[key]=line.slice(split+1);
    }
    if(props.some(k=>!Object.hasOwn(fields,k))||fields.Id!==expected)return null;
    return {id:fields.Id,invocationId:fields.InvocationID,activeState:fields.ActiveState,subState:fields.SubState,pid:Number(fields.ExecMainPID)};
}
async function observeRegisteredUnit({registration,read=exec,clock=Date.now}) {
    if(!registration)return {state:'not-observed'};
    const {id,invocationId}=registration;
    if(!/^termfleet-(design|bot|mobile)-private-[0-9a-f]{4,12}\.service$/.test(id)
        || !/^[0-9a-f]{32}$/.test(invocationId))return {state:'unknown'};
    const start=clock();
    try {
        const {stdout}=await read('/usr/bin/systemctl',['--user','show',...props.map(k=>'-p'+k),id],{timeout:1500,maxBuffer:8192});
        const row=parseSystemdProperties(stdout,id);
        return observeWorkstream({registeredRun:{id,invocationId},observation:row&&{...row,observedAt:start},now:clock()});
    }catch{return {state:'unknown'};}
}
module.exports={parseSystemdProperties,observeRegisteredUnit};
