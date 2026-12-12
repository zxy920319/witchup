import {lastIntegration} from './git-integration.ts';
import {ticketRepository} from './branch-target.ts';
import type {Store} from './store.ts';
import {contentHash} from './canonical.ts';
import {CommandError} from './commands.ts';
export function currentRepository(store:Store,projectId:string){const row=store.db.prepare('SELECT repository,repository_revision FROM projects WHERE id=?').get(projectId);return row?.repository?{...JSON.parse(String(row.repository)),configuration_revision:Number(row.repository_revision)}:null;}
export function checkedRecord(row:Record<string,unknown>){const data=JSON.parse(String(row.record));if(row.sha256&&contentHash(data)!==row.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');return data;}
/** Immutable completion content stays unchanged; independent observations form a view. */
export function completionView(store:Store,data:any){
 return deliveryEvidence(store,data).view;
}

// Resolve confirmations and the versioned receipt without fetching Git refs.
export function deliveryEvidence(store:Store,data:any){
 let revoked=false;
 const row=store.db.prepare('SELECT record,project_id,current_completion_id,active_execution_id FROM tickets WHERE id=?').get(data.ticket_id)!;const card=JSON.parse(String(row.record)),repo=ticketRepository(store,card);
 const reports=store.db.prepare('SELECT record,sha256 FROM delivery_reports WHERE execution_id=? ORDER BY sequence').all(data.execution_id).map(checkedRecord),confirmations=store.db.prepare('SELECT record,sha256 FROM confirmations WHERE ticket_id=? AND execution_id=? ORDER BY rowid').all(data.ticket_id,data.execution_id).map(checkedRecord);
 const states:Record<string,string>={review:['pending','not_requested'].includes(data.review_state)?data.review_state:'not_requested',integration:card.type==='code'?'not_merged':'not_applicable',deployment:card.type==='code'?'not_deployed':'not_applicable'},sources:Record<string,object|null>={review:null,integration:null,deployment:null};
 const matchingTarget=(r:any)=>!!repo&&r.repository_id===repo.id&&r.repository_configuration_revision===repo.configuration_revision&&r.integration_branch===repo.integration_branch&&(!data.result.repository_id||data.result.repository_id===repo.id);
 const source=(r:any,kind:'report'|'confirmation')=>({id:r.id,source_type:kind,source:r.source??(kind==='confirmation'?'owner_confirmed':'session_reported'),created_at:r.created_at,evidence:r.evidence,target_branch:r.integration_branch??null});
 for(const dimension of ['review','integration','deployment']){
  if(dimension!=='review')for(const r of reports){if(r.dimension!==dimension||(r.result_commit??null)!==(data.result.result_commit??null)||dimension==='integration'&&!matchingTarget(r))continue;states[dimension]=r.state;sources[dimension]=source(r,'report');}
  let owner:any;for(const r of confirmations){if(r.dimension!==dimension||r.completion_id!==null&&r.completion_id!==data.id)continue;if(dimension!=='review'&&(r.result_commit??null)!==(data.result.result_commit??null))continue;if(dimension==='integration'&&!matchingTarget(r))continue;owner=r;}
  if(dimension==='integration'&&owner?.state==='revoked')revoked=true;
  if(owner&&owner.state!=='revoked'){states[dimension]=owner.state;sources[dimension]=source(owner,'confirmation');}
 }
 const receipt=lastIntegration(store,card);
 const verified=!!(!revoked&&receipt&&receipt.execution_id===data.execution_id&&receipt.result_commit===data.result.result_commit&&repo&&receipt.repository_id===repo.id&&receipt.configuration_revision===repo.configuration_revision&&receipt.target_branch===repo.integration_branch);
 if(verified){states.integration='confirmed_merged';sources.integration={id:receipt.id,source_type:'git',source:'git_verified',created_at:receipt.created_at,evidence:receipt.verification.target_commit,target_branch:receipt.target_branch};}
 const version=Number(store.db.prepare('SELECT revision FROM delivery_revisions WHERE execution_id=?').get(data.execution_id)?.revision??0),repoVersion=Number(store.db.prepare('SELECT repository_revision FROM projects WHERE id=?').get(String(row.project_id))?.repository_revision??0);
 const is_current=card.state==='done'&&row.current_completion_id===data.id&&row.active_execution_id===null;return {revoked,verified,view:{...data,etag:`"completion-${data.id}-delivery-${version}-repo-${repoVersion}-current-${is_current?1:0}"`,review_state:states.review,integration_state:states.integration,deployment_state:states.deployment,delivery_sources:sources,is_current}};
}
