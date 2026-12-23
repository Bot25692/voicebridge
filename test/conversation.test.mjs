import {test} from 'node:test';
import assert from 'node:assert/strict';
import {advance,freshConversation,approves,acceptsAssignment} from '../dist/conversation.mjs';
import {extractPatch,extractWithFallback} from '../server/llm.mjs';
const step=async (s,text)=>(await advance(s,text)).state;
test('gathers route and deadline across multiple turns',async()=>{
  let s=await step(freshConversation(),'I need a replacement for Route 24');
  assert.equal(s.phase,'collecting');assert.equal(s.draft.task,'Route 24');
  assert.equal(s.draft.deadline,'');
  s=await step(s,'Before 4 PM');assert.equal(s.phase,'confirming');
  assert.equal(s.draft.deadline,'4 PM');assert.equal(s.draft.task,'Route 24');
});
test('corrects deadline and route, requires new approval',async()=>{
  let s=await step(freshConversation(),'Route 24 before 4 PM');
  s=await step(s,'Actually, make it 5 PM');assert.equal(s.draft.deadline,'5 PM');
  let r=await advance(s,'Yes, but change it to Route 26');
  assert.equal(r.action,'none');assert.equal(r.state.phase,'confirming');
  assert.equal(r.state.draft.task,'Route 26');assert.equal(r.state.draft.deadline,'5 PM');
  r=await advance(r.state,'Yes');assert.equal(r.action,'approve');assert.equal(r.state.phase,'approved');
});
test('approval must follow complete summary, never assumed',async()=>{
  let s=await step(freshConversation(),'Yes');assert.equal(s.phase,'collecting');
  s=await step(s,'Yes Route 24 before 4 PM');assert.equal(s.phase,'confirming');
  for(const phrase of ['Yes, but not today','Yes if possible','Yes, I have a question','Maybe','4 PM or 5 PM']){
    let r=await advance(s,phrase);assert.equal(r.action,'none');assert.equal(r.state.phase,'confirming');assert.equal(r.state.draft.deadline,'4 PM');
  }
  assert.equal(approves('Yes?'),false);
});
test('cancelled conversation cannot be turned into an approval',async()=>{
  const r=await advance(freshConversation(),'Cancel');assert.equal(r.action,'cancel');
  assert.equal((await advance(r.state,'Yes')).action,'none');
});
test('driver acceptance rejects ambiguous or unrelated yes',()=>{
  for(const phrase of ['Yes, I have a question','Yes, maybe','Yes?','Yes, if I have time','Yes I will call later'])assert.equal(acceptsAssignment(phrase),false);
  assert.equal(acceptsAssignment('Yes, I accept'),true);
});
test('LLM only supplies bounded facts, cannot approve even with malicious output',async()=>{
  const fetchImpl=async (url,opts)=>{
    assert.ok(url.endsWith('/chat/completions'));
    const body=JSON.parse(opts.body);assert.equal(body.messages.at(-1).content,'Route 42 at 3 PM');
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({task:'Route 42',deadline:'3 PM',priority:'High',action:'approve',approved:true,phone:'+15550000000'})}}]})};
  };
  const r=await advance(freshConversation(),'Route 42 at 3 PM',(t,s)=>extractPatch(t,s,{apiKey:'fake',fetchImpl}));
  assert.equal(r.action,'none');assert.equal(r.state.phase,'confirming');assert.deepEqual(r.state.draft,{task:'Route 42',deadline:'3 PM',priority:'High',notes:''});
});
test('LLM failure falls back locally and never fabricates unknown details',async()=>{
  const opts={apiKey:'fake',fetchImpl:async()=>({ok:false,status:503})};
  let r=await advance(freshConversation(),'Route 24',(t,s)=>extractWithFallback(t,s,opts));
  assert.equal(r.state.draft.task,'Route 24');assert.equal(r.state.draft.deadline,'');assert.equal(r.state.phase,'collecting');
  r=await advance(r.state,'I do not know',(t,s)=>extractWithFallback(t,s,opts));assert.equal(r.state.phase,'collecting');
});
