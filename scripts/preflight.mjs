// Run before deploying: validate settings without creating a database, opening a
// server, sending a network request, or displaying credential values.
import {readConfig} from '../server/config.mjs';
try{
  const c=readConfig();
  console.log(JSON.stringify({
    configuration:'valid',
    mode:c.live?'live':'sandbox',
    production:c.production,
    publicOriginConfigured:!!c.base,
    persistentStorageConfigured:c.dbPath!==':memory:',
    dashboardTokenConfigured:c.token.length>=24,
    liveDialingEnabled:c.live,
    note:'Settings validated only; external reachability, disk mount and provider credentials are not verified.'
  },null,2));
}catch(e){console.error('Configuration invalid: '+e.message);process.exitCode=1;}
