// Read deployment settings once, validate before opening ports or dialing.
// Error messages identify missing fields without echoing credentials.
import { isAbsolute, join, resolve } from 'node:path';

const validPhone=s=>typeof s==='string'&&/^\+[1-9]\d{7,14}$/.test(s);
function origin(value){
  if(!value)return '';
  let url;try{url=new URL(value)}catch{throw Error('PUBLIC_BASE_URL must be a valid HTTPS origin.')}
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or credentials.');
  return url.origin;
}
function roster(raw){
  let contacts;try{contacts=JSON.parse(raw||'[]')}catch{throw Error('Invalid DRIVERS_JSON.')}
  if(!Array.isArray(contacts)||contacts.length>10||contacts.some(c=>!c||!/^[-a-zA-Z0-9_]{1,40}$/.test(c.id)||typeof c.name!=='string'||!c.name.trim()||c.name.length>60||!validPhone(c.phone)||!['available','busy'].includes(c.status)||typeof c.consented!=='boolean')||new Set(contacts.map(c=>c.id)).size!==contacts.length||new Set(contacts.map(c=>c.phone)).size!==contacts.length)throw Error('Invalid roster. See .env.example.');
  return contacts;
}
export function readConfig(env=process.env){
  const production=env.NODE_ENV==='production';
  if(env.ENABLE_LIVE_CALLS!==undefined&&!['true','false'].includes(env.ENABLE_LIVE_CALLS))throw Error('ENABLE_LIVE_CALLS must be exactly true or false.');
  const live=env.ENABLE_LIVE_CALLS==='true';
  const port=Number(env.PORT??3000);
  if(!Number.isInteger(port)||port<0||port>65535||production&&port===0)throw Error('PORT must be a valid TCP port (1–65535 in production).');
  const base=origin(env.PUBLIC_BASE_URL||env.RENDER_EXTERNAL_URL||'');
  const manager=env.DISPATCHER_PHONE||'',number=env.TWILIO_PHONE_NUMBER||'',token=env.DASHBOARD_TOKEN||'';
  const contacts=roster(env.DRIVERS_JSON);
  if((production||live)&&token.length<24)throw Error('A DASHBOARD_TOKEN of at least 24 characters is required in production or live mode.');
  // A mounted directory allows sandbox.sqlite and live.sqlite to remain separate.
  const directory=env.DATABASE_DIR||'data';
  const dbPath=env.DATABASE_PATH||join(directory,live?'live.sqlite':'sandbox.sqlite');
  if(production&&(!isAbsolute(dbPath)||dbPath===':memory:'))throw Error('Production requires an absolute DATABASE_DIR or DATABASE_PATH on persistent storage.');
  if(live){
    if(!base||!validPhone(manager)||!validPhone(number)||number.startsWith('+91')||manager===number||contacts.some(c=>[manager,number].includes(c.phone))||!env.TWILIO_ACCOUNT_SID||!env.TWILIO_AUTH_TOKEN||!env.LLM_API_KEY||!contacts.some(c=>c.consented&&c.status==='available'))throw Error('Live mode requires an HTTPS public URL, Twilio credentials, dispatcher number, unique consented roster, and LLM API key.');
    if(dbPath===':memory:')throw Error('Live mode requires a durable SQLite database.');
  }
  return {production,live,port,host:env.BIND_HOST||'0.0.0.0',base,manager,number,token,contacts,dbPath:dbPath===':memory:'?dbPath:resolve(dbPath)};
}
