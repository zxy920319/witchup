import {primaryBlockers,reasonFor,type Blocker} from './closure-blockers.ts';
import {assessmentFor,assertOwnerAcceptance,evidenceSignature} from './ticket-assessment.ts';
import {verifiedIntegration} from './git-integration.ts';
import {completionView,deliveryEvidence} from './delivery-view.ts';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Store} from './store.ts';
import type {Card,registerHierarchy} from './hierarchy.ts';
import {closureContext,type registerContext} from './context.ts';
import type {registerExecutions} from './executions.ts';
import {agentActor} from './agents.ts';
import {command,CommandError,auditIdentity,match,reject} from './commands.ts';
import {contentHash} from './canonical.ts';
import {acceptedResult} from './accepted.ts';
import {stablePage,pageQuery} from './page.ts';
import {checkAuthority} from './authority-check.ts';
export type Criterion={id:string;status:'pass'|'fail'|'not_run';evidence:string};
export type Result={body?:string;repository_id?:string;base_commit?:string;result_commit?:string;changed_paths?:string[];artifact_refs:{kind:string;uri:string;checksum?:string}[];tests:{command:string;result:'pass'|'fail'|'not_run';observed_at:string;evidence:string}[];unverified:string[];handoff_summary:string};
export type CompletionInput={expected_assignment_epoch:number;snapshot_id:string;summary:string;acceptance_results:Criterion[];result:Result;review_requested?:boolean};
type ClosureInput={snapshot_id:string;expected_descendant_signature:string;summary:string;acceptance_results:Criterion[];session_id:string|null};
const params={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',format:'uuid'}}};
export function registerCompletions(app:FastifyInstance,store:Store,clock:()=>number,h:ReturnType<typeof registerHierarchy>,context:ReturnType<typeof registerContext>,execution:ReturnType<typeof registerExecutions>){
 const {db,identity}=store,now=()=>new Date(clock()).toISOString();let onCompleted:((request:FastifyRequest,ticketId:string)=>void)|undefined;
 function criteria(c:Card,items:Criterion[],waivedIds:readonly string[]=[]){const byId=new Map(items.map(item=>[item.id,item]));if(byId.size!==items.length||items.length!==c.definition.acceptance.length)throw new CommandError(422,'VALIDATION_FAILED',{field:'acceptance_results'});for(const ac of c.definition.acceptance){const item=byId.get(ac.id);if(!item||!item.evidence.trim()||item.evidence.length>200000||ac.required&&item.status!=='pass'&&!waivedIds.includes(ac.id))throw new CommandError(422,'VALIDATION_FAILED',{field:'acceptance_results'});}for(const ac of c.definition.acceptance){if(ac.required&&ac.verification==='human'&&!waivedIds.includes(ac.id)){const approved=assessmentFor(store,c.id).criteria.some(i=>i.id===ac.id&&i.status==='pass'&&i.verification_source==='owner_confirmed');if(!approved)throw new CommandError(409,'HUMAN_REVIEW_REQUIRED');}}}
 function result(c:Card,content:ReturnType<typeof context.assertCurrent>,e:ReturnType<typeof execution.currentExecution>['record'],r:Result){if(!r.handoff_summary.trim()||r.handoff_summary.length>200000||r.body!==undefined&&Buffer.byteLength(r.body)>200000||r.artifact_refs.some(a=>!a.uri.trim()||a.uri.length>20000)||r.tests.some(t=>!t.command.trim()||!t.evidence.trim()))throw new CommandError(422,'VALIDATION_FAILED',{field:'result'});if(c.type==='general'){if(!r.body?.trim()&&!r.artifact_refs.length)throw new CommandError(422,'VALIDATION_FAILED',{field:'result.body'});}else if(!content.repository||r.repository_id!==content.repository.id||r.repository_id!==e.workspace_report.repository_id||!r.base_commit||r.base_commit!==e.workspace_report.base_commit||!r.result_commit||!r.changed_paths?.length||r.changed_paths.some(p=>!p.trim()||/^(?:[a-zA-Z]:|[/\\])/.test(p)||p.split(/[/\\]/).includes('..'))||!r.tests.length)throw new CommandError(422,'VALIDATION_FAILED',{field:'result'});}
 function integrationConfirmed(ticketId:string,executionId:string,resultCommit:string|undefined,repository:ReturnType<typeof context.assertCurrent>['repository']){if(!repository||!resultCommit)return false;let confirmed=false;for(const row of db.prepare('SELECT record FROM confirmations WHERE ticket_id=? AND execution_id=? ORDER BY rowid').all(ticketId,executionId)){const data=JSON.parse(String(row.record));if(data.dimension==='integration'&&data.result_commit===resultCommit&&data.repository_id===repository.id&&data.repository_configuration_revision===repository.configuration_revision&&data.integration_branch===repository.integration_branch)confirmed=data.state==='confirmed_merged';}return confirmed;}
 function completeRecord(id:string){const row=db.prepare('SELECT record,sha256 FROM completions WHERE id=?').get(id);if(!row)throw new CommandError(404,'NOT_FOUND');const data=JSON.parse(String(row.record));h.cardById(data.ticket_id);if(contentHash(data)!==row.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');return completionView(store,data);}
 function closureRecord(id:string){const row=db.prepare('SELECT record,sha256 FROM parent_closures WHERE id=?').get(id);if(!row)throw new CommandError(404,'NOT_FOUND');const data=JSON.parse(String(row.record)),c=h.cardById(data.ticket_id);if(contentHash(data)!==row.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');const current=db.prepare('SELECT current_closure_id FROM tickets WHERE id=?').get(c.id);const valid=c.state==='done'&&c.closure_valid&&current?.current_closure_id===id;return {...data,valid,etag:`"closure-${id}-${valid?'valid':'invalid'}"`};}
 function preview(c:Card,all=h.cards(c.project_id)){
  const tree=h.nodes(c.project_id),children=new Map<string,Card[]>();
  for(const item of all.values()){
   if(!item.parent_ticket_id)continue;
   const siblings=children.get(item.parent_ticket_id)??[];
   siblings.push(item);
   children.set(item.parent_ticket_id,siblings);
  }
  if(!children.has(c.id))throw new CommandError(409,'PARENT_NOT_EXECUTABLE');
  const desc:Card[]=[],queue=[c.id],seen=new Set<string>();
  for(let i=0;i<queue.length;i++){
   const id=queue[i]!;
   if(seen.has(id))throw new CommandError(409,'DEPENDENCY_CYCLE');
   seen.add(id);
   for(const child of children.get(id)??[]){desc.push(child);queue.push(child.id);}
  }
  const blockers:Blocker[]=[],leafResults:{ticket_id:string;completion_id:string|null;closure_id:string|null;context_sha256:string|null}[]=[];
  function effective(card:Card){if(!h.visibleCard(card,all,tree))return false;let cursor:Card|undefined=card;while(cursor){if(cursor.state==='cancelled')return false;if(cursor.id===c.id)return true;cursor=cursor.parent_ticket_id?all.get(cursor.parent_ticket_id):undefined;}return false;}
  const visible=desc.filter(effective),leaves=visible.filter(card=>!children.has(card.id));if(!leaves.length)blockers.push({ticket_id:c.id,reason:'NO_EFFECTIVE_LEAVES'});
  const active=new Set(db.prepare(`SELECT DISTINCT e.ticket_id FROM executions e
   JOIN tickets t ON t.id=e.ticket_id WHERE t.project_id=? AND e.state='active'`).all(c.project_id).map(row=>row.ticket_id));
  for(const item of visible)if(item.state!=='done'&&active.has(item.id))blockers.push({ticket_id:item.id,reason:'ACTIVE_EXECUTION'});
  for(const item of visible){
   if(!children.has(item.id))continue;
   if(item.state!=='done'||!item.closure_valid)blockers.push({ticket_id:item.id,reason:'CHILD_CLOSURE_REQUIRED'});
   else try{
    const accepted=acceptedResult(store,item.id);
    closureContext(store,item,accepted.snapshot_id,context.current(item));
   }catch(error){if(!(error instanceof CommandError))throw error;blockers.push({ticket_id:item.id,reason:reasonFor(error)});}
  }
  for(const leaf of leaves){
   let completion_id:string|null=null,closure_id:string|null=null,context_sha256:string|null=null;
   try{
    const accepted=acceptedResult(store,leaf.id);
    const current=context.current(leaf);
    if(leaf.type==='code'){
     let merge=false;
     for(let cursor:Card|undefined=leaf;cursor;cursor=cursor.parent_ticket_id?all.get(cursor.parent_ticket_id):undefined){
      merge ||= cursor.completion_gate==='merged';
      if(cursor.id===c.id)break;
     }
     const latest=db.prepare("SELECT action FROM hierarchy_events WHERE object_id=? AND action IN ('integration.verified','integration.revoked') ORDER BY sequence DESC LIMIT 1").get(leaf.id);
     const evidence=deliveryEvidence(store,accepted.record);
     if(latest?.action==='integration.revoked'||evidence.revoked||evidence.view.review_state==='rejected')
      blockers.push({ticket_id:leaf.id,reason:'REVIEW_REQUIRED'});
     else if(merge&&!evidence.verified)
      blockers.push({ticket_id:leaf.id,reason:'MERGE_CONFIRMATION_REQUIRED'});
    }
    if(accepted.kind==='completion')completion_id=accepted.id;else closure_id=accepted.id;
    closureContext(store,leaf,accepted.snapshot_id,current);
    context_sha256=current.hash;
   }catch(error){if(!(error instanceof CommandError))throw error;blockers.push({ticket_id:leaf.id,reason:reasonFor(error)});}
   leafResults.push({ticket_id:leaf.id,completion_id,closure_id,context_sha256});
  }
  if(c.type!=='code'&&c.completion_gate==='merged'&&!leaves.some(leaf=>leaf.type==='code'))blockers.push({ticket_id:c.id,reason:'MERGE_CONFIRMATION_REQUIRED'});
  const pointers=new Map(db.prepare('SELECT id,current_completion_id,current_closure_id,active_execution_id FROM tickets WHERE project_id=?')
   .all(c.project_id).map(row=>[row.id,row]));
  const structure=desc.sort((a,b)=>a.id.localeCompare(b.id)).map(item=>{const row=pointers.get(item.id)!;return {id:item.id,parent_ticket_id:item.parent_ticket_id,node_id:item.node_id,state:item.state,archived:item.archived,task_version:item.task_version,completion_id:row.current_completion_id,closure_id:row.current_closure_id,active_execution_id:row.active_execution_id};});const parentContext=context.current(c);return {ticket_id:c.id,etag:c.etag,eligible:!blockers.length,descendant_signature:contentHash({parent_task_version:c.task_version,parent_context:parentContext.hash,structure,leaves:leafResults.sort((a,b)=>a.ticket_id.localeCompare(b.ticket_id))}),effective_leaves:leaves.length,blockers:primaryBlockers(blockers)};
 }
 app.get<{Params:{id:string}}>('/tickets/:id/completions',{schema:{params,querystring:pageQuery,response:{200:{$ref:'AcceptedCompletionListResponse#'}}}},async(request,reply)=>{try{h.cardById(request.params.id);const items=db.prepare("SELECT c.id,coalesce(d.revision,0) delivery_revision,p.repository_revision,CASE WHEN json_extract(t.record,'$.state')='done' AND t.current_completion_id=c.id AND t.active_execution_id IS NULL THEN 1 ELSE 0 END current_flag FROM completions c JOIN tickets t ON t.id=c.ticket_id JOIN projects p ON p.id=t.project_id LEFT JOIN delivery_revisions d ON d.execution_id=c.execution_id WHERE c.ticket_id=? ORDER BY c.rowid").all(request.params.id).map(row=>({id:String(row.id),etag:`"completion-${row.id}-delivery-${row.delivery_revision}-repo-${row.repository_revision}-current-${row.current_flag}"`}));const page=stablePage(store,clock,request,'completions:'+request.params.id,items);return {...page,data:page.data.map(item=>completeRecord(item.id))};}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message,error.details);throw error;}});
 app.get<{Params:{id:string}}>('/tickets/:id/closures',{schema:{params,querystring:pageQuery,response:{200:{$ref:'ClosureListResponse#'}}}},async(request,reply)=>{try{const card=h.cardById(request.params.id),pointer=db.prepare('SELECT current_closure_id FROM tickets WHERE id=?').get(card.id);const items=db.prepare('SELECT id FROM parent_closures WHERE ticket_id=? ORDER BY rowid').all(request.params.id).map(row=>({id:String(row.id),etag:`"closure-${row.id}-${card.state==='done'&&card.closure_valid&&pointer?.current_closure_id===row.id?'valid':'invalid'}"`}));const page=stablePage(store,clock,request,'closures:'+request.params.id,items);return {...page,data:page.data.map(item=>closureRecord(item.id))};}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message,error.details);throw error;}});
 app.get<{Params:{id:string}}>('/tickets/:id/closure-preview',{schema:{params,response:{200:{$ref:'ClosurePreviewResponse#'}}}},async(request,reply)=>{db.exec('BEGIN IMMEDIATE');try{checkAuthority(request);const data=preview(h.cardById(request.params.id));db.exec('COMMIT');return {data,meta:{request_id:request.id}};}catch(error){db.exec('ROLLBACK');if(error instanceof CommandError)return reject(reply,error.status,error.message,error.details);throw error;}});
 function finalizeExecution(request:FastifyRequest,executionId:string,input:CompletionInput,waivedIds:readonly string[]=[],trustedCandidate=false){
  const row=db.prepare('SELECT ticket_id FROM executions WHERE id=?').get(executionId);if(!row)throw new CommandError(404,'NOT_FOUND');const c=h.cardById(String(row.ticket_id));if(!trustedCandidate)match(request,c.etag);const current=execution.currentExecution(c,executionId),e=current.record;if(e.id!==executionId||e.state!=='active')throw new CommandError(409,'EXECUTION_ENDED');execution.guard(c,input.expected_assignment_epoch);execution.assigned(request,c,true,trustedCandidate?undefined:executionId);if([...h.cards(c.project_id).values()].some(child=>child.parent_ticket_id===c.id))throw new CommandError(409,'PARENT_NOT_EXECUTABLE');if(c.state!=='in_progress')throw new CommandError(409,'VALIDATION_FAILED');const content=context.assertCurrent(c,input.snapshot_id);if(!db.prepare('SELECT snapshot_id FROM execution_acks WHERE execution_id=? AND snapshot_id=?').get(e.id,input.snapshot_id))throw new CommandError(409,'CONTEXT_STALE');execution.toolGate({...c,session_id:current.sessionId});if(!input.summary.trim()||input.summary.length>200000)throw new CommandError(422,'VALIDATION_FAILED');criteria(c,input.acceptance_results,waivedIds);if(agentActor(request)||trustedCandidate)assertOwnerAcceptance(store,c,c.definition.acceptance.filter(ac=>ac.required&&ac.verification==='human'&&!waivedIds.includes(ac.id)).map(ac=>ac.id),contentHash({execution_id:e.id,result:input.result}));result(c,content,e,input.result);
  const confirmed=c.type==='code'?(c.completion_gate==='merged'&&verifiedIntegration(store,c,e.id,input.result.result_commit,content.repository)):integrationConfirmed(c.id,e.id,input.result.result_commit,content.repository);if(c.completion_gate==='merged'&&!confirmed)throw new CommandError(409,'MERGE_CONFIRMATION_REQUIRED');
  const id=randomUUID(),actor=agentActor(request),data={id,etag:`"completion-${id}"`,ticket_id:c.id,execution_id:e.id,snapshot_id:input.snapshot_id,assignment_epoch:c.assignment_epoch,task_version:c.task_version,summary:input.summary,acceptance_results:input.acceptance_results,result:input.result,source:actor?'session_reported':'owner_confirmed',actor_id:auditIdentity(store).actor_id,session_id:actor?.sessionId??null,created_at:now(),review_state:input.review_requested?'pending':'not_requested',integration_state:confirmed?'confirmed_merged':c.type==='code'?'not_merged':'not_applicable',deployment_state:c.type==='code'?'not_deployed':'not_applicable'};db.prepare('INSERT INTO completions VALUES (?,?,?,?,?)').run(id,c.id,e.id,contentHash(data),JSON.stringify(data));e.state='completed';e.ended_at=now();e.etag=`"execution-${e.id}-v${Number(/-v(\d+)"$/.exec(e.etag)?.[1]??1)+1}"`;execution.saveExecution(e);db.prepare('DELETE FROM workspace_claims WHERE execution_id=?').run(e.id);db.prepare('UPDATE tickets SET active_execution_id=NULL,current_completion_id=?,current_closure_id=NULL WHERE id=?').run(id,c.id);c.state='done';c.board_column='done';c.attention={kind:'none',summary:''};c.row_version++;h.save(c);h.invalidate(c.parent_ticket_id,h.cards(c.project_id));h.audit(c.project_id,c.id,'execution.completed',{execution_id:e.id,completion_id:id,snapshot_id:input.snapshot_id});onCompleted?.(request,c.id);return {etag:c.etag,ticket:c,execution:e,completion_id:id};
 }
 app.post<{Params:{id:string};Body:CompletionInput}>('/executions/:id/complete',{schema:{params,body:{$ref:'CompleteRequest#'},response:{200:{$ref:'ExecutionResultResponse#'}}}},async(request,reply)=>command(store,request,reply,200,()=>finalizeExecution(request,request.params.id,request.body)));
 function finalizeClosure(request:FastifyRequest,ticketId:string,input:ClosureInput,waivedIds:readonly string[]=[],trustedCandidate=false){
  const c=h.cardById(ticketId);if(!trustedCandidate)match(request,c.etag);execution.guard(c,c.assignment_epoch);if(['backlog','cancelled','blocked'].includes(c.state)||!trustedCandidate&&c.state==='in_progress')throw new CommandError(409,'VALIDATION_FAILED');const actor=agentActor(request);if(actor&&actor.sessionId!==input.session_id)throw new CommandError(403,'FORBIDDEN');if(input.session_id&&!db.prepare('SELECT id FROM collaboration_sessions WHERE id=? AND project_id=? AND active=1').get(input.session_id,c.project_id))throw new CommandError(404,'NOT_FOUND');if(!input.summary.trim()||input.summary.length>200000)throw new CommandError(422,'VALIDATION_FAILED');context.assertCurrent(c,input.snapshot_id);execution.toolGate({...c,session_id:input.session_id});criteria(c,input.acceptance_results,waivedIds);if(c.type==='code'&&c.completion_gate==='merged'&&!verifiedIntegration(store,c,null,undefined,context.current(c).value.repository))throw new CommandError(409,'MERGE_CONFIRMATION_REQUIRED');if(agentActor(request)||trustedCandidate)assertOwnerAcceptance(store,c,c.definition.acceptance.filter(ac=>ac.required).map(ac=>ac.id),evidenceSignature(store,c),'PARENT_USER_ACCEPTANCE_REQUIRED');const check=preview(c);if(check.descendant_signature!==input.expected_descendant_signature)throw new CommandError(409,'ANCESTOR_CLOSURE_STALE');if(!check.eligible)throw new CommandError(409,'DEPENDENCY_NOT_DONE',{related_ids:check.blockers.map(b=>b.ticket_id)});
  const id=randomUUID(),data={id,etag:`"closure-${id}"`,ticket_id:c.id,snapshot_id:input.snapshot_id,descendant_signature:check.descendant_signature,valid:true,summary:input.summary,acceptance_results:input.acceptance_results,source:actor?'session_reported':'owner_confirmed',actor_id:auditIdentity(store).actor_id,session_id:actor?.sessionId??null,created_at:now()};db.prepare('INSERT INTO parent_closures VALUES (?,?,?,?)').run(id,c.id,contentHash(data),JSON.stringify(data));db.prepare('UPDATE tickets SET current_closure_id=?,current_completion_id=NULL WHERE id=?').run(id,c.id);c.state='done';c.board_column='done';c.closure_valid=true;c.attention={kind:'none',summary:''};c.row_version++;h.save(c);h.invalidate(c.parent_ticket_id,h.cards(c.project_id));h.audit(c.project_id,c.id,'parent.closed',{closure_id:id,descendant_signature:check.descendant_signature});onCompleted?.(request,c.id);return data;
 }
 app.post<{Params:{id:string};Body:ClosureInput}>('/tickets/:id/closure',{schema:{params,body:{$ref:'ClosureRequest#'},response:{201:{$ref:'ClosureResponse#'}}}},async(request,reply)=>command(store,request,reply,201,()=>finalizeClosure(request,request.params.id,request.body)));
 return {preview,completeRecord,closureRecord,finalizeExecution,finalizeClosure,setOnCompleted(listener:(request:FastifyRequest,ticketId:string)=>void){onCompleted=listener;}};
}
