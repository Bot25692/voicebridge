import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const token='sandbox-test-token-not-for-production';
async function startServer(database){
  const server=spawn(process.execPath,['server/index.mjs'],{
    env:{...process.env,PORT:'0',ENABLE_LIVE_CALLS:'false',DATABASE_PATH:database,DASHBOARD_TOKEN:token,DRIVERS_JSON:'[]'},
    stdio:['ignore','pipe','pipe']
  });
  let port;
  try{
    port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Server startup timeout')),10000);
      server.stdout.on('data',chunk=>{
        const match=chunk.toString().match(/localhost:(\d+)/);
        if(match){clearTimeout(timer);resolve(Number(match[1]));}
      });
      server.on('exit',n=>{clearTimeout(timer);reject(Error('Premature server exit '+n))});
      server.on('error',reject);
    });
  }catch(e){server.kill();throw e;}
  return {server,url:'http://127.0.0.1:'+port};
}
async function stop(s){s.server.kill();await once(s.server,'exit')}
test('API sandbox is authenticated, no Twilio requests, and records survive process restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-api-')),file=join(dir,'sandbox.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let s=await startServer(file);
  const headers={Authorization:'Bearer '+token};
  let id;
  try{
    assert.equal((await fetch(s.url+'/api/state')).status,401);
    assert.equal((await fetch(s.url+'/api/demo/run',{method:'POST'})).status,401);
    const module=await fetch(s.url+'/conversation.mjs');assert.equal(module.status,200);assert.match(module.headers.get('content-type'),/javascript/);
    const health=await (await fetch(s.url+'/health')).json();
    assert.equal(health.liveEnabled,false);
    const r=await fetch(s.url+'/api/demo/run',{method:'POST',headers});
    assert.equal(r.status,200);const result=await r.json();id=result.id;
    assert.equal(result.status,'completed');
    const state=await (await fetch(s.url+'/api/state',{headers})).json();
    assert.equal(state.mode,'sandbox');assert.equal(state.database.type,'SQLite');
    assert.equal(state.jobs[0].assignee,'Priya Raman');
    assert.equal(state.jobs[0].attempts.length,2);
    assert.equal((await fetch(s.url+'/twilio/inbound',{method:'POST',body:'From=%2B15550000001'})).status,403);
  }finally{await stop(s);}
  s=await startServer(file);
  try{
    const state=await (await fetch(s.url+'/api/state',{headers})).json();
    assert.equal(state.jobs[0].id,id);assert.equal(state.jobs[0].status,'completed');
    assert.equal(state.contacts.find(c=>c.id==='demo-b').status,'busy');
    const r=await fetch(s.url+'/api/driver/availability',{method:'POST',headers,body:new URLSearchParams({id:'demo-b',status:'available'})});
    assert.equal(r.status,200);
    assert.equal((await r.json()).contacts.find(c=>c.id==='demo-b').status,'available');
  }finally{await stop(s);}
});
test('authenticated conversation endpoint revalidates consent and persists custom corrected request',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-conversation-')),file=join(dir,'sandbox.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let s=await startServer(file);
  const headers={Authorization:'Bearer '+token};
  const inputs=['Route 24','Before 4 PM','Actually, make it 5 PM','Yes, but change it to Route 26','Yes'];
  const body=(utterances,scenario='fallback')=>new URLSearchParams({utterances:JSON.stringify(utterances),scenario});
  let id;
  try{
    const url=s.url+'/api/demo/conversation';
    assert.equal((await fetch(url,{method:'POST',body:body(inputs)})).status,401);
    assert.equal((await fetch(url,{method:'POST',headers,body:body(inputs.slice(0,-1))})).status,409);
    const before=await (await fetch(s.url+'/api/state',{headers})).json();assert.equal(before.jobs.length,0);
    assert.equal((await fetch(url,{method:'POST',headers,body:new URLSearchParams({utterances:'[]',scenario:'unknown'})})).status,409);
    const r=await fetch(url,{method:'POST',headers,body:body(inputs,'no-answer')});assert.equal(r.status,200);id=(await r.json()).id;
    const data=await (await fetch(s.url+'/api/state',{headers})).json();
    const j=data.jobs.find(j=>j.id===id);
    assert.equal(j.task,'Route 26');assert.equal(j.deadline,'5 PM');assert.equal(j.status,'completed');assert.equal(j.callbackStatus,'completed');
    assert.equal(j.attempts[0].status,'no-answer');assert.equal(j.assignee,'Priya Raman');
    const noDriver=await fetch(url,{method:'POST',headers,body:body(inputs,'unfilled')});assert.equal(noDriver.status,200);
    const failedId=(await noDriver.json()).id;
    const updated=await (await fetch(s.url+'/api/state',{headers})).json();
    const failed=updated.jobs.find(j=>j.id===failedId);assert.equal(failed.status,'failed');assert.equal(failed.assignee,null);assert.equal(failed.callbackStatus,'completed');
  }finally{await stop(s);}
  s=await startServer(file);
  try{
    const data=await (await fetch(s.url+'/api/state',{headers})).json();
    assert.equal(data.jobs.find(j=>j.id===id).deadline,'5 PM');
    assert.equal(data.jobs.find(j=>j.id===id).status,'completed');
    assert.equal(data.jobs.length,2);
  }finally{await stop(s);}
});
