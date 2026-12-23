// Browser-only transport simulator. No network calls, phone numbers or credentials.
export const scenarios=['fallback','no-answer','unfilled','first-accept'];
export const demoFinished=j=>!j||['completed','cancelled'].includes(j.status)||(j.status==='failed'&&j.callbackStatus!=='calling');
export const scenarioAnswer=(scenario,index)=>scenario==='unfilled'?'decline':scenario==='first-accept'?'accept':index===0?(scenario==='no-answer'?'no-answer':'decline'):'accept';
const note=(job,role,text,now)=>job.messages.push({role,text,at:now()});
const event=(state,title,detail,now)=>state.events.unshift({title,detail,at:now()});

export function createConversationJob(state,conversation,{scenario='fallback',id,roster,now=Date.now}={}){
  if(conversation?.phase!=='approved'||!conversation.draft.task||!conversation.draft.deadline)throw Error('A complete and explicitly approved conversation is required.');
  if(!scenarios.includes(scenario)||!id||state.jobs.some(j=>j.id===id))throw Error('Invalid or duplicate simulation.');
  if(state.jobs.some(j=>['dispatching','assigned'].includes(j.status)||j.callbackStatus==='calling'))throw Error('Finish the active simulation before starting another.');
  // Intentional full-demo runs start with the same fictional roster.
  state.contacts=roster.map(c=>({...c}));
  const {task,deadline,priority,notes}=conversation.draft;
  const job={id,task,deadline,priority,notes,scenario,status:'draft',phase:0,assignee:null,attempts:[],messages:conversation.turns.map(t=>({role:t.role==='user'?'Dispatcher':'VoiceBridge',text:t.text,at:now()})),created:now(),callbackStatus:'not-started',approved:true};
  state.jobs.unshift(job);
  event(state,'Conversation approved',id+' · '+job.task+' by '+job.deadline,now);
  startDemo(state,job,{alreadyApproved:true,now});
  return job;
}

export function startDemo(state,j,{alreadyApproved=false,now=Date.now}={}){
  if(j?.status!=='draft')return false;
  if(!alreadyApproved)note(j,'Dispatcher','Yes, please contact the approved drivers and report back.',now);
  j.approved=true;
  note(j,'VoiceBridge','Confirmed. I will contact eligible drivers one at a time.',now);
  event(state,'Dispatcher approved outreach',j.id,now);
  dialNext(state,j,now);return true;
}

function dialNext(state,j,now){
  const c=state.contacts.find(c=>c.status==='available'&&c.consented!==false&&!j.attempts.some(a=>a.id===c.id));
  if(!c||j.attempts.length>=3){
    j.status='failed';j.phase=4;j.callbackStatus='calling';
    note(j,'VoiceBridge','No eligible driver accepted. I will report the unfilled request to the dispatcher.',now);
    event(state,'Dispatch unfilled',j.id+' · No available driver accepted.',now);
    event(state,'Simulated dispatcher callback started',j.id,now);return;
  }
  j.attempts.push({id:c.id,name:c.name,status:'calling'});j.status='dispatching';j.phase=2;
  note(j,'VoiceBridge','Calling '+c.name+' to ask whether they can take '+j.task+' by '+j.deadline+'.',now);
  event(state,'Simulated call started',c.name+' · '+j.id,now);
}

export function decideDemo(state,j,decision,{now=Date.now}={}){
  const a=j?.attempts.at(-1);
  if(j?.status!=='dispatching'||!a||a.status!=='calling'||!['accept','decline','no-answer'].includes(decision))return false;
  if(decision==='accept'){
    a.status='accepted';j.assignee=a.name;j.status='assigned';j.phase=3;j.callbackStatus='calling';
    const c=state.contacts.find(x=>x.id===a.id);if(c)c.status='busy';
    note(j,a.name,'Yes, I can take this delivery by the deadline.',now);
    note(j,'VoiceBridge','Thank you. I have confirmed your assignment. I will notify the dispatcher.',now);
    event(state,'Replacement assigned',a.name+' · '+j.id,now);
    event(state,'Simulated dispatcher callback started',j.id,now);
  }else{
    a.status=decision==='decline'?'declined':'no-answer';
    if(decision==='decline')note(j,a.name,'Sorry, I cannot take this delivery today.',now);
    note(j,'VoiceBridge',decision==='decline'?'Understood. I will try the next available driver.':a.name+' did not answer. I will try the next available driver.',now);
    event(state,decision==='decline'?'Driver declined':'Driver did not answer',a.name+' · '+j.id,now);
    dialNext(state,j,now);
  }
  return true;
}

export function completeDemoCallback(state,j,{now=Date.now}={}){
  if(!j||!['assigned','failed'].includes(j.status)||(j.callbackStatus&&j.callbackStatus!=='calling'))return false;
  if(j.status==='assigned')j.status='completed';
  j.phase=4;j.callbackStatus='completed';
  const result=j.assignee?j.assignee+' has accepted '+j.task+' by '+j.deadline+'. Your replacement is confirmed.':'No replacement accepted '+j.task+' by '+j.deadline+'. Please arrange human follow-up.';
  note(j,'VoiceBridge','Dispatcher update: '+result,now);
  event(state,'Simulated callback completed',j.id+' · '+(j.assignee||'Unfilled; human follow-up needed'),now);
  return true;
}
