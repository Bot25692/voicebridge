import { randomUUID } from 'node:crypto';

import { acceptsAssignment } from '../dist/conversation.mjs';
export const affirmative = acceptsAssignment;
export const negative = (s) => /^(no|sorry|decline|cancel|i can't|i cannot|i am unavailable|unavailable|not available)(?:[\s.,!?]|$)/i.test(s.trim());
const bounded = (s,n) => typeof s==='string'?s.trim().slice(0,n):'';
export function validateDraft(s) {
  const task=bounded(s?.task,100), deadline=bounded(s?.deadline,70);
  if(!task||!deadline) return null;
  return {task,deadline,priority:['Normal','High','Urgent'].includes(s?.priority)?s.priority:'Normal',notes:bounded(s?.notes,240)};
}
export class DispatchEngine {
  constructor({contacts=[],transport,maxAttempts=3,clock=Date.now,store=null}){
    this.store=store;this.storageFault=false;this.paused=false;
    this.transport=transport;this.maxAttempts=maxAttempts;this.clock=clock;
    const previous=store?.load()||{jobs:[],contacts:[],events:[]};
    this.contacts=contacts.map(c=>({...c,status:previous.contacts.find(p=>p.id===c.id)?.status==='busy'?'busy':c.status}));
    this.jobs=previous.jobs;this.events=previous.events;
    this.recoverInterrupted();
    this.checkpoint();
  }
  checkpoint(){
    if(this.storageFault)throw Error('Database unavailable. Restart and review pending work.');
    if(!this.store)return;
    try{this.store.save({jobs:this.jobs,contacts:this.contacts,events:this.events})}
    catch(error){this.storageFault=true;throw error;}
  }
  log(title,detail){this.events.unshift({title,detail,at:this.clock()});this.events=this.events.slice(0,150);this.checkpoint();}
  message(job,role,text){job.messages.push({role,text:bounded(text,600),at:this.clock()});job.messages=job.messages.slice(-50);this.checkpoint();}
  recoverInterrupted(){
    // A process restart cannot prove whether a call was answered just before
    // the failure. Stop the workflow rather than automatically dialing again.
    for(const j of this.jobs){
      let reason='';
      if(j.status==='draft'){j.status='cancelled';reason='Unapproved draft closed after server restart.';}
      else if(j.status==='dispatching'){
        j.status='needs-review';
        reason='Unfinished dispatch requires manual reconciliation; no calls restarted.';
      }
      if(['assigned','failed'].includes(j.status)&&['calling','not-started'].includes(j.callbackStatus)){
        j.callbackStatus='interrupted';
        reason='Outcome callback requires manual follow-up; no calls restarted.';
      }
      if(j.status==='needs-review'||j.callbackStatus==='interrupted'){
        for(const a of j.attempts){if(a.status==='calling')a.status='interrupted';a.ended=true;}
      }
      if(reason)this.events.unshift({title:'Recovery check',detail:j.id+' · '+reason,at:this.clock()});
    }
    this.events=this.events.slice(0,150);
  }
  acknowledgeRecovery(id){
    const j=this.get(id);
    if(!j||j.status!=='needs-review')return false;
    j.status='cancelled';j.phase=4;
    this.log('Recovery reviewed',j.id+' · Operator verified the pending call externally and closed the interrupted request.');
    return true;
  }
  setAvailability(id,status){
    const c=this.contacts.find(x=>x.id===id);
    if(!c||!['available','busy'].includes(status))return false;
    if(this.jobs.some(j=>['dispatching','needs-review'].includes(j.status)&&j.attempts.some(a=>a.id===id&&['calling','interrupted'].includes(a.status))))return false;
    c.status=status;this.log('Driver availability updated',c.name+' · '+status);
    return true;
  }
  activeFor(manager){return this.jobs.find(j=>j.manager===manager&&(['draft','dispatching','needs-review'].includes(j.status)||(j.status==='assigned'&&['calling','not-started'].includes(j.callbackStatus))));}
  createDraft(manager,draft){
    const d=validateDraft(draft);if(!d)throw Error('Task and deadline are required.');
    if(this.activeFor(manager))throw Error('An open dispatch already exists.');
    if(this.jobs.filter(j=>j.manager===manager&&this.clock()-j.created<3600000).length>=3)throw Error('Testing limit reached: at most three dispatch requests per hour.');
    const j={id:'VB-'+randomUUID().slice(0,8),...d,manager,status:'draft',phase:0,created:this.clock(),assignee:null,attempts:[],messages:[],callbackStatus:'not-started'};
    this.jobs.unshift(j);this.log('Dispatch drafted',j.id+' · '+j.task);return j;
  }
  get(id){return this.jobs.find(j=>j.id===id);}
  approve(id){let j=this.get(id);if(!j||j.status!=='draft')return false;j.status='dispatching';j.phase=1;j.approved=true;this.log('Outreach approved',j.id);return true;}
  cancelDraft(id){let j=this.get(id);if(j?.status==='draft'){j.status='cancelled';this.log('Draft cancelled',j.id);}}
  cancelBeforeStart(id){const j=this.get(id);if(!j||j.status!=='dispatching'||j.started)return false;j.status='cancelled';j.approved=false;j.phase=4;this.log('Approval withdrawn before dialing',j.id);return true;}
  pause(){this.paused=true;}
  async start(id){
    let j=this.get(id);
    if(this.paused||!j||j.status!=='dispatching'||!j.approved||j.started)return;
    j.started=true;this.checkpoint();await this.next(j);
  }
  async next(j){
    if(this.paused||j.status!=='dispatching'||j.attempts.some(a=>a.status==='calling'))return;
    const driver=this.contacts.find(c=>c.status==='available'&&c.consented===true&&!j.attempts.some(a=>a.id===c.id));
    if(!driver||j.attempts.length>=this.maxAttempts){
      j.status='failed';j.phase=4;this.log('No eligible driver accepted',j.id);await this.notify(j);return;
    }
    const a={id:driver.id,name:driver.name,status:'calling',callSid:null};
    j.attempts.push(a);j.phase=2;this.log('Calling consented driver',j.id+' · '+driver.name);
    this.message(j,'VoiceBridge','Contacting '+driver.name+' for '+j.task+'.');
    let call;
    try{call=await this.transport.driver(j,driver);}
    catch{
      if(a.status==='calling'){a.status='failed';this.log('Outbound call failed',j.id+' · '+driver.name);await this.next(j);}
      return;
    }
    a.callSid=a.callSid||call.sid;this.checkpoint();
  }
  getAttempt(id,driverId,sid){let j=this.get(id),a=j?.attempts.find(x=>x.id===driverId);if(!j||!a||!sid||['needs-review','cancelled'].includes(j.status)||(a.callSid&&a.callSid!==sid))return null;a.callSid=sid;this.checkpoint();return {j,a};}
  async driverDecision(id,driverId,sid,answer){
    const match=this.getAttempt(id,driverId,sid);
    if(!match||match.j.status!=='dispatching'||match.a.status!=='calling')return null;
    const {j,a}=match;
    if(affirmative(answer)){
      // Reserve immediately; concurrent callbacks cannot assign another driver.
      a.status='accepted';j.assignee=a.name;j.status='assigned';j.phase=3;
      const c=this.contacts.find(x=>x.id===driverId);if(c)c.status='busy';
      this.log('Driver accepted assignment',j.id+' · '+a.name);
      return 'accepted';
    }
    if(negative(answer)){a.status='declined';this.log('Driver declined',j.id+' · '+a.name);return 'declined';}
    return 'clarify';
  }
  async driverEnded(id,driverId,sid,finalStatus){
    const match=this.getAttempt(id,driverId,sid);if(!match)return;
    const {j,a}=match;
    if(a.ended)return;a.ended=true;this.checkpoint();
    if(a.status==='accepted'){await this.notify(j);return;}
    if(a.status==='calling'){a.status=finalStatus==='completed'?'no-answer':finalStatus;this.log('Driver did not confirm',j.id+' · '+a.name);}
    if(j.status==='dispatching')await this.next(j);
  }
  async notify(j){
    if(this.paused||j.callbackStatus!=='not-started'||!['assigned','failed'].includes(j.status))return;
    j.callbackStatus='calling';this.log('Calling dispatcher with outcome',j.id);
    let call;
    try{call=await this.transport.callback(j);}
    catch{j.callbackStatus='failed';this.log('Dispatcher callback failed',j.id);return;}
    j.callbackSid=j.callbackSid||call.sid;this.checkpoint();
  }
  callbackEnded(id,sid,status){
    const j=this.get(id);if(!j||!sid||j.callbackStatus!=='calling'||(j.callbackSid&&j.callbackSid!==sid))return;
    j.callbackSid=sid;j.callbackStatus=status;
    if(status==='completed'&&j.status==='assigned'){j.status='completed';j.phase=4;}
    this.log(status==='completed'?'Outcome callback completed':'Outcome callback unsuccessful',j.id+' · '+status);
  }
  snapshot(){
    return {jobs:this.jobs.map(({manager,callbackSid,...j})=>({...j,attempts:j.attempts.map(({callSid,...a})=>a)})),contacts:this.contacts.map(({phone,consented,...c})=>c),events:this.events};
  }
}
