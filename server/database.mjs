import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// The schema uses separate tables rather than one opaque JSON file, so dispatch
// attempts, driver state and audit events can be queried independently.
export const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS database_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY, manager TEXT NOT NULL, task TEXT NOT NULL,
  deadline TEXT NOT NULL, priority TEXT NOT NULL, notes TEXT NOT NULL,
  status TEXT NOT NULL, phase INTEGER NOT NULL, created INTEGER NOT NULL,
  assignee TEXT, approved INTEGER NOT NULL, started INTEGER NOT NULL,
  callback_status TEXT NOT NULL, callback_sid TEXT
);
CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, area TEXT, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS call_attempts (
  dispatch_id TEXT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, driver_id TEXT NOT NULL, driver_name TEXT NOT NULL,
  status TEXT NOT NULL, call_sid TEXT, ended INTEGER NOT NULL,
  PRIMARY KEY (dispatch_id, ordinal)
);
CREATE TABLE IF NOT EXISTS activity_events (
  ordinal INTEGER PRIMARY KEY, title TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_messages (
  dispatch_id TEXT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (dispatch_id, ordinal)
);
`;

export class SQLiteStore {
  constructor({filename, persistMessages=false, mode='test'}){
    this.persistMessages=persistMessages;
    if(filename!==':memory:'){
      filename=resolve(filename);
      mkdirSync(dirname(filename),{recursive:true,mode:0o700});
    }
    this.db=new DatabaseSync(filename);
    if(filename!==':memory:')chmodSync(filename,0o600);
    this.db.exec('PRAGMA busy_timeout=5000;');
    this.db.exec(SCHEMA);
    const oldMode=this.db.prepare("SELECT value FROM database_meta WHERE key='mode'").get()?.value;
    if(oldMode&&oldMode!==mode){this.db.close();throw Error('Database mode mismatch. Use separate SQLite files for live and sandbox.');}
    this.db.prepare("INSERT OR IGNORE INTO database_meta VALUES ('mode', ?)").run(mode);
  }
  load(){
    const jobs=this.db.prepare('SELECT * FROM dispatches ORDER BY created DESC, id DESC').all().map(r=>({
      id:r.id, manager:r.manager, task:r.task, deadline:r.deadline,
      priority:r.priority, notes:r.notes, status:r.status, phase:r.phase,
      created:r.created, assignee:r.assignee, approved:!!r.approved, started:!!r.started,
      callbackStatus:r.callback_status, callbackSid:r.callback_sid,
      attempts:[], messages:[]
    }));
    const byId=new Map(jobs.map(j=>[j.id,j]));
    for(const a of this.db.prepare('SELECT * FROM call_attempts ORDER BY dispatch_id, ordinal').all()){
      byId.get(a.dispatch_id)?.attempts.push({id:a.driver_id,name:a.driver_name,status:a.status,callSid:a.call_sid,ended:!!a.ended});
    }
    if(this.persistMessages)for(const m of this.db.prepare('SELECT * FROM conversation_messages ORDER BY dispatch_id, ordinal').all()){
      byId.get(m.dispatch_id)?.messages.push({role:m.role,text:m.text,at:m.at});
    }
    return {
      jobs,
      contacts:this.db.prepare('SELECT id, name, area, status FROM drivers').all(),
      events:this.db.prepare('SELECT title, detail, at FROM activity_events ORDER BY ordinal').all()
    };
  }
  save({jobs,contacts,events}){
    // One transaction: a driver assignment and its associated event must be
    // stored together, or neither is committed. The MVP uses one server process.
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.exec('DELETE FROM conversation_messages; DELETE FROM call_attempts; DELETE FROM dispatches; DELETE FROM drivers; DELETE FROM activity_events;');
      const jobStmt=this.db.prepare('INSERT INTO dispatches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const attemptStmt=this.db.prepare('INSERT INTO call_attempts VALUES (?, ?, ?, ?, ?, ?, ?)');
      const messageStmt=this.db.prepare('INSERT INTO conversation_messages VALUES (?, ?, ?, ?, ?)');
      for(const j of jobs){
        jobStmt.run(j.id,j.manager,j.task,j.deadline,j.priority,j.notes||'',j.status,j.phase||0,j.created,j.assignee||null,+!!j.approved,+!!j.started,j.callbackStatus||'not-started',j.callbackSid||null);
        j.attempts.forEach((a,i)=>attemptStmt.run(j.id,i,a.id,a.name,a.status,a.callSid||null,+!!a.ended));
        if(this.persistMessages)j.messages.forEach((m,i)=>messageStmt.run(j.id,i,m.role,m.text,m.at));
      }
      const driverStmt=this.db.prepare('INSERT INTO drivers VALUES (?, ?, ?, ?)');
      contacts.forEach(c=>driverStmt.run(c.id,c.name,c.area||null,c.status));
      const eventStmt=this.db.prepare('INSERT INTO activity_events VALUES (?, ?, ?, ?)');
      events.forEach((e,i)=>eventStmt.run(i,e.title,e.detail,e.at));
      this.db.exec('COMMIT');
    }catch(e){
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  close(){this.db.close()}
}
