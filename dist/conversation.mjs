// Shared conversation rules: the LLM may extract facts, but cannot authorize calls.
const clean=(value,max)=>typeof value==='string'?value.trim().slice(0,max):'';
const normal=s=>s.trim().toLowerCase().replace(/[.!]+$/,'').replace(/[,\s]+/g,' ').trim();
export const approves=s=>/^(yes|yes please|yes please proceed|yes i approve|yes i authorize|yes go ahead|i approve|i authorize|approve|confirm|confirmed|go ahead|please proceed|yes please contact the approved drivers and report back)$/.test(normal(s));
export const acceptsAssignment=s=>/^(yes|yes i accept|yes i accept the assignment|yes i accept the delivery|yes i can take this delivery|yes i can take this delivery by the deadline|i accept|i accept the assignment|i accept the delivery|accept|yes i can|i can take this delivery)$/.test(normal(s));
export const cancels=s=>/^(no|no thanks|no thank you|no cancel|cancel|cancel it|cancel this request|do not call|don't call)$/.test(normal(s));
export const freshConversation=()=>({draft:{task:'',deadline:'',priority:'Normal',notes:''},phase:'collecting',turns:[]});
export const welcome='Tell me which delivery or route needs a replacement driver and when it must be completed.';
export function sanitizePatch(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return {};
  const patch={};
  for(const [key,max] of Object.entries({task:100,deadline:70,notes:240})){
    const v=clean(value[key],max);if(v)patch[key]=v;
  }
  if(['Normal','High','Urgent'].includes(value.priority))patch.priority=value.priority;
  return patch;
}
// Deliberately limited local parser: examples work offline; unknown text is
// clarified rather than guessed. Time is kept verbatim, never invented.
export function localExtract(text){
  const patch={};
  const route=text.match(/\b(?:route\s+[a-z]?\d+[a-z]?|delivery\s+(?:to|in)\s+[a-z][a-z0-9 .'-]{1,60}?)(?=\s+(?:by|before|at|today|tomorrow|is|instead)|[,.!?]|$)/i);
  if(route)patch.task=route[0].replace(/^route/i,'Route').replace(/^delivery/i,'Delivery').trim();
  const times=[...text.matchAll(/\b(?:(?:today|tomorrow)\s*,?\s*(?:(?:at|by|before)\s+)?(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)|\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)(?=\s|[,!?]|$)/gi)];
  if(times.length===1)patch.deadline=times[0][0].trim().replace(/\.$/,'');
  else if(times.length>1&&/\b(?:actually|instead|rather|change)\b/i.test(text)&&! /\b(?:or|maybe|if)\b/i.test(text))patch.deadline=times.at(-1)[0].trim().replace(/\.$/,'');
  const day=text.match(/\b(?:by|before)\s+(today|tomorrow)\b/i);
  if(!patch.deadline&&day)patch.deadline=day[1];
  if(/\burgent\b/i.test(text))patch.priority='Urgent';
  else if(/\bhigh priority\b/i.test(text))patch.priority='High';
  else if(/\bnormal priority\b/i.test(text))patch.priority='Normal';
  return patch;
}
function record(state,text,reply,phase,draft,action='none'){
  return {state:{phase,draft,turns:[...state.turns,{role:'user',text},{role:'assistant',text:reply}].slice(-20)},reply,action};
}
export async function advance(state,input,extract=localExtract){
  const text=clean(input,500);
  if(!text)return {state,reply:'Please tell me what you need.',action:'none'};
  if(state.phase==='approved'||state.phase==='cancelled')return record(state,text,'This conversation has ended. Start a new request to change the details.',state.phase,state.draft);
  if(cancels(text))return record(state,text,'Cancelled. I will not contact any drivers.','cancelled',state.draft,'cancel');
  if(approves(text)&&state.phase==='confirming'){
    return record(state,text,'Approved. The dispatch workflow can now begin.','approved',state.draft,'approve');
  }
  // Bare approval before a summary cannot be reused to approve later.
  const patch=approves(text)||/\b(?:maybe|possibly|perhaps|if|or)\b/i.test(text)?{}:sanitizePatch(await extract(text,state));
  const draft={...state.draft,...patch};
  if(!draft.task||!draft.deadline){
    const question=!draft.task?'Which delivery or route needs a replacement driver?':'What is the deadline for '+draft.task+'?';
    return record(state,text,question,'collecting',draft);
  }
  if(!Object.keys(patch).length&&state.phase==='confirming'){
    return record(state,text,'I need an unambiguous approval. Say yes to authorize, no to cancel, or tell me the corrected route or deadline.','confirming',draft);
  }
  let reply='To confirm: '+draft.task+' by '+draft.deadline+' (priority: '+draft.priority+').';
  if(draft.notes)reply+=' Instructions: '+draft.notes+'.';
  reply+=' Do you authorize me to contact the approved drivers and call you back? Say yes to approve or no to cancel.';
  return record(state,text,reply,'confirming',draft);
}
