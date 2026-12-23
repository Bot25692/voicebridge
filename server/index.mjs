import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import twilio from 'twilio';
import { WebSocketServer, WebSocket } from 'ws';
import { DispatchEngine } from './engine.mjs';
import { extractWithFallback } from './llm.mjs';
import { advance, freshConversation, welcome, cancels } from '../dist/conversation.mjs';
import { SQLiteStore } from './database.mjs';
import { readConfig } from './config.mjs';
import { sandboxContacts, sandboxTransport, runSandbox } from './sandbox.mjs';

const env=process.env;
const config=readConfig(env);
const {port,host,live,base,manager,number,token,contacts,dbPath,production}=config;
let draining=false;
const client=live?twilio(env.TWILIO_ACCOUNT_SID,env.TWILIO_AUTH_TOKEN):null;
const relayUrl=base.replace(/^https:/,'wss:')+'/relay';
const callbackUrl=(path,values)=>base+path+'?'+new URLSearchParams(values);
const terminal=new Set(['completed','busy','failed','no-answer','canceled']);
const sessions=new Map();
const transport={
  async driver(job,driver){
    if(!live||!driver.consented)throw Error('Live dialing disabled or consent missing.');
    return client.calls.create({to:driver.phone,from:number,url:callbackUrl('/twilio/driver',{job:job.id,driver:driver.id}),method:'POST',statusCallback:callbackUrl('/twilio/driver-status',{job:job.id,driver:driver.id}),statusCallbackMethod:'POST',statusCallbackEvent:['completed'],timeout:25,timeLimit:120});
  },
  async callback(job){
    if(!live||job.manager!==manager)throw Error('Callback not authorized.');
    const v=new twilio.twiml.VoiceResponse();v.say('Hello, this is the VoiceBridge automated dispatch assistant with your requested update. '+(job.assignee?job.assignee+' accepted '+job.task+' by '+job.deadline+'.':'I could not find an available replacement for '+job.task+'. Please arrange human follow-up.')+' Thank you.');
    return client.calls.create({to:manager,from:number,twiml:v.toString(),statusCallback:callbackUrl('/twilio/callback-status',{job:job.id}),statusCallbackEvent:['completed'],statusCallbackMethod:'POST',timeout:25,timeLimit:45});
  }
};
// Isolate simulation data from real call data, even if the same host is used.
const store=new SQLiteStore({filename:dbPath,persistMessages:!live,mode:live?'live':'sandbox'});
const engine=new DispatchEngine({contacts:live?contacts:sandboxContacts,transport:live?transport:sandboxTransport,maxAttempts:3,store});
let sandboxRunning=false;
const statePayload=()=>({...engine.snapshot(),mode:live?'live':'sandbox',database:{type:'SQLite',persistent:dbPath!==':memory:',healthy:!engine.storageFault},deployment:{production,publicOriginConfigured:!!base,liveEnabled:live}});
function authorized(req){return !!token&&equal(req.headers.authorization,'Bearer '+token)}

const staticFiles=new Map([['/',['index.html','text/html; charset=utf-8']],['/index.html',['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/styles.css',['styles.css','text/css; charset=utf-8']],['/conversation.mjs',['conversation.mjs','text/javascript; charset=utf-8']],['/demo-workflow.mjs',['demo-workflow.mjs','text/javascript; charset=utf-8']]]);
function reply(res,status,body,type='text/plain; charset=utf-8'){res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});res.end(body)}
function xml(res,v){reply(res,200,v.toString(),'text/xml; charset=utf-8')}
function rejectCall(res,message){let v=new twilio.twiml.VoiceResponse();v.say(message);v.hangup();xml(res,v)}
function equal(a,b){const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y)}
async function form(req){let chunks=[],size=0;for await(const c of req){size+=c.length;if(size>32_768)throw Error('Request too large');chunks.push(c)}return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))}
function validSignature(req,params,url=base+req.url){return live&&twilio.validateRequest(env.TWILIO_AUTH_TOKEN,req.headers['x-twilio-signature']||'',url,params)}
function connect(res,session,welcome){
  sessions.set(session.sid,session);
  setTimeout(()=>{if(sessions.get(session.sid)===session&&!session.connected)sessions.delete(session.sid)},120000).unref();
  const v=new twilio.twiml.VoiceResponse();const conn=v.connect();
  conn.conversationRelay({url:relayUrl,welcomeGreeting:welcome,interruptible:'speech',speechTimeout:'auto',reportInputDuringAgentSpeech:'speech'});
  v.hangup();xml(res,v);
}
const server=http.createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,'http://localhost');
  if(req.method==='GET'&&staticFiles.has(u.pathname)){
    const [file,mime]=staticFiles.get(u.pathname);return reply(res,200,await readFile(fileURLToPath(new URL('../dist/'+file,import.meta.url))),mime);
  }
  if(req.method==='GET'&&u.pathname==='/health'){const ok=!engine.storageFault&&!draining;return reply(res,ok?200:503,JSON.stringify({ok,liveEnabled:live,database:'SQLite'}),'application/json')}
  if(draining)return reply(res,503,'Server is shutting down');
  if(req.method==='GET'&&u.pathname==='/api/state'){
    if(!authorized(req))return reply(res,401,'Unauthorized');
    return reply(res,200,JSON.stringify(statePayload()),'application/json');
  }
  if(req.method==='POST'&&['/api/demo/run','/api/demo/conversation'].includes(u.pathname)){
    if(!authorized(req))return reply(res,401,'Unauthorized');
    if(live)return reply(res,409,'Sandbox is disabled in live mode');
    if(sandboxRunning)return reply(res,409,'Sandbox already running');
    sandboxRunning=true;
    try{
      let options={};
      if(u.pathname==='/api/demo/conversation'){
        const data=await form(req);
        try{options={utterances:JSON.parse(data.utterances),scenario:data.scenario};}catch{return reply(res,400,'Malformed conversation.');}
        if(!Array.isArray(options.utterances)||!options.scenario)return reply(res,400,'Conversation and scenario required.');
      }
      const j=await runSandbox(engine,options);return reply(res,200,JSON.stringify({id:j.id,status:j.status}), 'application/json');}
    catch(error){return reply(res,409,error.message);}
    finally{sandboxRunning=false;}
  }
  if(req.method==='POST'&&u.pathname==='/api/driver/availability'){
    if(!authorized(req))return reply(res,401,'Unauthorized');
    const data=await form(req);
    if(!engine.setAvailability(data.id,data.status))return reply(res,409,'Invalid driver or an active call requires review');
    return reply(res,200,JSON.stringify(statePayload()),'application/json');
  }
  if(req.method==='POST'&&u.pathname==='/api/dispatch/review'){
    if(!authorized(req))return reply(res,401,'Unauthorized');
    const data=await form(req);
    if(data.confirmed!=='true'||!engine.acknowledgeRecovery(data.id))return reply(res,409,'Review confirmation required');
    return reply(res,200,JSON.stringify(statePayload()),'application/json');
  }
  if(req.method!=='POST'||!u.pathname.startsWith('/twilio/'))return reply(res,404,'Not found');
  const data=await form(req);if(!validSignature(req,data))return reply(res,403,'Invalid Twilio signature or live mode disabled');
  if(u.pathname==='/twilio/inbound'){
    if(engine.storageFault)return rejectCall(res,'The dispatch database is unavailable. Contact a human dispatcher.');
    if(data.From!==manager||data.To!==number)return rejectCall(res,'This testing number is restricted to the registered dispatcher.');
    if(!data.CallSid)return reply(res,400,'Missing CallSid');
    const old=engine.activeFor(manager);
    if(old)return rejectCall(res,'A dispatch is already open. Please wait for its outcome or contact the administrator. Goodbye.');
    if([...sessions.values()].some(s=>s.role==='manager'))return rejectCall(res,'A dispatcher session is already active. Please try again shortly.');
    return connect(res,{sid:data.CallSid,role:'manager',conversation:freshConversation(),job:null,connected:false},'Hello, I am VoiceBridge, an automated dispatch assistant. This test processes conversation text to coordinate approved drivers. '+welcome);
  }
  if(u.pathname==='/twilio/driver'){
    let job=engine.get(u.searchParams.get('job')),driver=contacts.find(c=>c.id===u.searchParams.get('driver'));
    if(engine.storageFault||!job||!driver||data.To!==driver.phone||data.From!==number||job.status!=='dispatching'||!driver.consented||!engine.getAttempt(job.id,driver.id,data.CallSid))return rejectCall(res,'This call request is no longer active.');
    return connect(res,{sid:data.CallSid,role:'driver',job:job.id,driver:driver.id,name:driver.name,turns:[],connected:false},'Hello '+driver.name+'. I am VoiceBridge, an automated dispatch assistant. Do you accept the replacement assignment for '+job.task+' by '+job.deadline+'? Please clearly say yes to accept or no to decline.');
  }
  if(u.pathname==='/twilio/driver-status'){
    if(terminal.has(data.CallStatus))void engine.driverEnded(u.searchParams.get('job'),u.searchParams.get('driver'),data.CallSid,data.CallStatus).catch(()=>{});
    return reply(res,204,'');
  }
  if(u.pathname==='/twilio/callback-status'){
    if(terminal.has(data.CallStatus))engine.callbackEnded(u.searchParams.get('job'),data.CallSid,data.CallStatus);
    return reply(res,204,'');
  }
  return reply(res,404,'Not found');
 }catch(error){console.error('Request failed:',error.message);if(!res.headersSent)reply(res,500,'Request failed');else res.end();}
});
const wss=new WebSocketServer({noServer:true,maxPayload:16_384});
server.on('upgrade',(req,socket,head)=>{
 if(draining||req.url!=='/relay'||!live||(!validSignature(req,{},base+'/relay')&&!validSignature(req,{},relayUrl))){socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');socket.destroy();return;}
 wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
});
wss.on('connection',ws=>{
 let session=null,busy=false,closed=false,timedOut=false;
 const setupTimeout=setTimeout(()=>ws.close(1008,'setup required'),10000);
 const maxTime=setTimeout(()=>{timedOut=true;ws.close(1000,'time limit')},180000);
 const say=text=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'text',token:text,last:true,interruptible:true}));};
 ws.on('message',async raw=>{
  let message;try{message=JSON.parse(raw.toString())}catch{return}
  if(message.type==='setup'){
    if(session)return;
    const candidate=sessions.get(message.callSid);
    if(!candidate||candidate.connected){ws.close(1008,'invalid call session');return;}
    session=candidate;session.connected=true;clearTimeout(setupTimeout);return;
  }
  if(draining||!session||busy||message.type!=='prompt'||message.last!==true||typeof message.voicePrompt!=='string')return;
  let text=message.voicePrompt.trim().slice(0,500);if(!text)return;
  busy=true;
  try{
    let j=session.job?engine.get(session.job):null;
    if(session.role==='manager'){
      if(!j){
        const result=await advance(session.conversation,text,(utterance,state)=>extractWithFallback(utterance,state,{apiKey:env.LLM_API_KEY,baseUrl:env.LLM_BASE_URL||undefined,model:env.LLM_MODEL||undefined}));
        if(closed||draining)return;
        if(result.action==='approve'){
          // Persist the final, explicitly confirmed summary; not an unapproved guess.
          j=engine.createDraft(manager,result.state.draft);session.job=j.id;
          for(const t of result.state.turns)engine.message(j,t.role==='user'?'Dispatcher':'VoiceBridge',t.text);
          if(!engine.approve(j.id))throw Error('Approval failed');
          session.conversation=result.state;
          say('Approved. I will begin contacting eligible drivers when you hang up, and then call you back with the result.');
        }else{session.conversation=result.state;say(result.reply);}
        return;
      }
      engine.message(j,'Dispatcher',text);
      if(j.status==='dispatching'&&!j.started&&cancels(text)){
        engine.cancelBeforeStart(j.id);say('Cancelled. I will not contact any drivers.');
      }else if(j.status==='dispatching')say('Please hang up to start the approved workflow, or say cancel to stop it.');
      else say('This request has ended. Thank you.');
    }else{
      if(!j)return;
      engine.message(j,session.name,text);
      const result=await engine.driverDecision(j.id,session.driver,session.sid,text);
      const spoken=result==='accepted'?'Thank you. Your acceptance is confirmed. You may hang up now.':result==='declined'?'Understood. I will contact the next available driver. Thank you.':result==='clarify'?'Please say a clear yes if you accept the assignment or no if you cannot.':'This request has already been processed. You may hang up.';
      engine.message(j,'VoiceBridge',spoken);say(spoken);
    }
  }catch(error){console.error('Conversation error:',error.message);say('I could not process that request. Please try again or contact the human dispatcher.');}finally{busy=false;}
 });
 ws.on('close',code=>{
   closed=true;clearTimeout(setupTimeout);clearTimeout(maxTime);
   if(!session)return;sessions.delete(session.sid);
   if(session.role==='manager'&&session.job){
     const j=engine.get(session.job);
     // An application shutdown, local timeout, or broken socket is not the
     // normal caller hang-up that authorizes starting the next call.
     if(j?.status==='dispatching'&&!j.started){
       if(!draining&&!timedOut&&code===1000)void engine.start(j.id).catch(()=>{});
       else if(!draining)engine.cancelBeforeStart(j.id);
       // During shutdown leave durable state for restart reconciliation.
     }else if(j?.status==='draft'&&!draining)engine.cancelDraft(j.id);
   }
 });
 ws.on('error',()=>{});
});
// Deployment shutdown: stop starting new outreach; interrupted jobs remain
// persisted for human reconciliation rather than being automatically redialed.
function shutdown(){
  if(draining)return;
  draining=true;engine.pause();
  for(const ws of wss.clients)ws.close(1001,'server shutting down');
  server.close(()=>{store.close();process.exit(0)});
  setTimeout(()=>process.exit(0),5000).unref();
}
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
server.listen(port,host,()=>console.log('VoiceBridge listening on http://localhost:'+server.address().port+' · '+(live?'LIVE CALLS ENABLED':'simulation / live calls disabled')));
