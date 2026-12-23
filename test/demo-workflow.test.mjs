import {test} from 'node:test';
import assert from 'node:assert/strict';
import {advance,freshConversation} from '../dist/conversation.mjs';
import {createConversationJob,decideDemo,completeDemoCallback,demoFinished,scenarioAnswer} from '../dist/demo-workflow.mjs';
import {DispatchEngine} from '../server/engine.mjs';
import {sandboxContacts,sandboxTransport,runSandbox} from '../server/sandbox.mjs';

const utterances=['Route 24','Before 4 PM','Actually, make it 5 PM','Yes, but change it to Route 26','Yes'];
async function conversation(inputs=utterances){let s=freshConversation();for(const text of inputs)s=(await advance(s,text)).state;return s;}
const state=()=>({jobs:[],contacts:[],events:[]});
const setup=()=>new DispatchEngine({contacts:sandboxContacts,transport:sandboxTransport});

test('browser rejects unapproved, incomplete and cancelled conversation',async()=>{
  for(const inputs of [utterances.slice(0,-1),['Route 24','yes'],['Route 24','Before 4 PM','Cancel']]){
    const s=state();
    const c=await conversation(inputs);
    assert.throws(()=>createConversationJob(s,c,{id:'demo',roster:sandboxContacts}),/approved/);
    assert.equal(s.jobs.length,0);
  }
});
test('browser approved conversation preserves corrected facts through full fallback',async()=>{
  const s=state();
  const j=createConversationJob(s,await conversation(),{id:'VB-demo',roster:sandboxContacts});
  assert.equal(j.task,'Route 26');assert.equal(j.deadline,'5 PM');
  assert.equal(j.attempts[0].name,'Arun Kumar');
  assert.throws(()=>createConversationJob(s,{phase:'approved',draft:j,turns:[]},{id:'VB-next',roster:sandboxContacts}),/active/);
  decideDemo(s,j,'decline');assert.equal(j.attempts[1].name,'Priya Raman');
  decideDemo(s,j,'accept');assert.equal(j.assignee,'Priya Raman');
  assert.equal(demoFinished(j),false);assert.equal(j.callbackStatus,'calling');
  assert.equal(completeDemoCallback(s,j),true);
  assert.equal(j.status,'completed');assert.equal(j.callbackStatus,'completed');
  assert.match(j.messages.at(-1).text,/Route 26 by 5 PM/);
  assert.equal(completeDemoCallback(s,j),false);
  assert.equal(demoFinished(j),true);
});
test('browser no-answer and all-decline scenarios report the actual outcome',async()=>{
  for(const scenario of ['no-answer','unfilled','first-accept']){
    const s=state(),j=createConversationJob(s,await conversation(),{scenario,id:'VB-demo',roster:sandboxContacts});
    while(j.status==='dispatching')decideDemo(s,j,scenarioAnswer(scenario,j.attempts.length-1));
    assert.equal(demoFinished(j),false);
    completeDemoCallback(s,j);
    assert.equal(j.callbackStatus,'completed');
    if(scenario==='unfilled'){assert.equal(j.assignee,null);assert.equal(j.status,'failed');assert.match(j.messages.at(-1).text,/human follow-up/);}
    else{assert.equal(j.status,'completed');assert.equal(j.assignee,scenario==='first-accept'?'Arun Kumar':'Priya Raman');}
    if(scenario==='no-answer')assert.equal(j.attempts[0].status,'no-answer');
  }
});
test('server replays approval, rejects incomplete and post-approval utterances without creating jobs',async()=>{
  const engine=setup();
  for(const inputs of [utterances.slice(0,-1),['Route 24','yes'],[...utterances,'Cancel'],['Route 24','4 PM','Cancel']]){
    await assert.rejects(runSandbox(engine,{utterances:inputs}));
    assert.equal(engine.jobs.length,0);
  }
});
test('server and browser agree about corrected request and all demo outcomes',async()=>{
  for(const scenario of ['fallback','no-answer','unfilled','first-accept']){
    const j=await runSandbox(setup(),{utterances,scenario});
    const s=state(),b=createConversationJob(s,await conversation(),{scenario,id:'VB-demo',roster:sandboxContacts});
    while(b.status==='dispatching')decideDemo(s,b,scenarioAnswer(scenario,b.attempts.length-1));
    completeDemoCallback(s,b);
    for(const key of ['task','deadline','priority','assignee','status','callbackStatus'])assert.equal(j[key],b[key],scenario+' '+key);
    assert.deepEqual(j.attempts.map(a=>[a.name,a.status]),b.attempts.map(a=>[a.name,a.status]));
    assert.match(j.messages.at(-1).text,/Route 26 by 5 PM/);
  }
});
