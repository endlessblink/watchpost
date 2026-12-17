'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {createTaskObservations}=require('./task-observations.cjs');
const {readPrivateRegistrations}=require('./task-runtime-registry.cjs');

// Called by the local owner runner, never by a browser. One runner holds the
// per-registry lock for this synchronous read/verify/replace transaction.
function writeRunSnapshot(filename,{register,retire},verifyRuntime) {
    if (!!register===!!retire) throw Error('One operation required');
    const dir=path.dirname(filename), stat=fs.lstatSync(dir);
    if (!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700) throw Error('Registry directory is not private');
    const existing=readPrivateRegistrations(filename);
    if(existing===null)throw Error('Invalid existing registry');
    createTaskObservations(existing);
    const entry=register??retire;
    createTaskObservations([entry]);
    const prior=existing.find(row=>row.taskId===entry.taskId);
    if(retire && (!prior || prior.id!==entry.id || prior.invocationId!==entry.invocationId)) return false;
    if(register && verifyRuntime({...entry})!==true)throw Error('Process evidence unavailable');
    const rows=existing.filter(row=>row.taskId!==entry.taskId);
    if(register)rows.push(entry);
    createTaskObservations(rows);
    const tmp=path.join(dir,'.run-snapshot-'+randomBytes(8).toString('hex'));
    let fd;
    try {
        fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);
        fs.writeFileSync(fd,JSON.stringify(rows));
        fs.fsyncSync(fd);
        fs.closeSync(fd);fd=undefined;
        fs.renameSync(tmp,filename);
        const dfd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
        try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
        return true;
    }finally{
        if(fd!==undefined)fs.closeSync(fd);
        try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}
    }
}
module.exports={writeRunSnapshot};
