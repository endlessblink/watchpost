'use strict';
// Read from the project-owned canonical SQLite generation, not a Watchpost cache.
const {createHash}=require('node:crypto');
const Database=require('better-sqlite3');
const statuses={Planned:'planned', Working:'in_progress', Verifying:'review', Done:'done', 'Needs verification':'review', Superseded:'superseded'};
// Closed without being done (replaced by other work): archived, never open, never counted as done.
const closed=s=>s==='done'||s==='superseded';
const decode=s=>s.replace(/&#(\d{1,6});|&(amp|lt|gt|quot);/g,(raw,n,name)=>{
 if(name)return {amp:'&',lt:'<',gt:'>',quot:'"'}[name];
 const point=Number(n);return point<=0x10ffff&&point!==0?String.fromCodePoint(point):raw;
});
function readTermFleetPlan(configuredPath,{ownership=false,timeout=1500}={}) {
 const db=new Database(configuredPath,{readonly:true,fileMustExist:true,timeout});
 try{
  db.pragma('query_only = ON');
  const read=db.transaction(()=>{
   const doc=db.prepare('SELECT m.generation, g.master_bytes, g.master_sha256 FROM plan_meta m JOIN plan_generations g ON m.generation=g.generation WHERE m.singleton=1').get();
   if(!doc||typeof doc.master_bytes!=='string'||createHash('sha256').update(doc.master_bytes).digest('hex')!==doc.master_sha256)throw Error('Canonical plan snapshot not confirmed');
   const authority=new Map(db.prepare(`SELECT ${ownership?'task_id,row_revision,scope_revision,scope_sha256':'task_id'} FROM plan_authority WHERE active=1`).all().map(r=>[r.task_id,r]));
   const known=new Set(authority.keys());
   // Management is an opt-in label, never a run status or authorization grant.
   const dotMarks=new Map();
   for(const row of db.prepare("SELECT task_id,operation_id,result_json FROM plan_operations WHERE operation_id LIKE 'dot-managed-v1:%' ORDER BY generation").iterate()){
    const identity=/^dot-managed-v1:(on|off):([A-Z][A-Z0-9]*\.\d+):[A-Za-z0-9-]{1,60}$/.exec(row.operation_id);
    if(!identity||identity[2]!==row.task_id||!known.has(row.task_id))continue;
    let result;try{result=JSON.parse(row.result_json);}catch{continue;}
    if(result.id!==row.task_id||result.note!==(identity[1]==='on'?'בטיפול Dot':'הוסר הסימון בטיפול Dot'))continue;
    dotMarks.set(row.task_id,identity[1]==='on');
   }
   const tasks=[],seen=new Set();
   for(const line of doc.master_bytes.split('\n')){
    if(!/^\| [A-Z][A-Z0-9]*-\d+ \|/.test(line))continue;
    const parts=line.split('|').slice(1,-1).map(v=>decode(v.trim()));
    if(parts.length!==7)continue;
    const [id,lane,body,display,priority,deps,sourceId]=parts;
    if(!known.has(sourceId))continue;
    if(seen.has(sourceId))throw Error('Ambiguous canonical plan task');
    if(!Object.hasOwn(statuses,display))throw Error('Unrecognized canonical plan status: '+display);
    seen.add(sourceId);const sep=body.indexOf(' — Progress: ');
    const a=authority.get(sourceId);
    if(ownership&&(!Number.isSafeInteger(a.row_revision)||!Number.isSafeInteger(a.scope_revision)||!/^[a-f0-9]{64}$/.test(a.scope_sha256)))throw Error('Canonical task revision not confirmed');
    tasks.push({id,sourceId,lane,dot_managed:dotMarks.get(sourceId)===true,title:sep<0?body:body.slice(0,sep),progress:sep<0?'':body.slice(sep+13),priority,status:statuses[display],deps:deps==='-'?[]:deps.split(/[,;\s]+/).filter(Boolean),
      ...(ownership?{row_revision:a.row_revision,scope_revision:a.scope_revision,scope_sha256:a.scope_sha256}:{})});
   }
   if(ownership&&seen.size!==known.size)throw Error('Canonical task projection is incomplete');
   return {generation:doc.generation,tasks};
  });
  return read();
 }finally{db.close();}
}
module.exports={readTermFleetPlan};

// A server-owned project binding, independent of a browser-supplied cwd.
function configuredTermFleetBinding(project,expectedRoot,expectedPlan) {
  return project?.name==='termfleet' && project.root===expectedRoot && project.masterPlan===expectedPlan;
}
function createTermFleetEngine(configuredPath) {
  const {generation,tasks}=readTermFleetPlan(configuredPath);
  const list=tasks.map(t=>({...t,managed_plan:true,audit_note:t.progress,description:t.progress,dependencies:t.deps}));
  const byId=new Map(list.flatMap(t=>[[t.id,t],[t.sourceId,t]]));
  const open=list.filter(t=>!closed(t.status));
  const waiting=t=>t.deps.some(d=>byId.get(d)?.status!=='done');
  const reject=()=>{throw Error('Edit the canonical TermFleet plan through its supported editor');};
  return {
    generation,
    getTasks:(f={})=>(f.archivedOnly?list.filter(t=>closed(t.status)):f.includeArchived?list:open).filter(t=>(!f.status||t.status===f.status)&&(!f.priority||t.priority===f.priority)),
    getTask:id=>byId.get(id)??null,
    getReady:()=>open.filter(t=>t.status==='planned'&&!waiting(t)),
    getBlocked:()=>open.filter(waiting),
    getGraph:()=>({nodes:list,links:list.flatMap(t=>t.deps.map(d=>({source:byId.get(d)?.id??d,target:t.id})))}),
    getStats:()=>({total:open.length,archived:list.length-open.length,byStatus:counts(list,'status'),byPriority:counts(list,'priority')}),
    projectStats:()=>({total:open.length,done:0,archived:list.length-open.length,inProgress:list.filter(t=>t.status==='in_progress').length,planned:list.filter(t=>t.status==='planned').length,paused:0,review:list.filter(t=>t.status==='review').length}),
    isDbFirst:()=>true,
    closeDb:()=>{},
    updateStatus:reject,writeBackStatus:reject,addDep:reject,removeDep:reject,addComment:reject,syncFromMarkdown:reject
  };
}
function counts(list,key){return Object.entries(list.reduce((r,t)=>{r[t[key]]=(r[t[key]]||0)+1;return r;},Object.create(null))).map(([value,count])=>({[key]:value,count}));}
module.exports.configuredTermFleetBinding=configuredTermFleetBinding;
module.exports.createTermFleetEngine=createTermFleetEngine;
