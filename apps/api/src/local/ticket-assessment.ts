import {contentHash} from './canonical.ts';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Store} from './store.ts';
import type {Card,registerHierarchy} from './hierarchy.ts';
import type {registerContext} from './context.ts';
import type {registerExecutions} from './executions.ts';
import type {registerCompletions,Result,Criterion} from './completions.ts';
import {command,CommandError,match,reject} from './commands.ts';
import {agentActor} from './agents.ts';
import {ticketSessions} from './ticket-sessions.ts';

export type CriterionReport={criterion_id:string;status:'pass'|'fail';evidence:string};
type Candidate={execution_id:string;summary:string;result:Result};
type Fact={task_version:number;criteria?:CriterionReport[];criterion_ids?:string[];reason?:string;verification_source?:string;session_id?:string|null;created_at:string;candidate?:Candidate;snapshot_id?:string;code?:string;evidence_signature?:string};
const params={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',format:'uuid'}}};
const uuid={type:'string',format:'uuid'};
const text=(maxLength=20000)=>({type:'string',minLength:1,maxLength});
const version={type:'integer',minimum:1};
const criterion={type:'object',additionalProperties:false,required:['criterion_id','status','evidence'],properties:{criterion_id:text(200),status:{enum:['pass','fail']},evidence:text()}};
export const assessmentRequestSchemas={
 report:{type:'object',additionalProperties:false,required:['session_id','task_version','snapshot_id','criteria'],properties:{session_id:{type:['string','null'],format:'uuid'},task_version:version,snapshot_id:uuid,criteria:{type:'array',maxItems:200,items:criterion},expected_evidence_signature:{type:'string',pattern:'^[a-f0-9]{64}$'},completion_candidate:{type:'object',additionalProperties:false,required:['execution_id','summary','result'],properties:{execution_id:uuid,summary:text(),result:{$ref:'Result#'}}}}},
 waiver:{type:'object',additionalProperties:false,required:['task_version','criterion_ids','reason'],properties:{task_version:version,criterion_ids:{type:'array',minItems:1,maxItems:200,uniqueItems:true,items:text(200)},reason:text()}},
 close:{type:'object',additionalProperties:false,required:['task_version','reason'],properties:{task_version:version,reason:text()}}
};
const candidateSchema=assessmentRequestSchemas.report.properties.completion_candidate;
export const assessmentSchema={type:'object',additionalProperties:false,required:['id','etag','ticket_id','task_version','required','passed','waived','percent','criteria','remaining_gates','disposition','user_close'],properties:{
 evidence_signature:{type:'string',pattern:'^[a-f0-9]{64}$'},completion_candidate:{anyOf:[candidateSchema,{type:'null'}]},id:uuid,etag:text(256),ticket_id:uuid,task_version:version,required:{type:'integer',minimum:0},passed:{type:'integer',minimum:0},waived:{type:'integer',minimum:0},percent:{type:['integer','null'],minimum:0,maximum:100},
 criteria:{type:'array',maxItems:200,items:{type:'object',additionalProperties:false,required:['id','text','required','status','evidence','session_id','observed_at','verification_source','waiver'],properties:{id:text(200),text:text(200000),required:{type:'boolean'},verification:{enum:['agent','human']},status:{enum:['unverified','pass','fail','awaiting_human','waived']},evidence:{type:['string','null'],maxLength:200000},session_id:{type:['string','null'],format:'uuid'},observed_at:{type:['string','null'],format:'date-time'},verification_source:{enum:['session_reported','owner_confirmed',null]},waiver:{type:['object','null'],additionalProperties:false,required:['reason','created_at'],properties:{reason:text(),created_at:{type:'string',format:'date-time'}}}}}},
 child_blockers:{type:'array',items:{type:'object',additionalProperties:false,required:['ticket_id','key','state','reason','explanation','action'],
  properties:{ticket_id:uuid,key:text(),state:text(),reason:text(),explanation:text(),action:text()}}},
 remaining_gates:{type:'array',items:{type:'string'}},disposition:{enum:['active','completed','completed_with_waivers','user_closed','cancelled']},user_close:{type:['object','null'],additionalProperties:false,required:['reason','created_at'],properties:{reason:text(),created_at:{type:'string',format:'date-time'}}}
}};
export const assessmentResponseSchema={type:'object',additionalProperties:false,required:['data','meta'],properties:{data:assessmentSchema,meta:{$ref:'Meta#'}}};
function facts(store:Store,ticketId:string){return store.db.prepare("SELECT sequence,action,payload FROM hierarchy_events WHERE object_id=? AND action GLOB 'assessment.*' ORDER BY sequence").all(ticketId).map(row=>({sequence:Number(row.sequence),action:String(row.action),fact:JSON.parse(String(row.payload)) as Fact}));}
export function evidenceSignature(store:Store,c:Card){
 const descendants=store.db.prepare(`WITH RECURSIVE children(id) AS (SELECT id FROM tickets WHERE parent_ticket_id=? UNION SELECT t.id FROM tickets t JOIN children d ON t.parent_ticket_id=d.id) SELECT t.id,t.current_completion_id,t.current_closure_id,json_extract(t.record,'$.task_version') task_version,json_extract(t.record,'$.state') state FROM tickets t JOIN children d ON d.id=t.id ORDER BY t.id`).all(c.id);
 if(descendants.length)return contentHash({descendants});
 const candidate=facts(store,c.id).filter(e=>e.fact.task_version===c.task_version&&e.fact.candidate).at(-1)?.fact.candidate;
 return contentHash(candidate?{execution_id:candidate.execution_id,result:candidate.result}:null);
}
export function assertOwnerAcceptance(store:Store,c:Card,ids:string[],signature:string,code='HUMAN_REVIEW_REQUIRED'){
 let ownerFact=false;const accepted=new Set<string>();for(const event of facts(store,c.id)){if(event.action!=='assessment.reported'||event.fact.task_version!==c.task_version||event.fact.verification_source!=='owner_confirmed'||event.fact.evidence_signature!==signature)continue;ownerFact=true;for(const item of event.fact.criteria??[])if(item.status==='pass')accepted.add(item.criterion_id);else accepted.delete(item.criterion_id);}
 if((code==='PARENT_USER_ACCEPTANCE_REQUIRED'&&!ownerFact)||ids.some(id=>!accepted.has(id)))throw new CommandError(409,code);
}
export function assessmentFor(store:Store,ticketId:string){
 const row=store.db.prepare('SELECT record FROM tickets WHERE id=?').get(ticketId);if(!row)throw new CommandError(404,'NOT_FOUND');const c=JSON.parse(String(row.record)) as Card;
 const events=facts(store,ticketId).filter(e=>e.fact.task_version===c.task_version),latest=new Map<string,CriterionReport&{verification_source:string;session_id:string|null;observed_at:string;evidence_signature?:string|undefined}>(),waivers=new Map<string,Fact>();
 for(const e of events){if(e.action==='assessment.reported')for(const item of e.fact.criteria??[])latest.set(item.criterion_id,{...item,verification_source:e.fact.verification_source??'session_reported',session_id:e.fact.session_id??null,observed_at:e.fact.created_at,evidence_signature:e.fact.evidence_signature});if(e.action==='assessment.waived')for(const id of e.fact.criterion_ids??[])waivers.set(id,e.fact);}
 if(c.state==='done'){
  const pointers=store.db.prepare('SELECT current_completion_id,current_closure_id FROM tickets WHERE id=?').get(c.id)!;
  const completion=pointers.current_completion_id?store.db.prepare('SELECT record,sha256 FROM completions WHERE id=? AND ticket_id=?').get(String(pointers.current_completion_id),c.id):pointers.current_closure_id&&c.closure_valid?store.db.prepare('SELECT record,sha256 FROM parent_closures WHERE id=? AND ticket_id=?').get(String(pointers.current_closure_id),c.id):null;
  if(completion){const accepted=JSON.parse(String(completion.record));if(contentHash(accepted)!==completion.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');const snapshot=store.db.prepare('SELECT content FROM context_snapshots WHERE id=? AND ticket_id=?').get(accepted.snapshot_id,c.id);const taskVersion=accepted.task_version??(snapshot?JSON.parse(String(snapshot.content)).ticket.task_version:null);if(taskVersion===c.task_version)for(const item of accepted.acceptance_results??[])if(!latest.has(item.id)&&['pass','fail'].includes(item.status))latest.set(item.id,{criterion_id:item.id,status:item.status,evidence:item.evidence,verification_source:accepted.source,session_id:accepted.session_id??null,observed_at:accepted.created_at});}
 }
 const signature=evidenceSignature(store,c);
 const criteria=c.definition.acceptance.map(ac=>{const report=latest.get(ac.id),waiver=waivers.get(ac.id);let status='unverified';if(report)status=report.status==='pass'&&ac.verification==='human'&&(report.verification_source!=='owner_confirmed'||report.evidence_signature!==signature)?'awaiting_human':report.status;if(waiver&&status!=='pass')status='waived';return {...ac,status,evidence:report?.evidence??null,session_id:report?.session_id??null,observed_at:report?.observed_at??null,verification_source:report?.verification_source??null,waiver:waiver?{reason:waiver.reason,created_at:waiver.created_at}:null};});
 const required=criteria.filter(i=>i.required),passed=required.filter(i=>i.status==='pass').length,waived=required.filter(i=>i.status==='waived').length,closed=events.filter(e=>e.action==='assessment.user_closed').at(-1);
 const pending=events.filter(e=>e.action==='assessment.pending').at(-1)?.fact.code;
 const candidate=events.filter(e=>e.fact.candidate).at(-1)?.fact.candidate??null;return {evidence_signature:signature,completion_candidate:candidate,id:c.id,etag:'"assessment-'+c.id+'-'+c.task_version+'-'+(events.at(-1)?.sequence??0)+'"',ticket_id:c.id,task_version:c.task_version,required:required.length,passed,waived,percent:required.length?Math.floor(passed*100/required.length):null,criteria,remaining_gates:c.state==='done'?[]:[...(required.filter(i=>!['pass','waived'].includes(i.status)).map(i=>i.id)),...(pending?[pending]:[])],disposition:c.state==='cancelled'&&closed?'user_closed':c.state==='done'?(waived?'completed_with_waivers':'completed'):c.state==='cancelled'?'cancelled':'active',user_close:c.state==='cancelled'&&closed?{reason:closed.fact.reason,created_at:closed.fact.created_at}:null};
}
export function registerTicketAssessment(app:FastifyInstance,store:Store,clock:()=>number,h:ReturnType<typeof registerHierarchy>,context:ReturnType<typeof registerContext>,execution:ReturnType<typeof registerExecutions>,completions:ReturnType<typeof registerCompletions>){
 const {db}=store,now=()=>new Date(clock()).toISOString();
 // The CLI prints this response directly. Recompute pending child gates
 // from the same preview used by finalizeClosure, never from a stale event.
 function assessment(id:string){
  const view=assessmentFor(store,id),parent=h.cardById(id);
  if(['done','cancelled'].includes(parent.state)||!db.prepare('SELECT 1 FROM tickets WHERE parent_ticket_id=? LIMIT 1').get(id))return view;
  const messages:Record<string,[string,string]>={
   ACTIVE_EXECUTION:['Execution still active','Finish or stop the active execution'],
   CHILD_CLOSURE_REQUIRED:['Child parent lacks a valid closure','Review its children and confirm current results'],
   DEPENDENCY_NOT_DONE:['Child or dependency is incomplete','Finish the outstanding work and check dependencies'],
   CONTEXT_STALE:['Requirements or accepted dependency changed','Compare the accepted snapshot and revalidate the changed result'],
   MERGE_CONFIRMATION_REQUIRED:['Required integration is missing','Verify the current commit on the applicable target'],
   REVIEW_REQUIRED:['Result rejected or integration revoked','Review and restore current evidence'],
   NO_EFFECTIVE_LEAVES:['No effective children','Check cancelled and archived branches'],
   CHECKSUM_MISMATCH:['Evidence integrity check failed','Recover the original verified evidence']
  };
  let blockers;
  try{blockers=completions.preview(parent).blockers;}
  catch(e){if(!(e instanceof CommandError))throw e;blockers=[{ticket_id:id,reason:e.message}];}
  const children=h.cards(parent.project_id);
  const child_blockers=blockers.map(({ticket_id,reason})=>{
   const t=children.get(ticket_id)!;
   const [explanation,action]=messages[reason]??['Accepted evidence unavailable','Check the child history and current result'];
   return {ticket_id,key:t.key,state:t.state,reason,explanation,action};
  });
  const gates=view.remaining_gates.filter(g=>g!=='CHILDREN_NOT_COMPLETE');
  if(child_blockers.length)gates.push('CHILDREN_NOT_COMPLETE');
  else {
   try{assertOwnerAcceptance(store,parent,view.criteria.filter(i=>i.required).map(i=>i.id),view.evidence_signature,'PARENT_USER_ACCEPTANCE_REQUIRED');}
   catch(e){if(!(e instanceof CommandError))throw e;if(!gates.includes(e.message))gates.push(e.message);}
  }
  return {...view,remaining_gates:gates,child_blockers};
 }
 function current(request:FastifyRequest,id:string,taskVersion:number){const c=h.cardById(id);match(request,c.etag);execution.guard(c,c.assignment_epoch);if(c.task_version!==taskVersion)throw new CommandError(409,'CONTEXT_STALE');if(['done','cancelled'].includes(c.state))throw new CommandError(409,'TICKET_CLOSED');return c;}
 function reassessAncestors(request:FastifyRequest,c:Card){let parent=c.parent_ticket_id;const seen=new Set<string>();while(parent&&!seen.has(parent)){seen.add(parent);const p=h.cardById(parent);if(['todo','in_progress'].includes(p.state)){try{tryComplete(request,p);}catch(error){if(error instanceof CommandError){h.audit(p.project_id,p.id,'assessment.pending',{task_version:p.task_version,code:error.message,created_at:now()});}else throw error;}}parent=p.parent_ticket_id;}}
 function tryComplete(request:FastifyRequest,c:Card){
  const view=assessmentFor(store,c.id);if(!view.required||view.passed+view.waived!==view.required)return;
  if([...h.cards(c.project_id).values()].some(child=>child.parent_ticket_id===c.id)){
   const signature=evidenceSignature(store,c),ownerFacts=facts(store,c.id).filter(e=>e.action==='assessment.reported'&&e.fact.task_version===c.task_version&&e.fact.verification_source==='owner_confirmed'&&e.fact.evidence_signature===signature);
   const explicitlyAccepted=new Set<string>();for(const event of ownerFacts)for(const item of event.fact.criteria??[])if(item.status==='pass')explicitlyAccepted.add(item.criterion_id);else explicitlyAccepted.delete(item.criterion_id);
   if(!view.criteria.filter(i=>i.required).every(i=>explicitlyAccepted.has(i.id))){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:'PARENT_USER_ACCEPTANCE_REQUIRED',created_at:now()});return;}
   if(agentActor(request)&&!agentActor(request)!.scopes?.includes('execution:complete')){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:'COMPLETION_AUTHORIZATION_REQUIRED',created_at:now()});return;}
   const check=completions.preview(c),waivedIds=view.criteria.filter(i=>i.status==='waived').map(i=>i.id);if(!check.eligible){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:'CHILDREN_NOT_COMPLETE',created_at:now()});return;}
   const snapshot=context.current(c);const row=db.prepare('SELECT id FROM context_snapshots WHERE ticket_id=? AND sha256=? ORDER BY rowid DESC LIMIT 1').get(c.id,snapshot.hash);if(!row){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:'CONTEXT_REQUIRED',created_at:now()});return;}
   try{completions.finalizeClosure(request,c.id,{snapshot_id:String(row.id),expected_descendant_signature:check.descendant_signature,summary:'All recorded parent acceptance conditions and effective child results verified',acceptance_results:view.criteria.map(i=>({id:i.id,status:i.status==='pass'?'pass':'not_run',evidence:i.status==='waived'?'User waived: '+i.waiver?.reason:i.evidence??'Not verified'})),session_id:agentActor(request)?.sessionId??null},waivedIds,true);}catch(error){if(error instanceof CommandError&&[403,409,422].includes(error.status)){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:error.message,created_at:now()});return;}throw error;}return;
  }
  const saved=facts(store,c.id).filter(e=>e.fact.task_version===c.task_version&&e.fact.candidate).at(-1)?.fact;
  if(!saved?.candidate){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:'COMPLETION_RESULT_REQUIRED',created_at:now()});return;}
  const candidate=saved.candidate,row=db.prepare('SELECT session_id,record FROM executions WHERE id=? AND ticket_id=?').get(candidate.execution_id,c.id);if(!row)throw new CommandError(404,'NOT_FOUND');const e=JSON.parse(String(row.record));
  const waivedIds=view.criteria.filter(i=>i.status==='waived').map(i=>i.id),items:Criterion[]=view.criteria.map(i=>({id:i.id,status:i.status==='pass'?'pass':i.status==='waived'?'not_run':'fail',evidence:i.status==='waived'?'User waived: '+i.waiver?.reason:i.evidence??'Not verified'}));
  try{completions.finalizeExecution(request,e.id,{expected_assignment_epoch:e.assignment_epoch,snapshot_id:saved.snapshot_id!,summary:candidate.summary,acceptance_results:items,result:candidate.result},waivedIds,true);}catch(error){if(error instanceof CommandError&&[409,422,403].includes(error.status)){h.audit(c.project_id,c.id,'assessment.pending',{task_version:c.task_version,code:error.message,created_at:now()});return;}throw error;}
 }
 app.get<{Params:{id:string}}>('/tickets/:id/assessment',{schema:{params,response:{200:assessmentResponseSchema}}},async(request,reply)=>{try{return {data:assessment(request.params.id),meta:{request_id:request.id}};}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message);throw error;}});
 app.post<{Params:{id:string};Body:{session_id:string|null;task_version:number;snapshot_id:string;criteria:CriterionReport[];expected_evidence_signature?:string;completion_candidate?:Candidate}}>('/tickets/:id/assessment-reports',{schema:{params,body:assessmentRequestSchemas.report,response:{201:assessmentResponseSchema}}},async(request,reply)=>command(store,request,reply,201,()=>{
  const input=request.body,c=current(request,request.params.id,input.task_version),actor=agentActor(request);if(actor&&input.session_id!==actor.sessionId)throw new CommandError(403,'FORBIDDEN');if(input.session_id)ticketSessions(store).assertParticipant(c.id,input.session_id);context.assertCurrent(c,input.snapshot_id);if(input.expected_evidence_signature&&input.expected_evidence_signature!==evidenceSignature(store,c))throw new CommandError(409,'EVIDENCE_CHANGED');
  if(new Set(input.criteria.map(i=>i.criterion_id)).size!==input.criteria.length||input.criteria.some(i=>!i.evidence.trim()||!c.definition.acceptance.some(ac=>ac.id===i.criterion_id)))throw new CommandError(422,'VALIDATION_FAILED');
  if(input.completion_candidate){const e=db.prepare('SELECT record,session_id FROM executions WHERE id=? AND ticket_id=?').get(input.completion_candidate.execution_id,c.id);if(!e)throw new CommandError(404,'NOT_FOUND');if(actor&&e.session_id!==actor.sessionId)throw new CommandError(403,'FORBIDDEN');if(JSON.parse(String(e.record)).state!=='active')throw new CommandError(409,'EXECUTION_ENDED');if(!db.prepare('SELECT 1 FROM execution_acks WHERE execution_id=? AND snapshot_id=?').get(input.completion_candidate.execution_id,input.snapshot_id))throw new CommandError(409,'CONTEXT_STALE');}
  h.audit(c.project_id,c.id,'assessment.reported',{task_version:c.task_version,criteria:input.criteria,verification_source:actor?'session_reported':'owner_confirmed',evidence_signature:input.completion_candidate?contentHash({execution_id:input.completion_candidate.execution_id,result:input.completion_candidate.result}):evidenceSignature(store,c),created_at:now(),snapshot_id:input.snapshot_id,...(input.completion_candidate?{candidate:input.completion_candidate}:{})});tryComplete(request,c);reassessAncestors(request,c);return assessment(c.id);
 }));
 app.post<{Params:{id:string};Body:{task_version:number;criterion_ids:string[];reason:string}}>('/tickets/:id/acceptance-waivers',{schema:{params,body:assessmentRequestSchemas.waiver,response:{200:assessmentResponseSchema}}},async(request,reply)=>command(store,request,reply,200,()=>{
  if(agentActor(request))throw new CommandError(403,'FORBIDDEN');const input=request.body,c=current(request,request.params.id,input.task_version);if(!input.reason.trim()||input.criterion_ids.some(id=>!c.definition.acceptance.some(ac=>ac.id===id)))throw new CommandError(422,'VALIDATION_FAILED');h.audit(c.project_id,c.id,'assessment.waived',{task_version:c.task_version,criterion_ids:input.criterion_ids,reason:input.reason,verification_source:'owner_confirmed',created_at:now()});tryComplete(request,c);reassessAncestors(request,c);return assessment(c.id);
 }));
 app.post<{Params:{id:string};Body:{task_version:number;reason:string}}>('/tickets/:id/user-close',{schema:{params,body:assessmentRequestSchemas.close,response:{200:assessmentResponseSchema}}},async(request,reply)=>command(store,request,reply,200,()=>{
  if(agentActor(request))throw new CommandError(403,'FORBIDDEN');const input=request.body,c=current(request,request.params.id,input.task_version);if(!input.reason.trim())throw new CommandError(422,'VALIDATION_FAILED');h.audit(c.project_id,c.id,'assessment.user_closed',{task_version:c.task_version,reason:input.reason,verification_source:'owner_confirmed',created_at:now()});c.state='cancelled';c.board_column='todo';c.row_version++;h.save(c);h.invalidate(c.parent_ticket_id,h.cards(c.project_id));return assessment(c.id);
 }));
 return {reassess(request:FastifyRequest,ticketId:string){const c=h.cardById(ticketId);if(['todo','in_progress'].includes(c.state))tryComplete(request,c);reassessAncestors(request,c);}};
}
