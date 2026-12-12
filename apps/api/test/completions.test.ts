import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {contentHash} from '../src/local/canonical.ts';
import {localFixture} from './local-fixture.ts';
const definition={description:'Work',scope:[],out_of_scope:[],acceptance:[{id:'AC-1',text:'Proof',required:true},{id:'AC-optional',text:'Optional verification',required:false}],spec_ids:[],depends_on_ids:[],resource_scopes:[]};
async function setup(t:Parameters<typeof localFixture>[0]){const f=await localFixture(t),p=(await f.write('POST','/projects',{name:'Accepted work',key:'DONE',default_ticket_type:'general'})).json().data,base='/projects/'+p.id;let i=(await f.read(base+'/instruction')).json().data;i=(await f.write('PATCH',base+'/instruction',{body:'Current rules'},i.etag)).json().data;await f.write('POST',base+'/instruction/publish',{change_note:'v1'},i.etag);
 async function card(title:string,extra:object={}){let c=(await f.write('POST',base+'/tickets',{title,type:'general',definition,completion_gate:'work_completed',priority:'P2',...extra})).json().data;const r=await f.write('POST','/tickets/'+c.id+'/transition',{action:'prepare'},c.etag);assert.equal(r.statusCode,200,r.body);return r.json().data;}
 async function start(c:any,reportExtra:object={}){c=(await f.write('PATCH','/tickets/'+c.id,{assignee:{kind:'owner',id:f.store.identity.owner_id},session_id:null},c.etag)).json().data;const snapshot=(await f.read('/tickets/'+c.id+'/context')).json().data;const report={host_label:'host',workspace_label:c.id,workspace_mode:c.type==='code'?'filesystem':'logical',checks_summary:'Explicit check',...reportExtra};const r=await f.write('POST','/tickets/'+c.id+'/start',{snapshot_id:snapshot.snapshot_id,expected_assignment_epoch:c.assignment_epoch,workspace_report:report},c.etag);assert.equal(r.statusCode,201,r.body);return r.json().data;}
 function input(started:any){return {expected_assignment_epoch:started.ticket.assignment_epoch,snapshot_id:started.execution.acked_snapshot_id,summary:'已完成并保留依据',acceptance_results:[{id:'AC-1',status:'pass',evidence:'Manual acceptance evidence'},{id:'AC-optional',status:'not_run',evidence:'Optional environment unavailable'}],result:{body:'可独立验收的完整正文结果',artifact_refs:[],tests:[],unverified:['未部署'],handoff_summary:'可复核当前结果'}};}
 return {...f,p,base,card,start,input};}

test('active definition or Instructions changes reject old completion until explicit current acknowledgement',async t=>{
 for(const change of ['definition','instruction']){
  const f=await setup(t),started=await f.start(await f.card(change)),path='/executions/'+started.execution.id;
  await f.write('POST',path+'/progress',{expected_assignment_epoch:started.ticket.assignment_epoch,summary:'Existing evidence is preserved'});
  if(change==='definition'){
   const current=(await f.read('/tickets/'+started.ticket.id)).json().data;
   const updated=await f.write('PATCH','/tickets/'+current.id,{definition:{...current.definition,acceptance:[...current.definition.acceptance,{id:'AC-new',text:'New required check',required:true}]}},current.etag);assert.equal(updated.statusCode,200,updated.body);
  }else{
   let instruction=(await f.read(f.base+'/instruction')).json().data;
   instruction=(await f.write('PATCH',f.base+'/instruction',{body:'New current rules'},instruction.etag)).json().data;
   assert.equal((await f.write('POST',f.base+'/instruction/publish',{change_note:'New version'},instruction.etag)).statusCode,200);
  }
  const current=(await f.read('/tickets/'+started.ticket.id)).json().data;
  const stale=await f.write('POST',path+'/complete',f.input(started),current.etag);assert.equal(stale.statusCode,409,stale.body);assert.equal(stale.json().error.code,'CONTEXT_STALE');
  assert.equal((await f.read(path+'/progress')).json().data.length,1);
  assert.equal((await f.read('/tickets/'+current.id+'/completions')).json().data.length,0);
  const snapshot=(await f.read('/tickets/'+current.id+'/context')).json().data;
  const ack=await f.write('POST',path+'/ack',{expected_assignment_epoch:current.assignment_epoch,snapshot_id:snapshot.snapshot_id,workspace_report:started.execution.workspace_report},current.etag);assert.equal(ack.statusCode,200,ack.body);
  const result={...f.input(started),snapshot_id:snapshot.snapshot_id};
  if(change==='definition'){
   const missing=await f.write('POST',path+'/complete',result,ack.json().data.ticket.etag);assert.equal(missing.statusCode,422,missing.body);
   result.acceptance_results.push({id:'AC-new',status:'pass',evidence:'New criterion explicitly verified'});
  }
  const complete=await f.write('POST',path+'/complete',result,ack.json().data.ticket.etag);assert.equal(complete.statusCode,200,complete.body);
 }
});

test('scope aggregation counts exactly three of six effective leaves and excludes cancelled archived Node and Spec',async t=>{
 const f=await setup(t),node=(await f.write('POST',f.base+'/nodes',{title:'Classification'})).json().data;
 assert.equal((await f.write('POST',f.base+'/specs',{title:'Specification',body:'Not a task'})).statusCode,201);
 for(let index=0;index<8;index++){
  const card=await f.card('Leaf '+index,{node_id:node.id});
  if(index<3){const started=await f.start(card);const done=await f.write('POST','/executions/'+started.execution.id+'/complete',f.input(started),started.ticket.etag);assert.equal(done.statusCode,200,done.body);}
  if(index===5)assert.equal((await f.write('POST','/tickets/'+card.id+'/transition',{action:'block_before_start',reason:'Waiting',unblock_condition:'Input received'},card.etag)).statusCode,200);
  if(index===6)assert.equal((await f.write('POST','/tickets/'+card.id+'/transition',{action:'cancel',reason:'Out of scope'},card.etag)).statusCode,200);
  if(index===7)assert.equal((await f.write('PATCH','/tickets/'+card.id,{archived:true},card.etag)).statusCode,200);
 }
 const progress=(await f.read(f.base+'/progress?node_id='+node.id)).json().data;
 assert.equal(progress.total_leaves,6);assert.equal(progress.done_leaves,3);assert.equal(progress.ratio,0.5);
});

test('new and restored unfinished children invalidate accepted ancestors without erasing closure history',async t=>{
 for(const change of ['new','restored']){
  const f=await setup(t),parent=await f.card('Parent'),child=await f.start(await f.card('Accepted leaf',{parent_ticket_id:parent.id}));
  assert.equal((await f.write('POST','/executions/'+child.execution.id+'/complete',f.input(child),child.ticket.etag)).statusCode,200);
  let archived:any;
  if(change==='restored'){const card=await f.card('Archived work',{parent_ticket_id:parent.id});const response=await f.write('PATCH','/tickets/'+card.id,{archived:true},card.etag);assert.equal(response.statusCode,200,response.body);archived=response.json().data;}
  const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data,current=(await f.read('/tickets/'+parent.id)).json().data,snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data;
  const closed=await f.write('POST','/tickets/'+parent.id+'/closure',{snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Explicit accepted scope',acceptance_results:f.input(child).acceptance_results,session_id:null},current.etag);assert.equal(closed.statusCode,201,closed.body);
  if(change==='new')await f.card('New work',{parent_ticket_id:parent.id});
  else assert.equal((await f.write('PATCH','/tickets/'+archived.id,{archived:false},archived.etag)).statusCode,200);
  const updated=(await f.read('/tickets/'+parent.id)).json().data;assert.equal(updated.state,'todo');assert.equal(updated.closure_valid,false);
  assert.equal((await f.read('/tickets/'+parent.id+'/closures')).json().data.length,1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM executions WHERE ticket_id=?').get(parent.id)!.n,0);
 }
});
test('complete commits immutable evidence and Done atomically, rolls back a late failure and safely replays',async t=>{const f=await setup(t),started=await f.start(await f.card('General work')),path='/executions/'+started.execution.id+'/complete',body=f.input(started),key=randomUUID();f.store.db.exec("CREATE TRIGGER fail_done BEFORE UPDATE ON tickets WHEN json_extract(NEW.record,'$.state')='done' BEGIN SELECT RAISE(ABORT,'AFTER_EVIDENCE_FAILURE'); END;");assert.equal((await f.write('POST',path,body,started.ticket.etag,key)).statusCode,503);assert.equal((await f.read('/tickets/'+started.ticket.id)).json().data.state,'in_progress');assert.equal(f.store.db.prepare('SELECT count(*) n FROM completions').get()!.n,0);assert.equal(f.store.db.prepare("SELECT count(*) n FROM executions WHERE state='active'").get()!.n,1);f.store.db.exec('DROP TRIGGER fail_done');const done=await f.write('POST',path,body,started.ticket.etag,key);assert.equal(done.statusCode,200,done.body);assert.equal(done.json().data.ticket.state,'done');assert.equal(done.json().data.execution.state,'completed');const replay=await f.write('POST',path,body,started.ticket.etag,key);assert.equal(replay.json().data.completion_id,done.json().data.completion_id);const history=(await f.read('/tickets/'+started.ticket.id+'/completions')).json().data;assert.equal(history.length,1);assert.equal(history[0].result.body,body.result.body);assert.throws(()=>f.store.db.prepare('DELETE FROM completions WHERE id=?').run(history[0].id),/IMMUTABLE_COMPLETION/);});
test('acceptance coverage, mandatory results and UTF8 result limits reject incomplete evidence',async t=>{const f=await setup(t),started=await f.start(await f.card('Criteria')),base=f.input(started),path='/executions/'+started.execution.id+'/complete';for(const acceptance_results of [base.acceptance_results.slice(1),[...base.acceptance_results,{id:'unknown',status:'pass',evidence:'unknown'}],[base.acceptance_results[0],base.acceptance_results[0]],[{...base.acceptance_results[0],status:'not_run'},base.acceptance_results[1]],[{...base.acceptance_results[0],evidence:' '},base.acceptance_results[1]]])assert.equal((await f.write('POST',path,{...base,acceptance_results},started.ticket.etag)).statusCode,422);assert.equal((await f.write('POST',path,{...base,result:{...base.result,body:'中'.repeat(66667)}},started.ticket.etag)).statusCode,422);assert.equal((await f.write('POST',path,base,started.ticket.etag)).statusCode,200);});
test('real accepted completion becomes dependency context and reopens into a fresh execution while retaining evidence',async t=>{const f=await setup(t),a=await f.start(await f.card('Dependency')),done=await f.write('POST','/executions/'+a.execution.id+'/complete',f.input(a),a.ticket.etag);assert.equal(done.statusCode,200,done.body);const b=await f.card('Consumer',{definition:{...definition,depends_on_ids:[a.ticket.id]}}),context=(await f.read('/tickets/'+b.id+'/context')).json().data;assert.equal(context.content.dependencies[0].completion_id,done.json().data.completion_id);let current=done.json().data.ticket;assert.equal((await f.write('POST','/tickets/'+current.id+'/start',{snapshot_id:a.execution.acked_snapshot_id,expected_assignment_epoch:current.assignment_epoch,workspace_report:a.execution.workspace_report},current.etag)).statusCode,409);current=(await f.write('POST','/tickets/'+current.id+'/transition',{action:'reopen',reason:'Changed acceptance'},current.etag)).json().data;const restarted=await f.start(current);assert.notEqual(restarted.execution.id,a.execution.id);assert.equal((await f.read('/tickets/'+current.id+'/completions')).json().data.length,1);assert.equal((await f.read('/tickets/'+b.id+'/context')).json().error.code,'DEPENDENCY_NOT_DONE');});
test('parent requires explicit current closure; child reopen invalidates Done while preserving closure history',async t=>{const f=await setup(t),parent=await f.card('Aggregate'),child=await f.start(await f.card('Child',{parent_ticket_id:parent.id}));const completed=await f.write('POST','/executions/'+child.execution.id+'/complete',f.input(child),child.ticket.etag);assert.equal(completed.statusCode,200,completed.body);let current=(await f.read('/tickets/'+parent.id)).json().data;assert.equal(current.state,'todo');const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data;assert.equal(preview.eligible,true);const snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data,body={snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Parent independently accepted',acceptance_results:f.input(child).acceptance_results,session_id:null};const closure=await f.write('POST','/tickets/'+parent.id+'/closure',body,current.etag);assert.equal(closure.statusCode,201,closure.body);current=(await f.read('/tickets/'+parent.id)).json().data;assert.equal(current.state,'done');assert.equal(f.store.db.prepare('SELECT count(*) n FROM executions WHERE ticket_id=?').get(parent.id)!.n,0);await f.write('POST','/tickets/'+child.ticket.id+'/transition',{action:'reopen',reason:'More work'},completed.json().data.ticket.etag);current=(await f.read('/tickets/'+parent.id)).json().data;assert.equal(current.state,'todo');assert.equal(current.closure_valid,false);const history=(await f.read('/tickets/'+parent.id+'/closures')).json().data;assert.equal(history.length,1);assert.equal(history[0].valid,false);assert.equal((await f.read('/tickets/'+parent.id+'/closure-preview')).json().data.eligible,false);});

test('code result requires exact repository/base and owner confirmation for the submitted merge commit',async t=>{const f=await setup(t);let p=(await f.read(f.base)).json().data;p=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'main'}},p.etag)).json().data;const started=await f.start(await f.card('Code',{type:'code',completion_gate:'merged'}),{repository_id:p.repository.id,repository_identity_match:true,branch:'task/code',base_commit:'a'.repeat(40),dirty:false}),path='/executions/'+started.execution.id+'/complete',body=f.input(started);assert.equal((await f.write('POST',path,body,started.ticket.etag)).statusCode,422);body.result={...body.result,repository_id:p.repository.id,base_commit:'a'.repeat(40),result_commit:'b'.repeat(40),changed_paths:['src/work.ts'],tests:[{command:'actual test',result:'pass',observed_at:'2026-12-02T00:00:00Z',evidence:'Saved report'}]} as any;assert.equal((await f.write('POST',path,body,started.ticket.etag)).json().error.code,'MERGE_CONFIRMATION_REQUIRED');let c=started.ticket;for(const commit of ['c'.repeat(40),'b'.repeat(40)]){const confirmation=await f.write('POST','/tickets/'+c.id+'/confirmations',{snapshot_id:(await f.read('/tickets/'+c.id+'/context')).json().data.snapshot_id,execution_id:started.execution.id,dimension:'integration',state:'confirmed_merged',result_commit:commit,evidence:'Owner inspected integration branch'},c.etag);assert.equal(confirmation.statusCode,201,confirmation.body);c=(await f.read('/tickets/'+c.id)).json().data;const done=await f.write('POST',path,body,c.etag);if(commit[0]==='c')assert.equal(done.json().error.code,'MERGE_CONFIRMATION_REQUIRED');else {assert.equal(done.statusCode,409,done.body);assert.equal(done.json().error.code,'MERGE_CONFIRMATION_REQUIRED');}}});
test('dependent start must explicitly acknowledge the exact accepted result; closed parent is a distinct source kind',async t=>{const f=await setup(t),parent=await f.card('Parent'),child=await f.start(await f.card('Child',{parent_ticket_id:parent.id}));await f.write('POST','/executions/'+child.execution.id+'/complete',f.input(child),child.ticket.etag);const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data,c=(await f.read('/tickets/'+parent.id)).json().data,snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data,closed=await f.write('POST','/tickets/'+parent.id+'/closure',{snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Explicit aggregate acceptance',acceptance_results:f.input(child).acceptance_results,session_id:null},c.etag);assert.equal(closed.statusCode,201,closed.body);const consumer=await f.card('Consumer',{definition:{...definition,depends_on_ids:[parent.id]}}),dep=(await f.read('/tickets/'+consumer.id+'/context')).json().data.content.dependencies[0];assert.equal(dep.completion_id,null);assert.equal(dep.closure_id,closed.json().data.id);const started=await f.start(consumer,{dependency_checks:[{ticket_id:parent.id,closure_id:dep.closure_id,included:true,evidence:'Reviewed exact parent result'}]});assert.equal(started.ticket.state,'in_progress');const added=await f.card('New scope',{parent_ticket_id:parent.id});assert.ok(added.id);assert.equal((await f.read('/tickets/'+parent.id)).json().data.state,'todo');assert.equal((await f.read('/tickets/'+parent.id+'/closures')).json().data[0].valid,false);assert.equal((await f.read('/tickets/'+consumer.id+'/context')).json().error.code,'DEPENDENCY_NOT_DONE');});

test('session completion and parent closure require their own credential and complete grant',async t=>{const f=await setup(t),parent=await f.card('Parent'),leaf=await f.card('Session leaf',{parent_ticket_id:parent.id}),agent=(await f.write('POST','/agents',{name:'Completer'})).json().data,session=(await f.write('POST',f.base+'/sessions',{agent_id:agent.id,provider:'codex',binding_mode:'managed',directory_grant_id:null})).json().data,sibling=(await f.write('POST',f.base+'/sessions',{agent_id:agent.id,provider:'codex',binding_mode:'managed',directory_grant_id:null})).json().data,token=(await f.write('POST','/agents/'+agent.id+'/tokens',{project_grants:[{project_id:f.p.id,scopes:['read','execution:complete']}]})).json().data,credential=(await f.write('POST','/sessions/'+session.id+'/credentials',{token_id:token.id})).json().data,otherCredential=(await f.write('POST','/sessions/'+sibling.id+'/credentials',{token_id:token.id})).json().data;
 let c=(await f.write('PATCH','/tickets/'+leaf.id,{assignee:{kind:'agent',id:agent.id},session_id:session.id},leaf.etag)).json().data;const snapshot=(await f.read('/tickets/'+c.id+'/context')).json().data;const started=(await f.write('POST','/tickets/'+c.id+'/start',{snapshot_id:snapshot.snapshot_id,expected_assignment_epoch:c.assignment_epoch,workspace_report:{host_label:'host',workspace_label:'logical',workspace_mode:'logical',checks_summary:'Explicit check'}},c.etag)).json().data;
 const send=(secret:string,path:string,body:object,etag:string)=>f.app.inject({method:'POST',url:'/api/v1'+path,headers:{host:f.headers.host,origin:f.headers.origin,authorization:'Bearer '+secret,'idempotency-key':randomUUID(),'if-match':etag},payload:body});const path='/executions/'+started.execution.id+'/complete',body=f.input(started);assert.equal((await send(token.token_secret,path,body,c.etag)).statusCode,403);assert.equal((await send(otherCredential.token_secret,path,body,started.ticket.etag)).statusCode,403);const done=await send(credential.token_secret,path,body,started.ticket.etag);assert.equal(done.statusCode,200,done.body);assert.equal((await f.read('/tickets/'+c.id+'/completions')).json().data[0].session_id,session.id);
 const current=(await f.read('/tickets/'+parent.id)).json().data,preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data,parentSnapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data,closureBody={snapshot_id:parentSnapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Explicit parent acceptance',acceptance_results:body.acceptance_results,session_id:sibling.id};assert.equal((await send(credential.token_secret,'/tickets/'+parent.id+'/closure',closureBody,current.etag)).statusCode,403);const denied=await send(credential.token_secret,'/tickets/'+parent.id+'/closure',{...closureBody,session_id:session.id},current.etag);assert.equal(denied.statusCode,409,denied.body);assert.equal(denied.json().error.code,'PARENT_USER_ACCEPTANCE_REQUIRED');const closed=await f.write('POST','/tickets/'+parent.id+'/closure',{...closureBody,session_id:null},current.etag);assert.equal(closed.statusCode,201,closed.body);assert.equal(f.store.db.prepare('SELECT count(*) n FROM executions WHERE ticket_id=?').get(parent.id)!.n,0);
});

test('changing the integration target invalidates an earlier exact-commit owner confirmation',async t=>{const f=await setup(t);let p=(await f.read(f.base)).json().data;p=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'main'}},p.etag)).json().data;const started=await f.start(await f.card('Target bound merge',{type:'code',completion_gate:'merged'}),{repository_id:p.repository.id,repository_identity_match:true,branch:'task/work',base_commit:'a'.repeat(40),dirty:false});let c=started.ticket;const confirmed=await f.write('POST','/tickets/'+c.id+'/confirmations',{snapshot_id:(await f.read('/tickets/'+c.id+'/context')).json().data.snapshot_id,execution_id:started.execution.id,dimension:'integration',state:'confirmed_merged',result_commit:'b'.repeat(40),evidence:'Owner inspected main'},c.etag);assert.equal(confirmed.statusCode,201,confirmed.body);p=(await f.read(f.base)).json().data;await f.write('PATCH',f.base,{repository:{...p.repository,integration_branch:'release'}},p.etag);c=(await f.read('/tickets/'+c.id)).json().data;const staleConfirmation=await f.write('POST','/tickets/'+c.id+'/confirmations',{snapshot_id:started.execution.acked_snapshot_id,execution_id:started.execution.id,dimension:'integration',state:'confirmed_merged',result_commit:'b'.repeat(40),evidence:'Dialog still showed main'},c.etag);assert.equal(staleConfirmation.statusCode,409,staleConfirmation.body);assert.equal(staleConfirmation.json().error.code,'CONTEXT_STALE');const snapshot=(await f.read('/tickets/'+c.id+'/context')).json().data,ack=await f.write('POST','/executions/'+started.execution.id+'/ack',{expected_assignment_epoch:c.assignment_epoch,snapshot_id:snapshot.snapshot_id,workspace_report:started.execution.workspace_report},c.etag);assert.equal(ack.statusCode,409,ack.body);assert.equal(ack.json().error.code,'TARGET_CHANGED');});

test('parent closure rolls back a late failure and all cancelled work never becomes a fake complete tree',async t=>{const f=await setup(t),parent=await f.card('Aggregate'),child=await f.start(await f.card('Child',{parent_ticket_id:parent.id})),done=await f.write('POST','/executions/'+child.execution.id+'/complete',f.input(child),child.ticket.etag);assert.equal(done.statusCode,200);let c=(await f.read('/tickets/'+parent.id)).json().data,preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data,snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data;const body={snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Explicit closure',acceptance_results:f.input(child).acceptance_results,session_id:null},key=randomUUID();f.store.db.exec("CREATE TRIGGER fail_parent_done BEFORE UPDATE ON tickets WHEN NEW.id='"+parent.id+"' AND json_extract(NEW.record,'$.state')='done' BEGIN SELECT RAISE(ABORT,'PARENT_AFTER_EVIDENCE_FAILURE'); END;");assert.equal((await f.write('POST','/tickets/'+parent.id+'/closure',body,c.etag,key)).statusCode,503);assert.equal(f.store.db.prepare('SELECT count(*) n FROM parent_closures').get()!.n,0);assert.equal((await f.read('/tickets/'+parent.id)).json().data.state,'todo');f.store.db.exec('DROP TRIGGER fail_parent_done');assert.equal((await f.write('POST','/tickets/'+parent.id+'/closure',body,c.etag,key)).statusCode,201);let leaf=(await f.read('/tickets/'+child.ticket.id)).json().data;leaf=(await f.write('POST','/tickets/'+leaf.id+'/transition',{action:'reopen',reason:'Scope withdrawn'},leaf.etag)).json().data;await f.write('POST','/tickets/'+leaf.id+'/transition',{action:'cancel',reason:'Work no longer needed'},leaf.etag);preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data;assert.equal(preview.eligible,false);assert.equal(preview.effective_leaves,0);assert.equal((await f.read(f.base+'/progress?parent_ticket_id='+parent.id)).json().data.ratio,null);assert.equal((await f.read('/tickets/'+parent.id)).json().data.has_children,true);assert.equal((await f.read('/tickets/'+parent.id+'/closures')).json().data[0].valid,false);});
test('metadata-only edits on accepted work with archived references preserve result and parent closure',async t=>{const f=await setup(t),doc=(await f.write('POST',f.base+'/specs',{title:'Original spec',body:'Original requirement'})).json().data;await f.write('POST','/specs/'+doc.id+'/publish',{change_note:'v1'},doc.etag);const parent=await f.card('Aggregate'),leaf=await f.card('Accepted',{parent_ticket_id:parent.id,definition:{...definition,spec_ids:[doc.id]}}),started=await f.start(leaf);const done=await f.write('POST','/executions/'+started.execution.id+'/complete',f.input(started),started.ticket.etag);assert.equal(done.statusCode,200,done.body);let p=(await f.read('/tickets/'+parent.id)).json().data;const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data,snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data;assert.equal((await f.write('POST','/tickets/'+parent.id+'/closure',{snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Accepted aggregation',acceptance_results:f.input(started).acceptance_results,session_id:null},p.etag)).statusCode,201);const latestDoc=(await f.read('/specs/'+doc.id)).json().data;assert.equal((await f.write('PATCH','/specs/'+doc.id,{archived:true},latestDoc.etag)).statusCode,200);const old=(await f.read('/tickets/'+leaf.id)).json().data,edited=await f.write('PATCH','/tickets/'+leaf.id,{tags:['Ready']},old.etag);assert.equal(edited.statusCode,200,edited.body);assert.equal(edited.json().data.state,'done');assert.equal(edited.json().data.task_version,old.task_version);assert.deepEqual(edited.json().data.definition,old.definition);p=(await f.read('/tickets/'+parent.id)).json().data;assert.equal(p.state,'done');assert.equal(p.closure_valid,true);});


test('explicit work_completed code accepts local evidence, feeds dependencies and closes a local code parent without claiming a merge',async t=>{
 const f=await setup(t);let p=(await f.read(f.base)).json().data;
 p=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'phase2'}},p.etag)).json().data;
 let parent=await f.card('Local code parent',{type:'code'});
 assert.equal(parent.completion_gate,'merged','code creation keeps the conservative default');
 parent=(await f.write('PATCH','/tickets/'+parent.id,{completion_gate:'work_completed'},parent.etag)).json().data;
 let leaf=await f.card('Local code leaf',{type:'code',parent_ticket_id:parent.id});
 leaf=(await f.write('PATCH','/tickets/'+leaf.id,{completion_gate:'work_completed'},leaf.etag)).json().data;
 const started=await f.start(leaf,{repository_id:p.repository.id,repository_identity_match:true,branch:'codex/local',base_commit:'a'.repeat(40),dirty:false});
 const body=f.input(started),path='/executions/'+started.execution.id+'/complete';
 const malformed=await f.write('POST',path,body,started.ticket.etag);assert.equal(malformed.statusCode,422,'local gate still requires code evidence');
 body.result={...body.result,repository_id:p.repository.id,base_commit:'a'.repeat(40),result_commit:'b'.repeat(40),changed_paths:['src/work.ts'],tests:[{command:'actual test',result:'pass',observed_at:'2026-12-10T00:00:00Z',evidence:'Saved local test report'}]} as any;
 const done=await f.write('POST',path,body,started.ticket.etag);assert.equal(done.statusCode,200,done.body);
 const completion=(await f.read('/tickets/'+leaf.id+'/completions')).json().data[0];
 assert.equal(completion.integration_state,'not_merged');assert.equal(completion.deployment_state,'not_deployed');assert.equal(completion.is_current,true);
 const consumer=await f.card('Consume local code',{definition:{...definition,depends_on_ids:[leaf.id]}});
 const snapshot=(await f.read('/tickets/'+consumer.id+'/context')).json().data;
 assert.equal(snapshot.content.dependencies[0].completion_id,done.json().data.completion_id);assert.equal(snapshot.content.dependencies[0].result_commit,'b'.repeat(40));
 const dependent=await f.start(consumer,{dependency_checks:[{ticket_id:leaf.id,completion_id:done.json().data.completion_id,included:true,evidence:'Read exact accepted local result'}]});assert.equal(dependent.ticket.state,'in_progress');
 const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data;assert.equal(preview.eligible,true,JSON.stringify(preview));
 parent=(await f.read('/tickets/'+parent.id)).json().data;
 const parentContext=(await f.read('/tickets/'+parent.id+'/context')).json().data;
 const closed=await f.write('POST','/tickets/'+parent.id+'/closure',{snapshot_id:parentContext.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Local aggregate accepted',acceptance_results:body.acceptance_results,session_id:null},parent.etag);assert.equal(closed.statusCode,201,closed.body);
});


test('merged parent still rejects an accepted but unmerged local code leaf',async t=>{
 const f=await setup(t);let p=(await f.read(f.base)).json().data;
 p=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'phase2'}},p.etag)).json().data;
 const parent=await f.card('Merged aggregate',{completion_gate:'merged'});
 let leaf=await f.card('Explicit local result',{type:'code',parent_ticket_id:parent.id});
 leaf=(await f.write('PATCH','/tickets/'+leaf.id,{completion_gate:'work_completed'},leaf.etag)).json().data;
 const started=await f.start(leaf,{repository_id:p.repository.id,repository_identity_match:true,branch:'codex/local',base_commit:'a'.repeat(40),dirty:false});
 const body=f.input(started);body.result={...body.result,repository_id:p.repository.id,base_commit:'a'.repeat(40),result_commit:'b'.repeat(40),changed_paths:['src/work.ts'],tests:[{command:'actual test',result:'pass',observed_at:'2026-12-10T00:00:00Z',evidence:'Local report'}]} as any;
 const done=await f.write('POST','/executions/'+started.execution.id+'/complete',body,started.ticket.etag);assert.equal(done.statusCode,200,done.body);
 const preview=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data;
 assert.equal(preview.eligible,false);assert.ok(preview.blockers.some((b:any)=>b.ticket_id===leaf.id&&b.reason==='MERGE_CONFIRMATION_REQUIRED'));
 const current=(await f.read('/tickets/'+parent.id)).json().data,snapshot=(await f.read('/tickets/'+parent.id+'/context')).json().data;
 const closed=await f.write('POST','/tickets/'+parent.id+'/closure',{snapshot_id:snapshot.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Unmerged aggregate must stay open',acceptance_results:body.acceptance_results,session_id:null},current.etag);assert.equal(closed.statusCode,409,closed.body);
 // Seed a checked receipt for an unreachable remote. Preview must resolve
 // the saved proof without invoking Git or requiring a working directory.
 const repo=(await f.read('/tickets/'+leaf.id+'/context')).json().data.content.repository;
 const receipt={id:randomUUID(),ticket_id:leaf.id,execution_id:started.execution.id,
  result_commit:'b'.repeat(40),repository_id:repo.id,configuration_revision:repo.configuration_revision,
  target_branch:repo.integration_branch,created_at:new Date().toISOString(),verification:{target_commit:'c'.repeat(40)}};
 f.store.db.prepare('INSERT INTO hierarchy_events(project_id,object_id,action,actor_id,created_at,payload) VALUES (?,?,?,?,?,?)')
  .run(p.id,leaf.id,'integration.verified',f.store.identity.owner_id,receipt.created_at,JSON.stringify({receipt,sha256:contentHash(receipt)}));
 const cached=await f.read('/tickets/'+parent.id+'/closure-preview');
 assert.equal(cached.statusCode,200,cached.body);
 assert.equal(cached.json().data.eligible,true);
 const card=(await f.read('/tickets/'+leaf.id)).json().data;
 const revoked=await f.write('POST','/tickets/'+leaf.id+'/confirmations',{
  snapshot_id:(await f.read('/tickets/'+leaf.id+'/context')).json().data.snapshot_id,
  completion_id:done.json().data.completion_id,dimension:'integration',state:'revoked',
  result_commit:'b'.repeat(40),reason:'Incorrect target',evidence:'Owner rechecked target'
 },card.etag);
 assert.equal(revoked.statusCode,201,revoked.body);
 const rechecked=(await f.read('/tickets/'+parent.id+'/closure-preview')).json().data;
 assert.ok(rechecked.blockers.some((b:any)=>b.ticket_id===leaf.id&&b.reason==='REVIEW_REQUIRED'));
});

test('Core v2 parent acceptance and rejection fixture against SQLite', async t => {
  const x = JSON.parse(readFileSync(new URL('../../../api/compat/parent-acceptance.json', import.meta.url), 'utf8'));
  const f = await setup(t);
  const parent = await f.card(x.parent);
  const child = await f.start(await f.card(x.child, {parent_ticket_id: parent.id}));
  const completed = await f.write('POST', '/executions/'+child.execution.id+'/complete', f.input(child), child.ticket.etag);
  assert.equal(completed.statusCode, 200, completed.body);
  const path = '/tickets/'+parent.id;
  const before = (await f.read(path)).json().data;
  assert.equal(before.state, x.beforeAcceptance.legacy);
  const preview = (await f.read(path+'/closure-preview')).json().data;
  assert.equal(preview.eligible, true);
  const closure = await f.write('POST', path+'/closure', {
    snapshot_id: (await f.read(path+'/context')).json().data.snapshot_id,
    expected_descendant_signature: preview.descendant_signature,
    summary: x.approval, acceptance_results: f.input(child).acceptance_results, session_id: null
  }, before.etag);
  assert.equal(closure.statusCode, 201, closure.body);
  assert.equal((await f.read(path)).json().data.state, x.afterAcceptance);
  const done = completed.json().data;
  const rejected = await f.write('POST', '/tickets/'+child.ticket.id+'/confirmations', {
    dimension: 'review', state: 'rejected', completion_id: done.completion_id,
    evidence: x.rejection, reopen_reason: x.rejection
  }, done.ticket.etag);
  assert.equal(rejected.statusCode, 201, rejected.body);
  assert.equal((await f.read('/tickets/'+child.ticket.id)).json().data.state, x.childAfterRejection);
  assert.equal((await f.read(path)).json().data.state, x.afterRejection.legacy);
  const history = (await f.read(path+'/closures')).json().data;
  assert.equal(history.length, 1);
  assert.equal(history[0].valid, x.validAfterRejection);
});

test('a started code leaf keeps its own merge gate',async t=>{
 const f=await setup(t);
 const project=(await f.read(f.base)).json().data;
 const configured=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'phase2'}},project.etag)).json().data;
 const parent=await f.card('Local parent');
 const leaf=await f.card('Started child',{type:'code',parent_ticket_id:parent.id});
 const run=await f.start(leaf,{repository_id:configured.repository.id,repository_identity_match:true,branch:'codex/started',base_commit:'a'.repeat(40),dirty:false});
 const response=await f.write('PATCH','/tickets/'+leaf.id,{completion_gate:'work_completed'},run.ticket.etag);
 assert.equal(response.statusCode,409,response.body);
 assert.equal((await f.read('/tickets/'+leaf.id)).json().data.completion_gate,'merged');
});

test('standalone merge relaxation pins every field of the current receipt',async t=>{
 const f=await setup(t);
 const project=(await f.read(f.base)).json().data;
 const configured=(await f.write('PATCH',f.base,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'phase2'}},project.etag)).json().data;
 const leaf=await f.card('Standalone',{type:'code'});
 const run=await f.start(leaf,{repository_id:configured.repository.id,repository_identity_match:true,branch:'codex/started',base_commit:'a'.repeat(40),dirty:false});
 const path='/tickets/'+leaf.id;
 const repo=(await f.read(path+'/context')).json().data.content.repository;
 const receipt={id:randomUUID(),ticket_id:leaf.id,execution_id:run.execution.id,
  result_commit:'b'.repeat(40),repository_id:repo.id,configuration_revision:repo.configuration_revision,
  target_branch:repo.integration_branch,created_at:new Date().toISOString(),verification:{target_commit:'c'.repeat(40)}};
 for(const mismatch of [{execution_id:randomUUID()},{repository_id:randomUUID()},
  {configuration_revision:repo.configuration_revision+1},{target_branch:'other'},{}]){
  const proof={...receipt,...mismatch};
  f.store.db.prepare('INSERT INTO hierarchy_events(project_id,object_id,action,actor_id,created_at,payload) VALUES (?,?,?,?,?,?)')
   .run(project.id,leaf.id,'integration.verified',f.store.identity.owner_id,receipt.created_at,JSON.stringify({receipt:proof,sha256:contentHash(proof)}));
  const result=await f.write('PATCH',path,{completion_gate:'work_completed'},run.ticket.etag);
  assert.equal(result.statusCode,Object.keys(mismatch).length?409:200,result.body);
 }
});
