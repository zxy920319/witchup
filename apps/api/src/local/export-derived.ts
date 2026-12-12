import type {ExportPayload} from './export-read.ts';
import {contentHash} from './canonical.ts';
import {CommandError} from './commands.ts';
/** Shared canonical projections: import cannot silently discard contradictory supplied rows. */
export function derivedArtifacts(p:ExportPayload){const rows:any[]=[],seen=new Set<string>();for(const list of [...p.completions!.map(c=>c.result.artifact_refs),...p.progress!.map(r=>r.evidence)])for(const artifact of list){const key=contentHash(artifact);if(!seen.has(key)){seen.add(key);rows.push(artifact);}}return rows;}
// The offline migration may corroborate old owner claims that predate target_session_id.
// Normal export and restore continue to require explicit session evidence.
export type ClaimResolver=(p:ExportPayload)=>(event:Record<string,any>)=>string|undefined;
export function derivedAssignments(p:ExportPayload,kind:(id:string)=>string,resolveClaim?:ClaimResolver){
 const resolve=resolveClaim?.(p);
 const rows:any[]=[],executions=new Map(p.executions!.map(e=>[e.id,e])),sessions=new Map(p.sessions!.map(s=>[s.id,s]));
 for(const event of p.hierarchy_events!){let assignee:any,sessionId:string|null=null;const detail=event.payload;
  if(event.action==='execution.handed_off'){assignee=detail.new_assignee;sessionId=detail.new_session_id;}
  else if(event.action==='execution.stopped'&&detail.clear_assignee)assignee=null;
  else if(event.action==='ticket.claimed'){const session=sessions.get(resolve ? resolve(event) : detail.target_session_id??detail.session_id);if(!session)throw new CommandError(422,'CHECKSUM_MISMATCH');assignee={kind:'agent',id:session.agent_id};sessionId=session.id;}
  else if(event.action==='execution.started'){const e=executions.get(detail.execution_id);if(!e)throw new CommandError(422,'CHECKSUM_MISMATCH');assignee={kind:kind(e.actor_id),id:e.actor_id};sessionId=e.session_id;}
  else continue;
  const hash=contentHash({project_id:event.project_id,sequence:event.sequence}),id=hash.slice(0,8)+'-'+hash.slice(8,12)+'-8'+hash.slice(13,16)+'-a'+hash.slice(17,20)+'-'+hash.slice(20,32);
  rows.push({id,ticket_id:event.object_id,assignee,session_id:sessionId,assignment_epoch:detail.assignment_epoch,reason:detail.reason??'Source event: '+event.action,created_at:event.created_at});
 }return rows;
}
export function validateDerivedCollections(p:ExportPayload,kind:(id:string)=>string,resolveClaim?:ClaimResolver){
 const expected={artifacts:derivedArtifacts(p),assignment_history:derivedAssignments(p,kind,resolveClaim),repositories:p.projects!.filter(project=>project.repository!==null).map(project=>project.repository),tool_readiness:p.tool_environment_reports!.map(report=>report.readiness)};
 for(const [collection,rows]of Object.entries(expected))if(contentHash(p[collection]!.map(contentHash).sort())!==contentHash(rows.map(contentHash).sort()))throw new CommandError(422,'VALIDATION_FAILED',{field:collection+'.source_projection'});
}
