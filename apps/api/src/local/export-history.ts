import type {Store} from './store.ts';
import type {ExportPayload} from './export-read.ts';
import {contentHash} from './canonical.ts';
import {CommandError} from './commands.ts';
import {derivedArtifacts,derivedAssignments} from './export-derived.ts';
import {projectEffectDelivery} from './export-delivery.ts';
type Selection={projectIds:Set<string>;sessionIds:Set<string>;agentIds:Set<string>;projectOnly:boolean};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** Historical projections never return native receipts or insert operational replay rows. */
export function readExportHistory(store:Store,payload:ExportPayload,selection:Selection,add:(collection:string,value:any)=>any,resolveClaim?:import("./export-derived.ts").ClaimResolver){
 const {db,identity}=store,{projectIds,sessionIds,agentIds,projectOnly}=selection,sessions=JSON.stringify([...sessionIds]);
 const ids=new Set<string>([...projectIds,...sessionIds,...agentIds]);for(const rows of Object.values(payload))for(const row of rows)if(typeof row.id==='string')ids.add(row.id);
 for(const row of db.prepare('SELECT collection,record FROM recovery_history ORDER BY rowid').iterate()){
  const collection=String(row.collection),record=JSON.parse(String(row.record));
  const included=collection==='tool_sync_authorizations'?projectIds.has(record.project_id):collection==='idempotency_history'?!projectOnly||record.route.split('/').some((id:string)=>ids.has(id))||ids.has(record.resource_id):sessionIds.has(record.session_id);
  if(included){add(collection,record);if(record.id)ids.add(record.id);}
 }
 for(const row of db.prepare('SELECT id,session_id,kind,status,key,input_hash,record FROM provider_effects WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY rowid').iterate(sessions)){
  const r=JSON.parse(String(row.record));if(contentHash(r.payload)!==row.input_hash)throw new CommandError(422,'CHECKSUM_MISMATCH');
  const kind=String(row.kind).startsWith('reply:')?'reply':row.kind,value={id:row.id,session_id:row.session_id,kind,status:row.status,request_id:r.request_id,actor_id:r.actor_id,idempotency_key:row.key,input_sha256:row.input_hash,created_at:r.created_at,updated_at:r.updated_at,error_code:r.error_code,error_status:r.error_status,reply_request_id:kind==='reply'?String(row.kind).slice('reply:'.length):null,payload:r.payload,response:r.response};
  add('provider_effects',value);ids.add(String(row.id));
  const origin=kind==='reply'?payload.turn_bindings!.find(t=>t.session_id===row.session_id&&t.turn_id===r.payload.expected_turn_id)??null:null,delivery=projectEffectDelivery(value,origin,r.receipt?.turnId??null);if(delivery)add('deliveries',delivery);
 }
 for(const row of db.prepare('SELECT sequence,object_id,actor_id,action,created_at,payload FROM identity_events ORDER BY sequence').iterate()){
  const detail=JSON.parse(String(row.payload));if(projectOnly&&(detail.project_id&&!projectIds.has(detail.project_id)||detail.session_id&&!sessionIds.has(detail.session_id)))continue;if(projectOnly&&!ids.has(String(row.object_id))&&!agentIds.has(detail.agent_id)&&!projectIds.has(detail.project_id)&&!sessionIds.has(detail.session_id)&&!detail.project_ids?.some((id:string)=>projectIds.has(id)))continue;
  if(projectOnly&&Array.isArray(detail.project_ids))detail.project_ids=detail.project_ids.filter((id:string)=>projectIds.has(id));add('identity_events',{...row,payload:detail});
 }
 for(const row of db.prepare("SELECT scope,key,input_hash,json_extract(response,'$.id') resource_id,json_extract(response,'$.ticket.id') ticket_id,json_extract(response,'$.created_at') created_at FROM idempotency WHERE scope LIKE ? ORDER BY scope,key").iterate(identity.workspace_id+':%')){
  const parts=String(row.scope).split(':'),methodAt=parts.findIndex(p=>p==='POST'||p==='PATCH'||p==='DELETE');if(methodAt<2)throw new CommandError(422,'CHECKSUM_MISMATCH');const route=parts.slice(methodAt+1).join(':');
  if(/\/(?:tokens|credentials|session-credentials|auth|local)(?:\/|$)/.test(route))continue;
  const resource=typeof row.resource_id==='string'&&uuid.test(row.resource_id)?row.resource_id:typeof row.ticket_id==='string'&&uuid.test(row.ticket_id)?row.ticket_id:null;
  if(projectOnly&&!route.split('/').some(id=>ids.has(id))&&!(resource&&ids.has(resource)))continue;
  add('idempotency_history',{principal_id:parts[1],session_id:methodAt===3?parts[2]:null,source_workspace_id:parts[0],method:parts[methodAt],route,key:row.key,body_sha256:row.input_hash,response_status:null,resource_kind:route.split('/')[1]??'local',resource_id:resource,created_at:typeof row.created_at==='string'?row.created_at:null});
 }
 for(const artifact of derivedArtifacts(payload))add('artifacts',artifact);
 for(const assignment of derivedAssignments(payload,id=>{const historical=db.prepare('SELECT record FROM historical_principals WHERE id=?').get(id);return id===identity.owner_id?'owner':historical?JSON.parse(String(historical.record)).kind:'agent';},resolveClaim))add('assignment_history',assignment);
}
