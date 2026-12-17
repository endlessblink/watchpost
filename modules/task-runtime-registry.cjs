'use strict';
const fs=require('node:fs');
const {createTaskObservations}=require('./task-observations.cjs');

function readPrivateRegistrations(filename) {
    let fd;
    try {
        fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=fs.fstatSync(fd);
        if (!st.isFile() || st.uid!==process.getuid() || (st.mode&0o777)!==0o600 || st.size>8192) return null;
        const buf=Buffer.alloc(8193);
        const size=fs.readSync(fd,buf,0,buf.length,null);
        if(size>8192)return null;
        const value=JSON.parse(buf.subarray(0,size).toString('utf8'));
        return Array.isArray(value)?value:null;
    } catch (error) {
        return error.code==='ENOENT'?[]:null;
    } finally {
        if(fd!==undefined)fs.closeSync(fd);
    }
}
function createRuntimeRead(filename,observe) {
    return async function projectRuntime(tasks,binding) {
        if(binding!=='termfleet')return tasks;
        const registrations=readPrivateRegistrations(filename);
        try {
            if(registrations===null)throw Error('Cannot verify registry');
            return await createTaskObservations(registrations,observe)(tasks,binding);
        } catch {
            return tasks;
        }
    };
}
module.exports={createRuntimeRead,readPrivateRegistrations};
