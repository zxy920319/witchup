import {readFileSync} from 'node:fs';
import {messages,primaryBlockers,reasonFor,reasons} from '../src/local/closure-blockers.ts';
import {CommandError} from '../src/local/commands.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {participantFixture,definition} from './participant-fixture.ts';
const result={body:'Verified output',artifact_refs:[],tests:[],unverified:[],handoff_summary:'Completed requested work'};
async function five(f:Awaited<ReturnType<typeof participantFixture>>,human=false){const c=await f.card();const d={...definition,acceptance:Array.from({length:5},(_,i)=>({id:'AC-'+(i+1),text:'Required '+i,required:true,...(human&&i===4?{verification:'human'}:{})}))};const res=await f.write('PATCH','/tickets/'+c.id,{definition:d},c.etag);assert.equal(res.statusCode,200,res.body);return res.json().data;}
async function report(f:Awaited<ReturnType<typeof participantFixture>>,i:number,id:string,ids:string[],candidate?:object){const c=(await f.read(i,'/tickets/'+id)).json().data,ctx=(await f.read(i,'/tickets/'+id+'/context')).json().data;return f.post(i,'/tickets/'+id+'/assessment-reports',{session_id:f.sessions[i].id,task_version:c.task_version,snapshot_id:ctx.snapshot_id,criteria:ids.map(criterion_id=>({criterion_id,status:'pass',evidence:'Observed passing check for '+criterion_id})),...(candidate?{completion_candidate:candidate}:{})},c.etag);}

test('current-version partial acceptance aggregates sources and never invents 100 percent',async t=>{
 const f=await participantFixture(t),c=await five(f);await f.start(0,c.id);await f.start(1,c.id);
 let r=await report(f,0,c.id,['AC-1','AC-2']);assert.equal(r.statusCode,201,r.body);
 r=await report(f,1,c.id,['AC-3']);assert.equal(r.statusCode,201,r.body);
 let view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.required,5);assert.equal(view.passed,3);assert.equal(view.waived,0);assert.equal(view.percent,60);assert.equal(view.criteria[2].session_id,f.sessions[1].id);assert.equal((await f.read(0,'/tickets/'+c.id)).json().data.state,'in_progress');
 const current=(await f.read(0,'/tickets/'+c.id)).json().data;const d={...current.definition,description:'Updated requirements'};const update=await f.write('PATCH','/tickets/'+c.id,{definition:d},current.etag);assert.equal(update.statusCode,200,update.body);
 view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.passed,0);assert.equal(view.percent,0);
});

test('full acceptance with a valid candidate automatically completes once without ending other sessions',async t=>{
 const f=await participantFixture(t),c=await five(f);const a=await f.start(0,c.id),b=await f.start(1,c.id);
 let r=await report(f,0,c.id,['AC-1','AC-2']);assert.equal(r.statusCode,201,r.body);
 r=await report(f,1,c.id,['AC-3','AC-4','AC-5'],{execution_id:b.execution.id,summary:'All ticket requirements verified',result});assert.equal(r.statusCode,201,r.body);
 const ticket=(await f.read(0,'/tickets/'+c.id)).json().data;assert.equal(ticket.state,'done');assert.equal(f.store.db.prepare('SELECT state FROM executions WHERE id=?').get(a.execution.id)!.state,'active');assert.equal((await f.ownerRead('/sessions/'+f.sessions[0].id)).json().data.active,true);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM completions WHERE ticket_id=?').get(c.id)!.n,1);
 const related=(await f.read(0,'/tickets/'+c.id+'/sessions')).json().data;assert.equal(related.find((row:any)=>row.id===f.sessions[1].id).ticket_execution_state,'completed');assert.equal(related.find((row:any)=>row.id===f.sessions[0].id).ticket_execution_state,'active');
 const stopped=await f.post(0,'/executions/'+a.execution.id+'/stop',{reason:'Participant wrapping up',clear_assignee:true},ticket.etag);assert.equal(stopped.statusCode,200,stopped.body);assert.equal((await f.read(0,'/tickets/'+c.id)).json().data.state,'done');
});

test('explicit owner waiver and unfinished close preserve facts and do not manufacture accepted completion',async t=>{
 const f=await participantFixture(t),c=await five(f);await f.start(0,c.id);await report(f,0,c.id,['AC-1']);
 let current=(await f.read(0,'/tickets/'+c.id)).json().data;
 let r=await f.post(0,'/tickets/'+c.id+'/acceptance-waivers',{task_version:current.task_version,criterion_ids:['AC-2'],reason:'AI decided to skip'},current.etag);assert.equal(r.statusCode,403,r.body);
 r=await f.write('POST','/tickets/'+c.id+'/acceptance-waivers',{task_version:current.task_version,criterion_ids:['AC-2'],reason:'User explicitly waived AC-2'},current.etag);assert.equal(r.statusCode,200,r.body);
 let view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.passed,1);assert.equal(view.waived,1);assert.equal(view.percent,20);
 current=(await f.read(0,'/tickets/'+c.id)).json().data;
 r=await f.write('POST','/tickets/'+c.id+'/user-close',{task_version:current.task_version,reason:'User asks to close unfinished work'},current.etag);assert.equal(r.statusCode,200,r.body);
 view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.disposition,'user_closed');assert.equal(view.passed,1);assert.equal(view.waived,1);assert.equal(f.store.db.prepare('SELECT count(*) n FROM completions WHERE ticket_id=?').get(c.id)!.n,0);
 assert.equal((await f.ownerRead('/sessions/'+f.sessions[0].id)).json().data.active,true);
});

test('human-designated criterion cannot be passed by an agent report',async t=>{
 const f=await participantFixture(t),c=await five(f,true);const a=await f.start(0,c.id);const r=await report(f,0,c.id,['AC-1','AC-2','AC-3','AC-4','AC-5'],{execution_id:a.execution.id,summary:'Agent cannot approve itself',result});assert.equal(r.statusCode,201,r.body);
 const view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.passed,4);assert.equal(view.criteria[4].status,'awaiting_human');assert.equal((await f.read(0,'/tickets/'+c.id)).json().data.state,'in_progress');
});

test('owner confirmation completes a stored human-review candidate without a second complete click',async t=>{
 const f=await participantFixture(t),c=await five(f,true),a=await f.start(0,c.id);await report(f,0,c.id,['AC-1','AC-2','AC-3','AC-4','AC-5'],{execution_id:a.execution.id,summary:'Ready for human review',result});
 const current=(await f.read(0,'/tickets/'+c.id)).json().data,ctx=(await f.read(0,'/tickets/'+c.id+'/context')).json().data;
 const res=await f.write('POST','/tickets/'+c.id+'/assessment-reports',{session_id:null,task_version:current.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-5',status:'pass',evidence:'User explicitly accepted this criterion'}]},current.etag);assert.equal(res.statusCode,201,res.body);assert.equal((await f.read(0,'/tickets/'+c.id)).json().data.state,'done');
});

test('a later integration confirmation rechecks a pending candidate automatically',async t=>{
 const f=await participantFixture(t);let project=(await f.ownerRead('/projects/'+f.project.id)).json().data;
 project=(await f.write('PATCH','/projects/'+project.id,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'main'}},project.etag)).json().data;
 let c=await f.card();c=(await f.write('PATCH','/tickets/'+c.id,{completion_gate:'merged'},c.etag)).json().data;
 const a=await f.start(0,c.id),commit='b'.repeat(40);
 const res=await report(f,0,c.id,['AC-1'],{execution_id:a.execution.id,summary:'General result awaiting owner integration evidence',result:{...result,result_commit:commit}});assert.equal(res.statusCode,201,res.body);assert.ok(res.json().data.remaining_gates.includes('MERGE_CONFIRMATION_REQUIRED'));
 c=(await f.read(0,'/tickets/'+c.id)).json().data;const ctx=(await f.read(0,'/tickets/'+c.id+'/context')).json().data;
 const confirmation=await f.write('POST','/tickets/'+c.id+'/confirmations',{execution_id:a.execution.id,snapshot_id:ctx.snapshot_id,dimension:'integration',state:'confirmed_merged',result_commit:commit,evidence:'Owner inspected the general integration result'},c.etag);assert.equal(confirmation.statusCode,201,confirmation.body);
 assert.equal((await f.read(0,'/tickets/'+c.id)).json().data.state,'done');
});

test('legacy accepted results populate progress and empty criteria do not imply completion',async t=>{
 const f=await participantFixture(t),c=await f.card(),a=await f.start(0,c.id),ctx=(await f.read(0,'/tickets/'+c.id+'/context')).json().data;
 const done=await f.post(0,'/executions/'+a.execution.id+'/complete',{expected_assignment_epoch:a.ticket.assignment_epoch,snapshot_id:ctx.snapshot_id,summary:'Legacy completion',acceptance_results:[{id:'AC-1',status:'pass',evidence:'Existing accepted proof'}],result},a.ticket.etag);assert.equal(done.statusCode,200,done.body);
 const view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.passed,1);assert.equal(view.percent,100);
 const empty=await f.card('Unspecified');const current=(await f.read(0,'/tickets/'+empty.id)).json().data;await f.write('PATCH','/tickets/'+empty.id,{definition:{...current.definition,acceptance:[]}},current.etag);
 const noCriteria=(await f.read(0,'/tickets/'+empty.id+'/assessment')).json().data;assert.equal(noCriteria.required,0);assert.equal(noCriteria.percent,null);assert.equal(noCriteria.disposition,'active');
});

test('changing a pending result invalidates a prior human confirmation',async t=>{
 const f=await participantFixture(t);let project=(await f.ownerRead('/projects/'+f.project.id)).json().data;project=(await f.write('PATCH','/projects/'+project.id,{repository:{canonical_url:'https://example.invalid/team/repo.git',integration_branch:'main'}},project.etag)).json().data;
 let c=await five(f,true);c=(await f.write('PATCH','/tickets/'+c.id,{completion_gate:'merged'},c.etag)).json().data;const a=await f.start(0,c.id);
 await report(f,0,c.id,['AC-1','AC-2','AC-3','AC-4','AC-5'],{execution_id:a.execution.id,summary:'First result',result:{...result,result_commit:'b'.repeat(40)}});
 c=(await f.read(0,'/tickets/'+c.id)).json().data;let ctx=(await f.read(0,'/tickets/'+c.id+'/context')).json().data;
 const owner=await f.write('POST','/tickets/'+c.id+'/assessment-reports',{session_id:null,task_version:c.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-5',status:'pass',evidence:'User reviewed the first result'}]},c.etag);assert.equal(owner.statusCode,201,owner.body);
 await report(f,0,c.id,[],{execution_id:a.execution.id,summary:'Different result',result:{...result,result_commit:'c'.repeat(40)}});
 const view=(await f.read(0,'/tickets/'+c.id+'/assessment')).json().data;assert.equal(view.criteria[4].status,'awaiting_human');assert.equal(view.passed,4);
});

test('parent human acceptance binds to the actual child results before automatic closure',async t=>{
 const f=await participantFixture(t);let parent=await f.card('Parent');parent=(await f.write('PATCH','/tickets/'+parent.id,{definition:{...parent.definition,acceptance:[{id:'P-1',text:'User accepts child result',required:true,verification:'human'}]}},parent.etag)).json().data;
 const child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:parent.id,node_id:null,title:'Child',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data;
 parent=(await f.ownerRead('/tickets/'+parent.id)).json().data;let ctx=(await f.ownerRead('/tickets/'+parent.id+'/context')).json().data;
 let confirmation=await f.write('POST','/tickets/'+parent.id+'/assessment-reports',{session_id:null,task_version:parent.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'P-1',status:'pass',evidence:'Earlier review before child result existed'}]},parent.etag);assert.equal(confirmation.statusCode,201,confirmation.body);
 const a=await f.start(0,child.id);const r=await report(f,0,child.id,['AC-1'],{execution_id:a.execution.id,summary:'Child result ready',result});assert.equal(r.statusCode,201,r.body);
 let view=(await f.read(0,'/tickets/'+parent.id+'/assessment')).json().data;assert.equal(view.criteria[0].status,'awaiting_human');
 parent=(await f.ownerRead('/tickets/'+parent.id)).json().data;ctx=(await f.ownerRead('/tickets/'+parent.id+'/context')).json().data;
 confirmation=await f.write('POST','/tickets/'+parent.id+'/assessment-reports',{session_id:null,task_version:parent.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'P-1',status:'pass',evidence:'User explicitly accepts current child result'}]},parent.etag);assert.equal(confirmation.statusCode,201,confirmation.body);assert.equal((await f.ownerRead('/tickets/'+parent.id)).json().data.state,'done');
});

test('parent approval must explicitly accept the current completed child result even for ordinary criteria',async t=>{
 const f=await participantFixture(t);let parent=await f.card('Parent');const child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:parent.id,node_id:null,title:'Child',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data;
 parent=(await f.ownerRead('/tickets/'+parent.id)).json().data;let ctx=(await f.ownerRead('/tickets/'+parent.id+'/context')).json().data;
 await f.write('POST','/tickets/'+parent.id+'/assessment-reports',{session_id:null,task_version:parent.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-1',status:'pass',evidence:'Parent criterion independently checked'}]},parent.etag);
 const a=await f.start(0,child.id);ctx=(await f.read(0,'/tickets/'+child.id+'/context')).json().data;
 const r=await f.post(0,'/executions/'+a.execution.id+'/complete',{expected_assignment_epoch:a.ticket.assignment_epoch,snapshot_id:ctx.snapshot_id,summary:'Legacy child result',acceptance_results:[{id:'AC-1',status:'pass',evidence:'Actual child proof'}],result},a.ticket.etag);assert.equal(r.statusCode,200,r.body);assert.notEqual((await f.ownerRead('/tickets/'+parent.id)).json().data.state,'done');
 parent=(await f.ownerRead('/tickets/'+parent.id)).json().data;ctx=(await f.ownerRead('/tickets/'+parent.id+'/context')).json().data;
 const accepted=await f.write('POST','/tickets/'+parent.id+'/assessment-reports',{session_id:null,task_version:parent.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-1',status:'pass',evidence:'User explicitly accepts current completed child result'}]},parent.etag);assert.equal(accepted.statusCode,201,accepted.body);assert.equal((await f.ownerRead('/tickets/'+parent.id)).json().data.state,'done');
});

test('direct agent closure cannot approve its own parent',async t=>{
 const f=await participantFixture(t),parent=await f.card('Parent'),child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:parent.id,title:'Child',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data,a=await f.start(0,child.id);await report(f,0,child.id,['AC-1'],{execution_id:a.execution.id,summary:'Child ready',result});const current=(await f.ownerRead('/tickets/'+parent.id)).json().data,ctx=(await f.read(0,'/tickets/'+parent.id+'/context')).json().data,preview=(await f.read(0,'/tickets/'+parent.id+'/closure-preview')).json().data;
 const r=await f.post(0,'/tickets/'+parent.id+'/closure',{snapshot_id:ctx.snapshot_id,expected_descendant_signature:preview.descendant_signature,summary:'Agent self approval',acceptance_results:[{id:'AC-1',status:'pass',evidence:'Agent says passed'}],session_id:f.sessions[0].id},current.etag);assert.equal(r.statusCode,409,r.body);assert.equal(r.json().error.code,'PARENT_USER_ACCEPTANCE_REQUIRED');assert.notEqual((await f.ownerRead('/tickets/'+parent.id)).json().data.state,'done');
});
test('direct complete checks human acceptance against its actual incoming result',async t=>{
 const f=await participantFixture(t);let c=await five(f,true);const a=await f.start(0,c.id);await report(f,0,c.id,['AC-5'],{execution_id:a.execution.id,summary:'First human candidate',result});c=(await f.ownerRead('/tickets/'+c.id)).json().data;const ctx=(await f.read(0,'/tickets/'+c.id+'/context')).json().data;await f.write('POST','/tickets/'+c.id+'/assessment-reports',{session_id:null,task_version:c.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-5',status:'pass',evidence:'User reviewed result A only'}]},c.etag);
 c=(await f.ownerRead('/tickets/'+c.id)).json().data;const r=await f.post(0,'/executions/'+a.execution.id+'/complete',{expected_assignment_epoch:c.assignment_epoch,snapshot_id:ctx.snapshot_id,summary:'Different result',acceptance_results:c.definition.acceptance.map((ac:{id:string})=>({id:ac.id,status:'pass',evidence:'Claimed check'})),result:{...result,body:'Entirely different result B'}},c.etag);assert.equal(r.statusCode,409,r.body);assert.equal(r.json().error.code,'HUMAN_REVIEW_REQUIRED');
});

test('owner approval rejects a result signature changed since the user preview',async t=>{
 const f=await participantFixture(t),c=await five(f,true),a=await f.start(0,c.id);await report(f,0,c.id,['AC-5'],{execution_id:a.execution.id,summary:'Result A',result});const old=(await f.ownerRead('/tickets/'+c.id+'/assessment')).json().data;await report(f,0,c.id,[],{execution_id:a.execution.id,summary:'Result B',result:{...result,body:'Changed after preview'}});const current=(await f.ownerRead('/tickets/'+c.id)).json().data,ctx=(await f.ownerRead('/tickets/'+c.id+'/context')).json().data;
 const r=await f.write('POST','/tickets/'+c.id+'/assessment-reports',{session_id:null,task_version:current.task_version,snapshot_id:ctx.snapshot_id,expected_evidence_signature:old.evidence_signature??'a'.repeat(64),criteria:[{criterion_id:'AC-5',status:'pass',evidence:'User reviewed A only'}]},current.etag);assert.equal(r.statusCode,409,r.body);assert.equal(r.json().error.code,'EVIDENCE_CHANGED');
});

test('parent user acceptance does not wait for another participant on an already completed child',async t=>{
 const f=await participantFixture(t),parent=await f.card('Parent'),child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:parent.id,title:'Parallel child',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data,a=await f.start(0,child.id),b=await f.start(1,child.id);const r=await report(f,1,child.id,['AC-1'],{execution_id:b.execution.id,summary:'All child acceptance passed',result});assert.equal(r.statusCode,201,r.body);assert.equal(f.store.db.prepare('SELECT state FROM executions WHERE id=?').get(a.execution.id)!.state,'active');const preview=(await f.ownerRead('/tickets/'+parent.id+'/closure-preview')).json().data;assert.equal(preview.eligible,true,JSON.stringify(preview));let c=(await f.ownerRead('/tickets/'+parent.id)).json().data;const ctx=(await f.ownerRead('/tickets/'+parent.id+'/context')).json().data;const accepted=await f.write('POST','/tickets/'+parent.id+'/assessment-reports',{session_id:null,task_version:c.task_version,snapshot_id:ctx.snapshot_id,criteria:[{criterion_id:'AC-1',status:'pass',evidence:'User accepts current completed child result'}]},c.etag);assert.equal(accepted.statusCode,201,accepted.body);assert.equal((await f.ownerRead('/tickets/'+parent.id)).json().data.state,'done');assert.equal(f.store.db.prepare('SELECT state FROM executions WHERE id=?').get(a.execution.id)!.state,'active');
});

test('assessment lists each blocking descendant with its board identity',async t=>{
 const f=await participantFixture(t);
 const root=await f.card('Root');
 async function child(id:string,title:string){
  const res=await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:id,node_id:null,title,type:'general',definition,completion_gate:'work_completed',priority:'P2'});
  assert.equal(res.statusCode,201,res.body);
  return res.json().data;
 }
 const branch=await child(root.id,'Branch'),leaf=await child(branch.id,'Leaf'),other=await child(root.id,'Other');
 const res=await f.read(0,'/tickets/'+root.id+'/assessment');
 assert.equal(res.statusCode,200,res.body);
 const data=res.json().data;
 assert.ok(data.remaining_gates.includes('CHILDREN_NOT_COMPLETE'));
 assert.deepEqual(data.child_blockers.map((x:any)=>x.key).sort(),[branch.key,leaf.key,other.key].sort());
 for(const issue of data.child_blockers){
  assert.equal(issue.state,'todo');
  assert.ok(issue.reason&&issue.explanation&&issue.action);
 }
});

test('removing the parent merge requirement preserves accepted work without auto-closing',async t=>{
 const f=await participantFixture(t);
 const res=await f.write('POST','/projects/'+f.project.id+'/tickets',{title:'Release',type:'general',definition,completion_gate:'merged',priority:'P2'});
 assert.equal(res.statusCode,201,res.body);
 const id=res.json().data.id;
 const child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:id,node_id:null,title:'Child',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data;
 const run=await f.start(0,child.id);
 const ctx=(await f.read(0,'/tickets/'+child.id+'/context')).json().data;
 const done=await f.post(0,'/executions/'+run.execution.id+'/complete',{expected_assignment_epoch:run.ticket.assignment_epoch,snapshot_id:ctx.snapshot_id,summary:'Local result',acceptance_results:[{id:'AC-1',status:'pass',evidence:'Fixture'}],result},run.ticket.etag);
 assert.equal(done.statusCode,200,done.body);
 // The child was completed against an older publication. A later
 // publication leaves its own version, criteria and dependencies unchanged.
 const rules='/projects/'+f.project.id+'/instruction';
 const old=(await f.ownerRead(rules)).json().data;
 const draft=(await f.write('PATCH',rules,{body:'New rules for future work'},old.etag)).json().data;
 const published=await f.write('POST',rules+'/publish',{change_note:'v2'},draft.etag);
 assert.ok(published.statusCode<300,published.body);
 const path='/tickets/'+id;
 const read=async()=> (await f.ownerRead(path+'/assessment')).json().data;
 assert.equal((await read()).child_blockers[0].reason,'MERGE_CONFIRMATION_REQUIRED');
 const parent=(await f.ownerRead(path)).json().data;
 const forbidden=await f.post(0,path,{completion_gate:'work_completed'},parent.etag,'PATCH');
 assert.equal(forbidden.statusCode,403,forbidden.body);
 assert.equal((await f.ownerRead(path)).json().data.completion_gate,'merged');
 const patch=await f.write('PATCH',path,{completion_gate:'work_completed'},parent.etag);
 assert.equal(patch.statusCode,200,patch.body);
 const updated=patch.json().data,view=await read();
 assert.deepEqual(view.child_blockers,[]);
 assert.ok(view.remaining_gates.includes('PARENT_USER_ACCEPTANCE_REQUIRED'));
 assert.notEqual(updated.state,'done');
 const approval=(await f.ownerRead(path+'/context')).json().data;
 const accepted=await f.write('POST',path+'/assessment-reports',{session_id:null,task_version:updated.task_version,snapshot_id:approval.snapshot_id,criteria:[{criterion_id:'AC-1',status:'pass',evidence:'Explicit acceptance of current work'}]},updated.etag);
 assert.equal(accepted.statusCode,201,accepted.body);
 const closed=(await f.ownerRead(path)).json().data;
 assert.equal(closed.state,'done');
 assert.equal(closed.closure_valid,true);
});

test('assessment reports one actionable blocker per running child',async t=>{
 const f=await participantFixture(t);
 const root=await f.card('Root');
 const child=(await f.write('POST','/projects/'+f.project.id+'/tickets',{parent_ticket_id:root.id,node_id:null,title:'Running',type:'general',definition,completion_gate:'work_completed',priority:'P2'})).json().data;
 await f.start(0,child.id);
 const res=await f.read(0,'/tickets/'+root.id+'/assessment');
 assert.equal(res.statusCode,200,res.body);
 const issues=res.json().data.child_blockers;
 assert.deepEqual(issues.map((x:any)=>[x.key,x.reason]),[[child.key,'ACTIVE_EXECUTION']]);
});

test('public closure reasons and priorities match the shared contract',()=>{
 const fixture=JSON.parse(readFileSync(new URL('../../../api/compat/closure-reasons.json',import.meta.url),'utf8'));
 assert.deepEqual(reasons,fixture);
 for(const code of reasons)assert.ok(messages[code].every(s=>s.trim()));
 assert.equal(reasonFor(new CommandError(409,'CAPABILITY_UNAVAILABLE')),'RESULT_MISSING');
 assert.equal(reasonFor(new CommandError(409,'unexpected detail')),'VALIDATION_FAILED');
 const blockers=primaryBlockers(reasons.toReversed().map(reason=>({ticket_id:'one',reason})));
 assert.deepEqual(blockers,[{ticket_id:'one',reason:'REVIEW_REQUIRED'}]);
});
