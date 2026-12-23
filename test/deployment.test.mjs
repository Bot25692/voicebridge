import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readConfig} from '../server/config.mjs';
import twilio from 'twilio';
import WebSocket from 'ws';

const token='test-only-dashboard-token-123456';
const auth='test-only-fake-twilio-token';
const base='https://voicebridge.example';
const sid='AC'+'a'.repeat(32);
const manager='+15550000001',number='+15550000002';
const roster=JSON.stringify([{id:'a',name:'Fictional Driver',phone:'+15550000003',status:'available',consented:true}]);

test('deployment config defaults to safe sandbox and separates mode-specific disk files',()=>{
  const sandbox=readConfig({NODE_ENV:'production',DASHBOARD_TOKEN:token,DATABASE_DIR:'/var/data',RENDER_EXTERNAL_URL:'https://voicebridge.example/',PORT:'10000'});
  assert.equal(sandbox.live,false);assert.equal(sandbox.host,'0.0.0.0');assert.equal(sandbox.base,base);assert.equal(sandbox.dbPath,'/var/data/sandbox.sqlite');
  const live=readConfig({NODE_ENV:'production',DASHBOARD_TOKEN:token,DATABASE_DIR:'/var/data',RENDER_EXTERNAL_URL:base,PORT:'10000',ENABLE_LIVE_CALLS:'true',TWILIO_ACCOUNT_SID:sid,TWILIO_AUTH_TOKEN:auth,TWILIO_PHONE_NUMBER:number,DISPATCHER_PHONE:manager,DRIVERS_JSON:roster,LLM_API_KEY:'fake'});
  assert.equal(live.dbPath,'/var/data/live.sqlite');assert.equal(live.live,true);
});
test('production rejects missing token, relative or in-memory storage, invalid origins and unsafe flags',()=>{
  assert.throws(()=>readConfig({NODE_ENV:'production',DATABASE_DIR:'/var/data'}),/DASHBOARD_TOKEN/);
  assert.throws(()=>readConfig({NODE_ENV:'production',DASHBOARD_TOKEN:token}),/absolute/);
  assert.throws(()=>readConfig({NODE_ENV:'production',DASHBOARD_TOKEN:token,DATABASE_PATH:':memory:'}),/absolute/);
  assert.throws(()=>readConfig({NODE_ENV:'production',DASHBOARD_TOKEN:token,DATABASE_DIR:'/var/data',PORT:'0'}),/PORT/);
  for(const url of ['http://host.example','https://bad.example/path','https://user:password@bad.example','https://bad.example/?x=1','https://bad.example/#fragment'])assert.throws(()=>readConfig({PUBLIC_BASE_URL:url}),/HTTPS origin/);
  assert.throws(()=>readConfig({ENABLE_LIVE_CALLS:'TRUE'}),/exactly/);
  assert.throws(()=>readConfig({ENABLE_LIVE_CALLS:'true',DASHBOARD_TOKEN:token}),/Live mode requires/);
});

// Explicitly block every outbound HTTP(S) request and fetch inside child process.
// This exercises the live-mode HTTP/WS adapter with fictitious credentials
// without connecting to Twilio or any model/provider service.
const denyNetwork='import http from "node:http";import https from "node:https";import {syncBuiltinESMExports} from "node:module";http.request=https.request=()=>{throw Error("Outbound HTTP blocked in test")};globalThis.fetch=async()=>{throw Error("Outbound fetch blocked in test")};syncBuiltinESMExports();';
async function start(file){
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(denyNetwork),'server/index.mjs'],{
    env:{...process.env,NODE_ENV:'test',PORT:'0',BIND_HOST:'127.0.0.1',DATABASE_PATH:file,ENABLE_LIVE_CALLS:'true',PUBLIC_BASE_URL:base,TWILIO_ACCOUNT_SID:sid,TWILIO_AUTH_TOKEN:auth,TWILIO_PHONE_NUMBER:number,DISPATCHER_PHONE:manager,DRIVERS_JSON:roster,DASHBOARD_TOKEN:token,LLM_API_KEY:'fake-not-a-key'},stdio:['ignore','pipe','pipe']
  });
  try{
    const port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Server start timeout')),10000);
      child.stdout.on('data',c=>{const m=c.toString().match(/localhost:(\d+)/);if(m){clearTimeout(timer);resolve(+m[1]);}});
      child.on('exit',code=>{clearTimeout(timer);reject(Error('Server exited: '+code));});
      child.on('error',reject);
    });
    return {child,url:'http://127.0.0.1:'+port,ws:'ws://127.0.0.1:'+port+'/relay'};
  }catch(e){child.kill();throw e;}
}
async function stop(s){if(s.child.exitCode!==null)return;const end=once(s.child,'exit');s.child.kill('SIGTERM');await end;}
function signature(path,params){return twilio.getExpectedTwilioSignature(auth,base+path,params);}
async function incoming(s,callSid,from=manager,sig=true){
  const params={From:from,To:number,CallSid:callSid};
  return fetch(s.url+'/twilio/inbound',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Twilio-Signature':sig?signature('/twilio/inbound',params):'invalid'},body:new URLSearchParams(params)});
}
async function connect(s,callSid){
  const ws=new WebSocket(s.ws,{headers:{'X-Twilio-Signature':signature('/relay',{})}});
  await once(ws,'open');ws.send(JSON.stringify({type:'setup',callSid}));
  return ws;
}
async function prompt(ws,text){
  const response=once(ws,'message');
  ws.send(JSON.stringify({type:'prompt',voicePrompt:text,last:true}));
  const [raw]=await response;const msg=JSON.parse(raw.toString());assert.equal(msg.type,'text');assert.equal(msg.last,true);return msg.token;
}
async function state(s){return (await fetch(s.url+'/api/state',{headers:{Authorization:'Bearer '+token}})).json();}
async function until(s,condition){for(let i=0;i<50;i++){const data=await state(s);if(condition(data))return data;await new Promise(r=>setTimeout(r,20));}throw Error('Expected server state not reached');}
async function approved(s,callSid){
  const r=await incoming(s,callSid);assert.equal(r.status,200);assert.match(await r.text(),/wss:\/\/voicebridge\.example\/relay/);
  const ws=await connect(s,callSid);
  assert.match(await prompt(ws,'Route 24'),/deadline/i);
  assert.match(await prompt(ws,'Before 4 PM'),/Route 24 by 4 PM/i);
  assert.match(await prompt(ws,'Actually, make it 5 PM'),/Route 24 by 5 PM/i);
  assert.match(await prompt(ws,'Yes'),/Approved/);
  return ws;
}
test('signed relay handshake validates caller and consent, cancellation/abnormal disconnect never dial', {timeout:20000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-deployment-')),file=join(dir,'live.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=await start(file);let active;
  try{
    assert.equal((await fetch(s.url+'/health')).status,200);
    assert.equal((await incoming(s,'CAwrong',manager,false)).status,403);
    const unauthorized=await incoming(s,'CAunknown','+15550000004');
    assert.match(await unauthorized.text(),/restricted/);
    const bad=new WebSocket(s.ws,{headers:{'X-Twilio-Signature':'invalid'}});
    const [err]=await once(bad,'error');assert.match(err.message,/403/);
    const r=await incoming(s,'CAtest1');assert.equal(r.status,200);assert.match(await r.text(),/ConversationRelay/);
    active=await connect(s,'CAtest1');
    assert.match(await prompt(active,'Route 24'),/deadline/);
    // A second signed socket cannot displace the valid active manager session.
    const duplicate=await connect(s,'CAtest1');
    const [duplicateCode]=await once(duplicate,'close');assert.equal(duplicateCode,1008);
    assert.match(await prompt(active,'Before 4 PM'),/Route 24 by 4 PM/);
    assert.match(await prompt(active,'Actually, make it 5 PM'),/Route 24 by 5 PM/);
    assert.match(await prompt(active,'Yes'),/Approved/);
    assert.match(await prompt(active,'Cancel'),/Cancelled/);
    active.close(1000);await once(active,'close');active=null;
    const data=await until(s,x=>x.jobs[0]?.status==='cancelled');
    assert.equal(data.jobs[0].deadline,'5 PM');assert.deepEqual(data.jobs[0].attempts,[]);
    active=await approved(s,'CAtest2');
    active.terminate();await once(active,'close');active=null;
    const after=await until(s,x=>x.jobs.length===2&&x.jobs.every(j=>j.status==='cancelled'));
    assert.ok(after.jobs.every(j=>j.attempts.length===0));
    // Sandbox endpoint must not operate in this mode.
    assert.equal((await fetch(s.url+'/api/demo/run',{method:'POST',headers:{Authorization:'Bearer '+token}})).status,409);
  }finally{active?.terminate();await stop(s);}
});
test('shutdown with approved open call leaves job for review instead of dialing', {timeout:20000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-shutdown-')),file=join(dir,'live.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let s=await start(file);let ws;
  try{
    ws=await approved(s,'CAshutdown');
    const before=await state(s);assert.equal(before.jobs[0].status,'dispatching');assert.deepEqual(before.jobs[0].attempts,[]);
    await stop(s);ws.terminate();
    s=await start(file);
    const after=await state(s);assert.equal(after.jobs[0].status,'needs-review');assert.deepEqual(after.jobs[0].attempts,[]);
  }finally{ws?.terminate();await stop(s);}
});
test('production sandbox runs health checks and authenticated API using a persistent absolute directory', {timeout:15000}, async t=>{
  const {createServer}=await import('node:net');
  const reserved=createServer();reserved.listen(0,'127.0.0.1');await once(reserved,'listening');
  const port=reserved.address().port;await new Promise(resolve=>reserved.close(resolve));
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-prod-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const child=spawn(process.execPath,['server/index.mjs'],{env:{...process.env,NODE_ENV:'production',ENABLE_LIVE_CALLS:'false',PORT:String(port),BIND_HOST:'127.0.0.1',DASHBOARD_TOKEN:token,DATABASE_DIR:dir,DATABASE_PATH:'',PUBLIC_BASE_URL:'',RENDER_EXTERNAL_URL:base,DRIVERS_JSON:'[]'},stdio:['ignore','pipe','pipe']});
  const s={child,url:'http://127.0.0.1:'+port};
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Production start timeout')),10000);
      child.stdout.on('data',c=>{if(c.toString().includes('VoiceBridge listening')){clearTimeout(timer);resolve();}});
      child.on('exit',code=>{clearTimeout(timer);reject(Error('Production exited: '+code));});
      child.on('error',reject);
    });
    const r=await fetch(s.url+'/health');assert.equal(r.status,200);assert.equal((await r.json()).liveEnabled,false);
    assert.equal((await fetch(s.url+'/api/state')).status,401);
    const r2=await fetch(s.url+'/api/demo/run',{method:'POST',headers:{Authorization:'Bearer '+token}});assert.equal(r2.status,200);
    const current=await state(s);assert.equal(current.deployment.production,true);assert.equal(current.deployment.publicOriginConfigured,true);assert.equal(current.database.persistent,true);assert.equal(current.jobs[0].status,'completed');
    const {existsSync}=await import('node:fs');assert.equal(existsSync(join(dir,'sandbox.sqlite')),true);assert.equal(existsSync(join(dir,'live.sqlite')),false);
  }finally{await stop(s);}
});
