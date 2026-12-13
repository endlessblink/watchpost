'use strict';
const fs=require('node:fs/promises');
const net=require('node:net');
const path=require('node:path');
const ready='termfleet-owner-note:available:v1\n';
const allowed=new Set(['S2.134','S2.138','S2.148']);

// Watchpost receives visibility only. Authentication and write approval always
// stay at the TermControl destination. This socket is never a browser endpoint.
function createOwnerNoteVisibility(socketPath,{uid=process.getuid(),timeout=300}={}){
 const inspect=async()=>{
   try{
     const home=path.dirname(socketPath);
     if(await fs.realpath(home)!==home)return false;
     const dir=await fs.lstat(home),socket=await fs.lstat(socketPath);
     return dir.isDirectory()&&dir.uid===uid&&(dir.mode&0o077)===0
       &&socket.isSocket()&&socket.uid===uid&&(socket.mode&0o077)===0;
   }catch{return false;}
 };
 function probe(){
   return new Promise(resolve=>{
     const client=net.createConnection({path:socketPath});
     let chunks=[],size=0,settled=false;
     const done=value=>{if(settled)return;settled=true; clearTimeout(timer);client.destroy();resolve(value);};
     const timer=setTimeout(()=>done(false),timeout);
     client.on('error',()=>done(false));
     client.on('data',b=>{size+=b.length;if(size>ready.length)done(false);else chunks.push(b);});
     client.on('end',()=>done(size===ready.length&&Buffer.concat(chunks).toString('utf8')===ready));
     client.on('close',()=>done(false));
   });
 }
 return async(tasks,isCanonical)=>{
   if(isCanonical!==true||!tasks.some(t=>t.dot_managed===true&&allowed.has(t.sourceId)))return tasks;
   if(!(await inspect())||!(await probe()))return tasks;
   return tasks.map(t=>t.dot_managed===true&&allowed.has(t.sourceId)?{...t,owner_note_available:true}:t);
 };
}
module.exports={createOwnerNoteVisibility};
