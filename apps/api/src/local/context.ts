import {defaultPublication} from './default-instructions.ts';
import {ticketRepository} from './branch-target.ts';
import {acceptedResult} from './accepted.ts';
import {ifNoneMatch} from './conditional.ts';
import {validateRepository} from './repository.ts';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Store} from './store.ts';
import type {Card,Definition} from './hierarchy.ts';
import {canonicalJSON,contentHash} from './canonical.ts';
import {CommandError,digest,reject} from './commands.ts';
import {checkAuthority} from './authority-check.ts';

const params={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',format:'uuid'}}};
type Publication={revision:number;body:string;sha256:string};
type Content={schema_version:2;ticket:Pick<Card,'id'|'key'|'task_version'|'assignment_epoch'|'type'|'definition'|'parent_ticket_id'|'session_id'>;instruction:Publication;default_instruction:Publication;specs:(Publication&{id:string})[];dependencies:{ticket_id:string;completion_id:string|null;closure_id:string|null;result_commit:string|null;summary:string}[];repository:{id:string;canonical_url:string;integration_branch:string;configuration_revision:number;merge_method?:string;aliases?:string[]}|null;ancestors:{ticket_id:string;task_version:number;definition:Definition}[];tool_manifest:{revision:number;sha256:string};reference_ids:string[]};

export function registerContext(app:FastifyInstance,store:Store,clock:()=>number){
  const {db,identity}=store;
  function card(id:string,projectId?:string):Card{
    const row=db.prepare('SELECT t.record,t.project_id FROM tickets t JOIN projects p ON p.id=t.project_id WHERE t.id=? AND p.workspace_id=?').get(id,identity.workspace_id);
    if(!row||projectId&&row.project_id!==projectId)throw new CommandError(404,'NOT_FOUND');return JSON.parse(String(row.record)) as Card;
  }
  function node(id:string|null,projectId:string){const seen=new Set<string>();while(id){if(seen.has(id))throw new CommandError(409,'DEPENDENCY_CYCLE');seen.add(id);const row=db.prepare('SELECT parent_id,archived FROM nodes WHERE id=? AND project_id=?').get(id,projectId);if(!row)throw new CommandError(404,'NOT_FOUND');if(row.archived)throw new CommandError(409,'ARCHIVED');id=row.parent_id===null?null:String(row.parent_id);}}
  function publication(row:Record<string,unknown>|undefined,field:string):Publication{
    if(!row&&field==='instruction')return {revision:0,body:'',sha256:digest('')};
    if(!row)throw new CommandError(409,'VALIDATION_FAILED',{field});
    const result={revision:Number(row.revision),body:String(row.body),sha256:String(row.sha256)};
    if(digest(result.body)!==result.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');return result;
  }
  function content(target:Card):Content{
    const project=db.prepare('SELECT * FROM projects WHERE id=? AND workspace_id=?').get(target.project_id,identity.workspace_id)!;
    if(project.archived||target.archived)throw new CommandError(409,'ARCHIVED');node(target.node_id,target.project_id);
    const chain:Card[]=[],seen=new Set([target.id]);let parentId=target.parent_ticket_id;
    while(parentId){if(seen.has(parentId))throw new CommandError(409,'DEPENDENCY_CYCLE');seen.add(parentId);const parent=card(parentId,target.project_id);if(parent.archived)throw new CommandError(409,'ARCHIVED');if(parent.state==='cancelled')throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});node(parent.node_id,target.project_id);chain.unshift(parent);parentId=parent.parent_ticket_id;if(chain.length>7)throw new CommandError(422,'VALIDATION_FAILED');}
    const instruction=publication(db.prepare('SELECT r.revision,r.body,r.sha256 FROM instructions i JOIN instruction_revisions r ON r.project_id=i.project_id AND r.revision=i.published_revision WHERE i.project_id=?').get(target.project_id),'instruction');
    const definitions=[...chain,target].map(card=>card.definition);
    const sourceReferenceIds:string[]=[];
    const specs=[...new Set(definitions.flatMap(def=>def.spec_ids))].sort().map(id=>{
      const doc=db.prepare('SELECT * FROM specs WHERE id=? AND project_id=?').get(id,target.project_id);if(!doc)throw new CommandError(404,'NOT_FOUND');if(doc.archived)throw new CommandError(409,'ARCHIVED');node(doc.node_id===null?null:String(doc.node_id),target.project_id);
      if(doc.source_reference_id){const source=db.prepare('SELECT id FROM project_references WHERE id=? AND project_id=?').get(String(doc.source_reference_id),target.project_id);if(!source)throw new CommandError(409,'SOURCE_REFERENCE_MISSING');sourceReferenceIds.push(String(source.id));}
      return {id,...publication(db.prepare('SELECT revision,body,sha256 FROM spec_revisions WHERE document_id=? AND revision=?').get(id,doc.published_revision??0),'definition.spec_ids')};
    });
    const dependencies:Content['dependencies']=[];
    for(const id of [...new Set(target.definition.depends_on_ids)].sort()){
      const dependency=card(id,target.project_id);if(dependency.archived||dependency.state!=='done')throw new CommandError(409,'DEPENDENCY_NOT_DONE');
      const result=acceptedResult(store,id);dependencies.push({ticket_id:id,completion_id:result.kind==='completion'?result.id:null,closure_id:result.kind==='closure'?result.id:null,result_commit:result.result_commit??null,summary:result.summary});
    }
    const repo=ticketRepository(store,target);
    if(repo)validateRepository(repo);
    if(repo&&(!repo.id||!repo.canonical_url.trim()||!repo.integration_branch.trim()))throw new CommandError(422,'VALIDATION_FAILED',{field:'repository'});
    const scopes:[string,string[]][]=[['ticket',[...chain,target].map(c=>c.id)],['spec',specs.map(s=>s.id)]],referenceIds=new Set(sourceReferenceIds);for(const [kind,ids]of scopes){if(!ids.length)continue;for(const row of db.prepare('SELECT r.id FROM reference_links l JOIN project_references r ON r.id=l.reference_id WHERE l.project_id=? AND l.kind=? AND r.archived=0 AND l.object_id IN ('+ids.map(()=>'?').join(',')+')').all(target.project_id,kind,...ids))referenceIds.add(String(row.id));}
    const result:Content={schema_version:2,ticket:{id:target.id,key:target.key,task_version:target.task_version,assignment_epoch:target.assignment_epoch,type:target.type,definition:target.definition,parent_ticket_id:target.parent_ticket_id,session_id:target.session_id},instruction,default_instruction:defaultPublication,specs,dependencies,repository:repo?{...(repo.aliases?.length?{aliases:[...new Set<string>(repo.aliases)].sort()}:{}),...(repo.merge_method&&repo.merge_method!=='merge'?{merge_method:repo.merge_method}:{}),id:repo.id,canonical_url:repo.canonical_url,integration_branch:repo.integration_branch,configuration_revision:Number(project.repository_revision)}:null,ancestors:chain.map(parent=>({ticket_id:parent.id,task_version:parent.task_version,definition:parent.definition})),tool_manifest:{revision:Number(project.tool_manifest_revision),sha256:contentHash(JSON.parse(String(project.tool_manifest)))},reference_ids:[...referenceIds].sort()};
    return result;
  }
  function prepare(target:Card){
    let value:Content,encoded:string;
    try{value=content(target);encoded=canonicalJSON(value);}catch(error){if(error instanceof CommandError)throw error;throw new CommandError(422,'VALIDATION_FAILED');}
    const size=Buffer.byteLength(encoded);if(size>512*1024)throw new CommandError(422,'CONTEXT_TOO_LARGE',{field:'context',object_id:target.id,related_ids:[...new Set([target.id,...value.ancestors.map(item=>item.ticket_id),...value.specs.map(item=>item.id),target.project_id])],size_bytes:size,limit_bytes:512*1024,reason:'Split the listed task definitions or narrow their published Spec references; project Instructions also contribute to this size.'});
    return {value,encoded,hash:digest(encoded)};
  }
  function materialize(target:Card,prepared=prepare(target)){
    const {value,encoded,hash}=prepared,saved=db.prepare('SELECT id,created_at FROM context_snapshots WHERE ticket_id=? AND sha256=?').get(target.id,hash);
    const snapshot_id=saved?String(saved.id):randomUUID(),created_at=saved?String(saved.created_at):new Date(clock()).toISOString();
    if(!saved)db.prepare('INSERT INTO context_snapshots VALUES (?,?,?,?,?)').run(snapshot_id,target.id,hash,encoded,created_at);
    return {snapshot_id,snapshot_sha256:hash,created_at,content:value,ticket:{id:target.id,etag:target.etag}};
  }
  function transaction<T>(request:FastifyRequest,run:()=>T):T{db.exec('BEGIN IMMEDIATE');try{checkAuthority(request);const result=run();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
  app.get<{Params:{id:string}}>('/tickets/:id/context',{schema:{params,response:{200:{$ref:'ContextSnapshotResponse#'}}}},async(request,reply)=>{
    try{
      const result=transaction(request,()=>{
        const target=card(request.params.id),prepared=prepare(target),tag='"context-'+prepared.hash+'"';
        return {tag,ticketETag:target.etag,snapshot:ifNoneMatch(request.headers['if-none-match'],tag)?null:materialize(target,prepared)};
      });
      reply.header('ETag',result.tag).header('X-Ticket-ETag',result.ticketETag);
      if(result.snapshot===null)return reply.code(304).send();return {data:result.snapshot,meta:{request_id:request.id}};
    }catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message,error.details);throw error;}
  });
  app.get<{Params:{id:string};Querystring:{since_snapshot_id:string}}>('/tickets/:id/context/changes',{schema:{params,querystring:{type:'object',additionalProperties:false,required:['since_snapshot_id'],properties:{since_snapshot_id:{type:'string',format:'uuid'}}},response:{200:{$ref:'ContextChangesResponse#'}}}},async(request,reply)=>{
    try{
      const result=transaction(request,()=>{
        const target=card(request.params.id),previous=db.prepare('SELECT * FROM context_snapshots WHERE id=? AND ticket_id=?').get(request.query.since_snapshot_id,target.id);if(!previous)throw new CommandError(404,'NOT_FOUND');
        const current=materialize(target),old=JSON.parse(String(previous.content)) as Content,keys=Object.keys(current.content) as (keyof Content)[];
        const changed_sections=keys.filter(key=>key!=='schema_version'&&(!Object.hasOwn(old,key)||canonicalJSON(old[key])!==canonicalJSON(current.content[key])));
        return {previous_snapshot_id:String(previous.id),current_snapshot_id:current.snapshot_id,previous_sha256:String(previous.sha256),current_sha256:current.snapshot_sha256,changed_sections};
      });return {data:result,meta:{request_id:request.id}};
    }catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message,error.details);throw error;}
  });
  return {current:prepare,assertCurrent(target:Card,snapshotId:string){const row=db.prepare('SELECT sha256 FROM context_snapshots WHERE id=? AND ticket_id=?').get(snapshotId,target.id);if(!row)throw new CommandError(404,'NOT_FOUND');const current=prepare(target);if(row.sha256!==current.hash)throw new CommandError(409,'CONTEXT_STALE');return current.value;}};

}

// Completed general work is bound to the task, accepted dependencies and
// publication identities. Do not apply this rule to a running execution.
export function closureContext(store:Store,card:Card,snapshotId:string,current:{value:Content;hash:string}){
 const row=store.db.prepare('SELECT content,sha256 FROM context_snapshots WHERE id=? AND ticket_id=?').get(snapshotId,card.id);
 if(!row)throw new CommandError(409,'RESULT_MISSING');
 const past=JSON.parse(String(row.content)) as Content;
 if(contentHash(past)!==row.sha256)throw new CommandError(409,'CHECKSUM_MISMATCH');
 if(current.hash===row.sha256)return;
 const now=current.value;
 if(card.type==='general'){
  const advance=(a:Publication,b:Publication)=>b.revision>a.revision?b:a;
  past.instruction=advance(past.instruction,now.instruction);
  past.default_instruction=advance(past.default_instruction,now.default_instruction);
  past.specs=past.specs.map((s,i)=>{
   const next=now.specs[i];
   return next?.id===s.id&&next.revision>s.revision?next:s;
  });
  if(past.repository===null)past.repository=now.repository;
 }
 for(const [i,old] of past.ancestors.entries()){
  const next=now.ancestors[i];
  if(next?.ticket_id!==old.ticket_id||next.task_version!==old.task_version+1)continue;
  const proof=store.db.prepare(`SELECT 1 FROM hierarchy_events WHERE object_id=? AND action='ticket.merge_requirement_removed'
   AND json_extract(payload,'$.previous_task_version')=? AND json_extract(payload,'$.task_version')=?`).get(old.ticket_id,old.task_version,next.task_version);
  if(proof)old.task_version=next.task_version;
 }
 if(contentHash(past)!==current.hash)throw new CommandError(409,'CONTEXT_STALE');
}
