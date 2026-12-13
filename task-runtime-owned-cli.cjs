'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {parseSystemdProperties}=require('./modules/workstream-observer.cjs');
const {writeRunSnapshot}=require('./modules/task-runtime-snapshot.cjs');
const {createTaskObservations}=require('./modules/task-observations.cjs');
const keys=['Id','InvocationID','ActiveState','SubState','ExecMainPID'];
const [which,taskId,id,invocationId,...extra]=process.argv.slice(2);
if(extra.length || !['register','retire'].includes(which))throw Error('Expected exact run registration or retirement');
const row={taskId,id,invocationId};
createTaskObservations([row]); // validate the unit allowlist before any command
const file=path.join(os.homedir(),'.local/state/watchpost-termfleet-runtime/active-runs.json');
const dir=path.dirname(file);
const lock=path.join(dir,'.watchpost-runtime.lock');
const dirStat=fs.lstatSync(dir);
if(!dirStat.isDirectory()||dirStat.uid!==process.getuid()||(dirStat.mode&0o777)!==0o700)throw Error('Registry directory is not private');
const fd=fs.openSync(lock,fs.constants.O_NOFOLLOW|fs.constants.O_CREAT|fs.constants.O_RDWR,0o600);
try {
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600)throw Error('Registry lock is not private');
    // flock applies to the open file description, which this parent retains.
    execFileSync('/usr/bin/flock',['--exclusive','--timeout','3','3'],{stdio:['ignore','ignore','inherit',fd],timeout:4500});
    const updated=writeRunSnapshot(file,{[which]:row},r=>{
        const raw=execFileSync('/usr/bin/systemctl',['--user','show',...keys.map(k=>'-p'+k),r.id],{encoding:'utf8',timeout:1500,maxBuffer:8192});
        const sample=parseSystemdProperties(raw,r.id);
        return sample?.invocationId===r.invocationId&&sample.activeState==='active'&&sample.subState==='running'&&sample.pid>0;
    });
    console.log(updated?'updated':'unchanged');
} finally { fs.closeSync(fd); }
