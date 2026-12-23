import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SQLiteStore} from '../server/database.mjs';
import {DispatchEngine} from '../server/engine.mjs';
import {sandboxContacts,sandboxTransport,runSandbox} from '../server/sandbox.mjs';
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'voicebridge-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'state.sqlite');
}

test('database persists completed workflow, history and availability across reopen',async t=>{
  const filename=fixture(t);
  let store=new SQLiteStore({filename,persistMessages:true,mode:'sandbox'});
  let engine=new DispatchEngine({store,contacts:sandboxContacts,transport:sandboxTransport});
  const job=await runSandbox(engine);
  assert.equal(job.status,'completed');
  assert.equal(job.assignee,'Priya Raman');
  const id=job.id;
  const before=engine.snapshot();
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM call_attempts').get().n,2);
  store.close();
  store=new SQLiteStore({filename,persistMessages:true,mode:'sandbox'});
  t.after(()=>store.close());
  engine=new DispatchEngine({store,contacts:sandboxContacts,transport:sandboxTransport});
  assert.equal(engine.get(id).status,'completed');
  assert.equal(engine.get(id).attempts[1].status,'accepted');
  assert.equal(engine.get(id).messages.length,before.jobs[0].messages.length);
  assert.equal(engine.contacts.find(c=>c.id==='demo-b').status,'busy');
  assert.equal(engine.events.length,before.events.length);
  assert.equal(engine.setAvailability('demo-b','available'),true);
  assert.equal(store.db.prepare("SELECT status FROM drivers WHERE id='demo-b'").get().status,'available');
});

test('a restart places unfinished jobs in manual review without redialing', async t=>{
  const filename=fixture(t),calls=[];
  const transport={async driver(j,c){calls.push(c.id);return {sid:'TEST-'+c.id};},async callback(){calls.push('callback');return {sid:'TEST-CB'};}};
  let store=new SQLiteStore({filename});
  let engine=new DispatchEngine({store,contacts:sandboxContacts,transport});
  const j=engine.createDraft('dispatcher',{task:'Route 7',deadline:'4 PM'});
  engine.approve(j.id);await engine.start(j.id);
  assert.deepEqual(calls,['demo-a']);
  store.close();
  store=new SQLiteStore({filename});t.after(()=>store.close());
  engine=new DispatchEngine({store,contacts:sandboxContacts,transport});
  const saved=engine.get(j.id);
  assert.equal(saved.status,'needs-review');
  assert.equal(saved.attempts[0].status,'interrupted');
  assert.throws(()=>engine.createDraft('dispatcher',{task:'Route 8',deadline:'6 PM'}));
  assert.equal(engine.setAvailability('demo-a','available'),false);
  await engine.start(saved.id);
  await engine.driverEnded(saved.id,'demo-a','TEST-demo-a','completed');
  assert.deepEqual(calls,['demo-a']);
  assert.equal(engine.acknowledgeRecovery(saved.id),true);
  assert.equal(engine.get(saved.id).status,'cancelled');
  assert.ok(engine.createDraft('dispatcher',{task:'Route 8',deadline:'6 PM'}));
});

test('live mode stores outcomes without persisting raw conversation transcripts or roster phones',async t=>{
  const filename=fixture(t),contacts=sandboxContacts.map(c=>({...c,phone:'+15550012345'}));
  const store=new SQLiteStore({filename,persistMessages:false,mode:'live'});t.after(()=>store.close());
  const engine=new DispatchEngine({store,contacts,transport:sandboxTransport});
  const j=engine.createDraft('dispatcher',{task:'Route 24',deadline:'4 PM'});
  engine.message(j,'Dispatcher','Private example speech');
  assert.equal(j.messages.length,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM conversation_messages').get().n,0);
  assert.equal(store.load().jobs[0].messages.length,0);
  assert.equal('phone' in store.load().contacts[0],false);
  assert.equal(JSON.stringify(engine.snapshot()).includes('+15550012345'),false);
});
test('sandbox and live mode cannot reuse the same database file',t=>{
  const filename=fixture(t);const store=new SQLiteStore({filename,mode:'sandbox'});store.close();
  assert.throws(()=>new SQLiteStore({filename,mode:'live'}),/mode mismatch/);
});
test('database failure prevents outbound dialing',async()=>{
  let writes=0,calls=0;
  const store={load:()=>({jobs:[],contacts:[],events:[]}),save(){if(++writes>3)throw Error('disk error')}};
  const engine=new DispatchEngine({store,contacts:sandboxContacts,transport:{async driver(){calls++;return {sid:'CA1'}}}});
  const j=engine.createDraft('dispatcher',{task:'Route',deadline:'4 PM'});
  engine.approve(j.id);
  await assert.rejects(engine.start(j.id),/disk error/);
  assert.equal(calls,0);
  assert.equal(engine.storageFault,true);
});
