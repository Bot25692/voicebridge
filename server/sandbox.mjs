import { randomUUID } from 'node:crypto';
import { advance, freshConversation } from '../dist/conversation.mjs';
import { scenarios, scenarioAnswer } from '../dist/demo-workflow.mjs';

export const sandboxContacts = [
  {id:'demo-a',name:'Arun Kumar',role:'Simulated driver',area:'Anna Nagar',status:'available',consented:true},
  {id:'demo-b',name:'Priya Raman',role:'Simulated driver',area:'T. Nagar',status:'available',consented:true},
  {id:'demo-c',name:'Karthik S',role:'Simulated driver',area:'Velachery',status:'busy',consented:true}
];

// No Twilio SDK, phone number or network request exists in this transport.
export const sandboxTransport = {
  async driver(){return {sid:'SIM-'+randomUUID()}},
  async callback(){return {sid:'SIM-'+randomUUID()}}
};

const defaultUtterances=['I need a replacement for Route 24','Before 4 PM','Yes, please proceed'];
export async function runSandbox(engine,{utterances=defaultUtterances,scenario='fallback'}={}){
  if(!Array.isArray(utterances)||!utterances.length||utterances.length>20||utterances.some(t=>typeof t!=='string'||!t.trim()||t.length>500))throw Error('Provide 1–20 valid conversation turns.');
  if(!scenarios.includes(scenario))throw Error('Unknown simulation scenario.');
  // Replay actual user utterances through the controller. A client-supplied
  // approval flag, route or deadline is not enough to create a job.
  let conversation=freshConversation();
  for(const text of utterances){
    if(['approved','cancelled'].includes(conversation.phase))throw Error('Conversation already ended. Start a new request.');
    conversation=(await advance(conversation,text)).state;
  }
  if(conversation.phase!=='approved')throw Error('A complete conversation and explicit final approval are required.');
  const dispatcher='sandbox-dispatcher';
  if(engine.activeFor(dispatcher))throw Error('A sandbox dispatch requires review.');
  // Each intentional demo replay starts with the same fictional roster.
  for(const c of sandboxContacts)if(!engine.setAvailability(c.id,c.status))throw Error('Sandbox roster requires review.');
  const j=engine.createDraft(dispatcher,conversation.draft);
  for(const t of conversation.turns)engine.message(j,t.role==='user'?'Dispatcher':'VoiceBridge',t.text);
  if(!engine.approve(j.id))throw Error('Sandbox approval failed.');
  await engine.start(j.id);
  while(j.status==='dispatching'){
    const attempt=j.attempts.at(-1);
    if(!attempt||attempt.status!=='calling')throw Error('Sandbox has no active attempt.');
    const decision=scenarioAnswer(scenario,j.attempts.length-1);
    if(decision==='no-answer'){
      engine.message(j,'VoiceBridge',attempt.name+' did not answer.');
      await engine.driverEnded(j.id,attempt.id,attempt.callSid,'no-answer');
    }else {
      const text=decision==='accept'?'Yes, I accept':'No, sorry';
      engine.message(j,attempt.name,text);
      await engine.driverDecision(j.id,attempt.id,attempt.callSid,text);
      if(decision==='accept')engine.message(j,'VoiceBridge','Your assignment is confirmed.');
      await engine.driverEnded(j.id,attempt.id,attempt.callSid,'completed');
    }
  }
  if(j.callbackStatus==='calling'){
    engine.callbackEnded(j.id,j.callbackSid,'completed');
    engine.message(j,'VoiceBridge',j.assignee?'Simulated dispatcher callback: '+j.assignee+' accepted '+j.task+' by '+j.deadline+'.':'Simulated dispatcher callback: no replacement accepted '+j.task+' by '+j.deadline+'. Human follow-up is required.');
  }
  return j;
}
