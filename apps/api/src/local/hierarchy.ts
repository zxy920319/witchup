import {agentActor} from './agents.ts';
import {ticketSessions} from './ticket-sessions.ts';
import {lastIntegration} from './git-integration.ts';
import {ticketRepository,validBranch} from './branch-target.ts';
import {tags as normalizeTags,cancelledAncestor,blockage,searchTicketIds} from './ticket-meta.ts';
import {randomBytes,randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import type {Store} from './store.ts';
import {auditIdentity,command,CommandError,digest,match,reject,sameJSON} from './commands.ts';
import {scopeProgress} from './counts.ts';

type Node={id:string;project_id:string;parent_id:string|null;title:string;position:number;archived:boolean;row_version:number;etag:string};
export type Definition={description:string;scope:string[];out_of_scope:string[];acceptance:{id:string;text:string;required:boolean;verification?:'agent'|'human'}[];spec_ids:string[];depends_on_ids:string[];resource_scopes:string[]};
export type Card={work_branch?:string|null;id:string;project_id:string;parent_ticket_id:string|null;node_id:string|null;key:string;title:string;type:'code'|'general';state:'backlog'|'todo'|'in_progress'|'blocked'|'done'|'cancelled';board_column:'todo'|'in_progress'|'done';definition:Definition;task_version:number;row_version:number;assignment_epoch:number;assignee:{kind:'owner'|'agent';id:string}|null;session_id:string|null;completion_gate:'work_completed'|'merged';priority:'P0'|'P1'|'P2'|'P3';tags:string[];position:number;archived:boolean;attention:{kind:string;summary:string};closure_valid:boolean;etag:string};
type NodeInput={title?:string;parent_id?:string|null;position?:number;archived?:boolean};
type Transition={action:'prepare'|'block_before_start'|'unblock_before_start'|'cancel'|'reopen';reason?:string;unblock_condition?:string};
type CardInput={work_branch?:string|null;title?:string;type?:'code'|'general';parent_ticket_id?:string|null;node_id?:string|null;definition?:Definition;completion_gate?:'work_completed'|'merged';priority?:Card['priority'];tags?:string[];position?:number;archived?:boolean;assignee?:unknown;session_id?:unknown};
const params={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',format:'uuid'}}};
const pageProperties={limit:{type:'string',pattern:'^(?:[1-9]|[1-9][0-9]|100)$'},cursor:{type:'string',maxLength:128}};
const ordered=<T extends {position:number;id:string}>(rows:T[])=>rows.sort((a,b)=>a.position-b.position||a.id.localeCompare(b.id));

function ancestors<T extends {id:string}>(id:string|null,items:Map<string,T>,parent:(item:T)=>string|null):T[] {
  const result:T[]=[];const seen=new Set<string>();
  while(id){if(seen.has(id))throw new CommandError(409,'DEPENDENCY_CYCLE');seen.add(id);const item=items.get(id);if(!item)throw new CommandError(404,'NOT_FOUND');result.push(item);id=parent(item);}
  return result;
}
function depth<T extends {id:string}>(items:Map<string,T>,parent:(item:T)=>string|null){for(const id of items.keys())if(ancestors(id,items,parent).length>8)throw new CommandError(422,'VALIDATION_FAILED');}
const nodeParent=(node:Node)=>node.parent_id;
const cardParent=(card:Card)=>card.parent_ticket_id;

export function registerHierarchy(app:FastifyInstance,store:Store,clock:()=>number) {
  const {db,identity}=store;
  function project(id:string,write=false){const row=db.prepare('SELECT * FROM projects WHERE id=? AND workspace_id=?').get(id,identity.workspace_id);if(!row)throw new CommandError(404,'NOT_FOUND');if(write&&row.archived)throw new CommandError(409,'ARCHIVED');return row;}
  function nodes(projectId:string):Map<string,Node>{return new Map(db.prepare('SELECT * FROM nodes WHERE project_id=?').all(projectId).map(row=>{const node={id:String(row.id),project_id:projectId,parent_id:row.parent_id===null?null:String(row.parent_id),title:String(row.title),position:Number(row.position),archived:!!row.archived,row_version:Number(row.row_version),etag:`"node-${row.id}-v${row.row_version}"`};return [node.id,node];}));}
  function cards(projectId:string):Map<string,Card>{return new Map(db.prepare('SELECT record FROM tickets WHERE project_id=?').all(projectId).map(row=>{const card=JSON.parse(String(row.record)) as Card;return [card.id,card];}));}
  function nodeById(id:string){const row=db.prepare('SELECT project_id FROM nodes JOIN projects ON projects.id=nodes.project_id WHERE nodes.id=? AND projects.workspace_id=?').get(id,identity.workspace_id);if(!row)throw new CommandError(404,'NOT_FOUND');return nodes(String(row.project_id)).get(id)!;}
  function cardById(id:string){const row=db.prepare('SELECT tickets.project_id,record FROM tickets JOIN projects ON projects.id=tickets.project_id WHERE tickets.id=? AND projects.workspace_id=?').get(id,identity.workspace_id);if(!row)throw new CommandError(404,'NOT_FOUND');return JSON.parse(String(row.record)) as Card;}
  function visibleNode(id:string|null,all:Map<string,Node>){return ancestors(id,all,nodeParent).every(node=>!node.archived);}
  function visibleCard(card:Card,all:Map<string,Card>,tree:Map<string,Node>){return ancestors(card.id,all,cardParent).every(value=>!value.archived)&&visibleNode(card.node_id,tree);}
  function active(projectId:string,ids:Set<string>){return db.prepare('SELECT id,active_execution_id,record FROM tickets WHERE project_id=?').all(projectId).some(row=>ids.has(String(row.id))&&(row.active_execution_id!==null||JSON.parse(String(row.record)).state==='in_progress'));}
  function subtree<T extends {id:string}>(id:string,all:Map<string,T>,parent:(item:T)=>string|null){return new Set([...all.values()].filter(item=>ancestors(item.id,all,parent).some(value=>value.id===id)).map(item=>item.id));}
  function audit(projectId:string,id:string,action:string,payload:object){db.prepare('INSERT INTO hierarchy_events(project_id,object_id,action,actor_id,created_at,payload) VALUES (?,?,?,?,?,?)').run(projectId,id,action,auditIdentity(store).actor_id,new Date(clock()).toISOString(),JSON.stringify({...payload,...auditIdentity(store)}));db.prepare('UPDATE projects SET row_version=row_version+1 WHERE id=?').run(projectId);}
  function save(card:Card){card.etag=`"ticket-${card.id}-v${card.row_version}"`;db.prepare('UPDATE tickets SET parent_ticket_id=?,node_id=?,position=?,archived=?,record=? WHERE id=? AND project_id=?').run(card.parent_ticket_id,card.node_id,card.position,Number(card.archived),JSON.stringify(card),card.id,card.project_id);}
  function invalidateMany(parents:(string|null)[],all:Map<string,Card>){const unique=new Map<string,Card>();for(const parent of parents)for(const card of ancestors(parent,all,cardParent))unique.set(card.id,card);for(const card of unique.values()){card.closure_valid=false;if(card.state==='done'){card.state='todo';card.board_column='todo';}card.row_version++;save(card);}}
  const invalidate=(parent:string|null,all:Map<string,Card>)=>invalidateMany([parent],all);
  function ready(card:Card){
    const fields:string[]=[];
    if(!card.title.trim())fields.push('title');
    if(!card.definition.description.trim())fields.push('definition.description');
    if(!card.definition.acceptance.length||card.definition.acceptance.some(item=>!item.id.trim()||!item.text.trim()))fields.push('definition.acceptance');
    if(card.type==='code'){
      const p=project(card.project_id),repository=p.repository?JSON.parse(String(p.repository)):null;
      if(!repository?.canonical_url?.trim()||!repository?.integration_branch?.trim())fields.push('repository');
    }
    if(fields.length)throw new CommandError(422,'VALIDATION_FAILED',{field:fields[0]!,related_ids:fields});
  }
  function validateGraph(all:Map<string,Card>){
    depth(all,cardParent);const visiting=new Set<string>(),visited=new Set<string>();
    function visit(id:string){if(visiting.has(id))throw new CommandError(409,'DEPENDENCY_CYCLE');if(visited.has(id))return;const card=all.get(id);if(!card)throw new CommandError(404,'NOT_FOUND');visiting.add(id);
      const acceptance=card.definition.acceptance;if(new Set(acceptance.map(value=>value.id)).size!==acceptance.length||acceptance.some(value=>!value.id.trim()))throw new CommandError(422,'VALIDATION_FAILED');
      if(card.definition.spec_ids.length>5||new Set(card.definition.spec_ids).size!==card.definition.spec_ids.length)throw new CommandError(422,'VALIDATION_FAILED',{field:'definition.spec_ids'});
      for(const id of card.definition.spec_ids){const spec=db.prepare('SELECT project_id,archived FROM specs WHERE id=?').get(id);if(!spec||spec.project_id!==card.project_id)throw new CommandError(404,'NOT_FOUND');if(spec.archived&&!['done','cancelled'].includes(card.state))throw new CommandError(409,'ARCHIVED');}
      for(const dependency of card.definition.depends_on_ids){if(dependency===id||ancestors(id,all,cardParent).some(value=>value.id===dependency)||ancestors(dependency,all,cardParent).some(value=>value.id===id))throw new CommandError(409,'DEPENDENCY_CYCLE');visit(dependency);}
      visiting.delete(id);visited.add(id);
    }
    for(const id of all.keys())visit(id);
  }
  function read<T>(request:FastifyRequest,reply:FastifyReply,run:()=>T){try{return {data:run(),meta:{request_id:request.id}};}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message);throw error;}}
  function list<T extends {id:string;row_version:number}>(request:FastifyRequest,reply:FastifyReply,items:T[],filters:object){
    const query=request.query as {limit?:string;cursor?:string};const limit=Number(query.limit??50);
    const scope=digest(identity.workspace_id+':'+request.url.split('?')[0]+':'+JSON.stringify(filters));const signature=digest(JSON.stringify(items.map(item=>[item.id,item.row_version])));let offset=0;
    if(query.cursor){const row=db.prepare('SELECT * FROM hierarchy_cursors WHERE token=?').get(query.cursor);if(!row||row.scope!==scope||row.signature!==signature||Number(row.page_limit)!==limit||Number(row.expires_at)<=clock())return reject(reply,409,'CURSOR_EXPIRED');offset=Number(row.page_offset);}
    const data=items.slice(offset,offset+limit);let next:string|null=null;
    if(offset+limit<items.length){db.prepare('DELETE FROM hierarchy_cursors WHERE expires_at<=?').run(clock());const saved=db.prepare('SELECT token FROM hierarchy_cursors WHERE scope=? AND signature=? AND page_offset=? AND page_limit=? AND expires_at>?').get(scope,signature,offset+limit,limit,clock());if(saved)next=String(saved.token);else{next=randomBytes(32).toString('hex');db.prepare('INSERT INTO hierarchy_cursors VALUES (?,?,?,?,?,?)').run(next,scope,signature,offset+limit,limit,clock()+15*60*1000);}}
    return {data,meta:{request_id:request.id},page:{has_more:next!==null,next_cursor:next}};
  }
  app.get<{Params:{id:string}}>('/nodes/:id',{schema:{params,response:{200:{$ref:'NodeResponse#'}}}},async(request,reply)=>read(request,reply,()=>{
    const row=db.prepare('SELECT project_id FROM nodes WHERE id=?').get(request.params.id);
    if(!row)throw new CommandError(404,'NOT_FOUND');
    project(String(row.project_id));
    const value=nodes(String(row.project_id)).get(request.params.id)!;
    reply.header('ETag',value.etag);return value;
  }));
  app.get<{Params:{id:string};Querystring:{include_archived?:string;limit?:string;cursor?:string}}>('/projects/:id/nodes',{schema:{params,querystring:{type:'object',additionalProperties:false,properties:{...pageProperties,include_archived:{type:'string',enum:['true','false']}}},response:{200:{$ref:'NodeListResponse#'}}}},async(request,reply)=>{
    try {project(request.params.id);const tree=nodes(request.params.id);const items=ordered([...tree.values()].filter(node=>request.query.include_archived==='true'||visibleNode(node.id,tree)));return list(request,reply,items,{include_archived:request.query.include_archived==='true'});}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message);throw error;}
  });
  app.get<{Params:{id:string};Querystring:{node_id?:string;parent_ticket_id?:string}}>('/projects/:id/progress',{schema:{params,querystring:{type:'object',additionalProperties:false,properties:{node_id:{type:'string',format:'uuid'},parent_ticket_id:{type:'string',format:'uuid'}}},response:{200:{$ref:'ScopeProgressResponse#'}}}},async(request,reply)=>read(request,reply,()=>{
    const id=request.params.id,{node_id,parent_ticket_id}=request.query;project(id);
    if(node_id&&parent_ticket_id)throw new CommandError(422,'INVALID_SCOPE');
    if(node_id&&!nodes(id).has(node_id)||parent_ticket_id&&!cards(id).has(parent_ticket_id))throw new CommandError(404,'NOT_FOUND');
    const result=scopeProgress(store,id,{nodeId:node_id,parentTicketId:parent_ticket_id});reply.header('ETag','"progress-'+digest(JSON.stringify(result))+'"');return result;
  }));
  app.post<{Params:{id:string};Body:NodeInput}>('/projects/:id/nodes',{schema:{params,body:{$ref:'NodeCreate#'},response:{201:{$ref:'NodeResponse#'}}}},async(request,reply)=>command(store,request,reply,201,()=>{
    const projectId=request.params.id;project(projectId,true);const input=request.body;const tree=nodes(projectId);const parent=input.parent_id??null;
    if(!input.title?.trim()||input.title.length>200)throw new CommandError(422,'VALIDATION_FAILED');if(!visibleNode(parent,tree))throw new CommandError(409,'ARCHIVED');
    const node:Node={id:randomUUID(),project_id:projectId,parent_id:parent,title:input.title,position:input.position??(Math.max(0,...[...tree.values()].filter(node=>node.parent_id===parent).map(node=>node.position))+1024),archived:false,row_version:1,etag:''};if(!Number.isSafeInteger(node.position))throw new CommandError(422,'VALIDATION_FAILED',{field:'position'});tree.set(node.id,node);depth(tree,nodeParent);
    db.prepare('INSERT INTO nodes(id,project_id,parent_id,title,position) VALUES (?,?,?,?,?)').run(node.id,projectId,parent,node.title,node.position);node.etag=`"node-${node.id}-v1"`;audit(projectId,node.id,'node.created',{parent_id:parent});return node;
  }));
  app.patch<{Params:{id:string};Body:NodeInput}>('/nodes/:id',{schema:{params,body:{$ref:'NodePatch#'},response:{200:{$ref:'NodeResponse#'}}}},async(request,reply)=>command(store,request,reply,200,()=>{
    const node=nodeById(request.params.id);match(request,node.etag);project(node.project_id,true);const tree=nodes(node.project_id),all=cards(node.project_id),input=request.body;
    if(!visibleNode(node.parent_id,tree)||node.archived&&!(Object.keys(input).length===1&&input.archived===false))throw new CommandError(409,'ARCHIVED');
    const changed={...node,...input,row_version:node.row_version+1};if(!Number.isSafeInteger(changed.position))throw new CommandError(422,'VALIDATION_FAILED',{field:'position'});if(!changed.title.trim()||changed.title.length>200)throw new CommandError(422,'VALIDATION_FAILED');
    if(!visibleNode(changed.parent_id,tree))throw new CommandError(409,'ARCHIVED');
    const affected=subtree(node.id,tree,nodeParent);const cardIds=new Set([...all.values()].filter(card=>card.node_id&&affected.has(card.node_id)).map(card=>card.id));
    if((changed.parent_id!==node.parent_id||changed.archived!==node.archived||changed.position!==node.position)&&active(node.project_id,cardIds))throw new CommandError(409,'ACTIVE_EXECUTION');
    tree.set(changed.id,changed);depth(tree,nodeParent);changed.etag=`"node-${node.id}-v${changed.row_version}"`;
    db.prepare('UPDATE nodes SET parent_id=?,title=?,position=?,archived=?,row_version=? WHERE id=?').run(changed.parent_id,changed.title,changed.position,Number(changed.archived),changed.row_version,changed.id);
    if(node.archived&&!changed.archived)invalidateMany([...cardIds].map(id=>all.get(id)!).filter(card=>!['done','cancelled'].includes(card.state)&&visibleCard(card,all,tree)).map(card=>card.parent_ticket_id),all);
    audit(node.project_id,node.id,'node.updated',{before_parent:node.parent_id,parent_id:changed.parent_id,archived:changed.archived});return changed;
  }));
  function createTicket(projectId:string,input:CardInput) {
    if(input.work_branch&&!validBranch(input.work_branch))throw new CommandError(422,'VALIDATION_FAILED',{field:'work_branch'});
    const p=project(projectId,true);input={type:p.default_ticket_type as Card['type'],definition:{description:'',scope:[],out_of_scope:[],acceptance:[],spec_ids:[],depends_on_ids:[],resource_scopes:[]},completion_gate:'work_completed',priority:'P2',...input};const all=cards(projectId),tree=nodes(projectId);
    const parent=input.parent_ticket_id?all.get(input.parent_ticket_id):null;if(input.parent_ticket_id&&!parent)throw new CommandError(404,'NOT_FOUND');
    if(parent&&(parent.state==='cancelled'||cancelledAncestor(parent,all)))throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});if(parent&&(!visibleCard(parent,all,tree)))throw new CommandError(409,'ARCHIVED');if(parent&&active(projectId,new Set([parent.id])))throw new CommandError(409,'ACTIVE_EXECUTION');
    const nodeId=parent?parent.node_id:input.node_id??null;if(parent&&input.node_id!==undefined&&input.node_id!==nodeId)throw new CommandError(422,'INVALID_SCOPE');if(!visibleNode(nodeId,tree))throw new CommandError(409,'ARCHIVED');
    if(!input.title?.trim())throw new CommandError(422,'VALIDATION_FAILED');const number=Number(p.next_ticket_number),id=randomUUID(),position=Math.max(0,...[...all.values()].filter(c=>c.parent_ticket_id===(parent?.id??null)&&c.node_id===nodeId&&c.state==='todo').map(c=>c.position))+1024;
    const card:Card={work_branch:input.work_branch??null,id,etag:`"ticket-${id}-v1"`,project_id:projectId,parent_ticket_id:parent?.id??null,node_id:nodeId,key:`${p.key}-${String(number).padStart(3,'0')}`,title:input.title,type:input.type!,state:'todo',board_column:'todo',definition:input.definition!,task_version:1,row_version:1,assignment_epoch:0,assignee:null,session_id:null,completion_gate:input.type==='code'?'merged':input.completion_gate!,priority:input.priority!,tags:normalizeTags(input.tags??[]),position,archived:false,attention:{kind:'none',summary:''},closure_valid:false};
    all.set(id,card);validateGraph(all);
    db.prepare('INSERT INTO tickets(id,project_id,parent_ticket_id,node_id,position,record) VALUES (?,?,?,?,?,?)').run(id,projectId,card.parent_ticket_id,nodeId,position,JSON.stringify(card));db.prepare('UPDATE projects SET next_ticket_number=next_ticket_number+1 WHERE id=?').run(projectId);
    invalidate(card.parent_ticket_id,all);audit(projectId,id,'ticket.created',{parent_ticket_id:card.parent_ticket_id,node_id:nodeId,task_version:card.task_version,etag:card.etag});return card;
  }
  app.post<{Params:{id:string};Body:CardInput}>('/projects/:id/tickets',{schema:{params,body:{$ref:'TicketCreate#'},response:{201:{$ref:'TicketResponse#'}}}},async(request,reply)=>command(store,request,reply,201,()=>createTicket(request.params.id,request.body)));
  app.get<{Params:{id:string}}>('/tickets/:id',{schema:{params,response:{200:{$ref:'TicketResponse#'}}}},async(request,reply)=>read(request,reply,()=>{const card=cardById(request.params.id);reply.header('ETag',card.etag);return {...card,has_children:!!db.prepare('SELECT id FROM tickets WHERE parent_ticket_id=? LIMIT 1').get(card.id),blockage:blockage(store,card)};}));
  const ticketQuery={type:'object',additionalProperties:false,properties:{...pageProperties,node_id:{type:'string',format:'uuid'},include_descendants:{type:'string',enum:['true','false']},state:{type:'string',enum:['backlog','todo','in_progress','blocked','done','cancelled']},q:{type:'string',maxLength:200}}};
  app.get<{Params:{id:string};Querystring:{node_id?:string;include_descendants?:string;state?:string;q?:string}}>('/projects/:id/tickets',{schema:{params,querystring:ticketQuery,response:{200:{$ref:'TicketListResponse#'}}}},async(request,reply)=>{
    try{const id=request.params.id;project(id);const all=cards(id),tree=nodes(id),query=request.query;if(query.node_id&&!tree.has(query.node_id))throw new CommandError(404,'NOT_FOUND');const nodeIds=query.node_id?subtree(query.node_id,tree,nodeParent):null;
      const search=searchTicketIds(store,request.params.id,query.q);
      const items=ordered([...all.values()].filter(card=>visibleCard(card,all,tree)&&(query.include_descendants==='true'||!card.parent_ticket_id)&&(!query.node_id||(query.include_descendants==='true'?nodeIds!.has(card.node_id??''):card.node_id===query.node_id))&&(!query.state?card.state!=='cancelled':card.state===query.state)&&(!search||search.has(card.id))));
      return list(request,reply,items,{node_id:query.node_id??null,include_descendants:query.include_descendants==='true',state:query.state??null,q:query.q??null});
    }catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message);throw error;}
  });
  app.get<{Params:{id:string}}>('/tickets/:id/children',{schema:{params,querystring:{type:'object',additionalProperties:false,properties:pageProperties},response:{200:{$ref:'TicketListResponse#'}}}},async(request,reply)=>{
    try{const parent=cardById(request.params.id),all=cards(parent.project_id),tree=nodes(parent.project_id);return list(request,reply,ordered([...all.values()].filter(card=>card.parent_ticket_id===parent.id&&card.state!=='cancelled'&&visibleCard(card,all,tree))),{});}catch(error){if(error instanceof CommandError)return reject(reply,error.status,error.message);throw error;}
  });
  app.patch<{Params:{id:string};Body:CardInput}>('/tickets/:id',{schema:{params,body:{$ref:'TicketPatch#'},response:{200:{$ref:'TicketResponse#'}}}},async(request,reply)=>command(store,request,reply,200,()=>{
    const old=cardById(request.params.id);match(request,old.etag);project(old.project_id,true);const input=request.body;
    if(old.completion_gate==='merged'&&input.completion_gate==='work_completed'){
      if(agentActor(request))throw new CommandError(403,'FORBIDDEN');
      // A started child keeps its own gate. For a standalone ticket only,
      // preserve the owner's local workflow after the current run was verified.
      if(old.type==='code'&&!db.prepare('SELECT 1 FROM tickets WHERE parent_ticket_id=? LIMIT 1').get(old.id)){
        const run=db.prepare('SELECT id,state FROM executions WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(old.id);
        if(run){
          const proof=lastIntegration(store,old),repo=ticketRepository(store,old);
          if(old.parent_ticket_id||input.parent_ticket_id||run.state!=='active'||!proof||!repo||
             proof.execution_id!==run.id||proof.repository_id!==repo.id||
             proof.configuration_revision!==repo.configuration_revision||proof.target_branch!==repo.integration_branch)
            throw new CommandError(409,'INVALID_SCOPE',{field:'completion_gate'});
        }
      }
    }
    if(input.work_branch&&!validBranch(input.work_branch))throw new CommandError(422,'VALIDATION_FAILED',{field:'work_branch'});
    if(Object.keys(input).every(key=>key==='priority'||key==='tags')){
      if(old.archived)throw new CommandError(409,'ARCHIVED');const seen=new Set<string>();let parentId=old.parent_ticket_id;
      while(parentId){if(seen.has(parentId))throw new CommandError(409,'DEPENDENCY_CYCLE');seen.add(parentId);const parent=db.prepare('SELECT parent_ticket_id,archived,ticket_state FROM tickets WHERE id=? AND project_id=?').get(parentId,old.project_id);if(!parent)throw new CommandError(404,'NOT_FOUND');if(parent.archived)throw new CommandError(409,'ARCHIVED');if(parent.ticket_state==='cancelled')throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});parentId=parent.parent_ticket_id===null?null:String(parent.parent_ticket_id);}
      seen.clear();let nodeId=old.node_id;while(nodeId){if(seen.has(nodeId))throw new CommandError(409,'DEPENDENCY_CYCLE');seen.add(nodeId);const node=db.prepare('SELECT parent_id,archived FROM nodes WHERE id=? AND project_id=?').get(nodeId,old.project_id);if(!node)throw new CommandError(404,'NOT_FOUND');if(node.archived)throw new CommandError(409,'ARCHIVED');nodeId=node.parent_id===null?null:String(node.parent_id);}
      const card:Card={...old,priority:input.priority??old.priority,tags:input.tags!==undefined?normalizeTags(input.tags):old.tags,row_version:old.row_version+1};save(card);audit(card.project_id,card.id,'ticket.updated',{before_parent:old.parent_ticket_id,parent_ticket_id:card.parent_ticket_id,archived:card.archived,task_version:card.task_version,etag:card.etag});return card;
    }
    const all=cards(old.project_id),tree=nodes(old.project_id);
    if(!visibleNode(old.node_id,tree)||!ancestors(old.parent_ticket_id,all,cardParent).every(card=>!card.archived)||old.archived&&!(Object.keys(input).length===1&&input.archived===false))throw new CommandError(409,'ARCHIVED');
    if('assignee'in input||'session_id'in input){
      if(active(old.project_id,new Set([old.id])))throw new CommandError(409,'ACTIVE_EXECUTION');
      const assignment=('assignee'in input?input.assignee:old.assignee) as Card['assignee'],sessionId=('session_id'in input?input.session_id:old.session_id) as string|null;
      if(assignment?.kind==='owner'){if(assignment.id!==identity.owner_id||sessionId!==null)throw new CommandError(422,'VALIDATION_FAILED');}
      else if(assignment?.kind==='agent'){const s=db.prepare('SELECT s.agent_id,a.disabled FROM collaboration_sessions s JOIN agents a ON a.id=s.agent_id WHERE s.id=? AND s.project_id=? AND s.active=1').get(sessionId,old.project_id);if(!s||s.agent_id!==assignment.id||s.disabled)throw new CommandError(422,'VALIDATION_FAILED');}
      else if(assignment!==null||sessionId!==null)throw new CommandError(422,'VALIDATION_FAILED');
      if(!sameJSON(assignment,old.assignee)||sessionId!==old.session_id)old.assignment_epoch++;
    }
    if(old.state==='cancelled'&&input.position!==undefined)throw new CommandError(409,'INVALID_SCOPE',{field:'position'});if(cancelledAncestor(old,all))throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});if(input.position!==undefined&&!Number.isSafeInteger(input.position))throw new CommandError(422,'VALIDATION_FAILED',{field:'position'});const card={...old,...input,...(input.tags?{tags:normalizeTags(input.tags)}:{}),row_version:old.row_version+1} as Card;if(!card.title.trim()||card.title.length>200)throw new CommandError(422,'VALIDATION_FAILED');
    const affected=subtree(old.id,all,cardParent);
    const parent=card.parent_ticket_id?all.get(card.parent_ticket_id):null;if(card.parent_ticket_id&&!parent)throw new CommandError(404,'NOT_FOUND');
    if(parent&&(parent.state==='cancelled'||cancelledAncestor(parent,all)))throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});if(parent&&!visibleCard(parent,all,tree))throw new CommandError(409,'ARCHIVED');
    if(parent){if(input.node_id!==undefined&&input.node_id!==parent.node_id)throw new CommandError(422,'INVALID_SCOPE');card.node_id=parent.node_id;}
    const structural=card.parent_ticket_id!==old.parent_ticket_id||card.node_id!==old.node_id||card.archived!==old.archived;
    if(structural&&(active(old.project_id,affected)||parent&&active(old.project_id,new Set([parent.id]))))throw new CommandError(409,'ACTIVE_EXECUTION');
    if(!visibleNode(card.node_id,tree))throw new CommandError(409,'ARCHIVED');
    const definitionChanged=card.work_branch!==old.work_branch||!sameJSON(card.definition,old.definition)||card.title!==old.title||card.completion_gate!==old.completion_gate;
    if(definitionChanged&&['done','cancelled'].includes(old.state))throw new CommandError(409,'CAPABILITY_UNAVAILABLE');
    if(definitionChanged){card.task_version++;card.closure_valid=false;}
    all.set(card.id,card);validateGraph(all);
    if(structural)for(const id of affected){const descendant=all.get(id)!;if(id!==card.id){descendant.node_id=card.node_id;descendant.row_version++;}save(descendant);}
    else save(card);
    if(('session_id' in input||'assignee' in input)&&card.session_id){ticketSessions(store).link(card.id,card.session_id,new Date(clock()).toISOString());audit(card.project_id,card.id,'ticket.session_linked',{target_session_id:card.session_id});}
    if(input.position!==undefined){const peers=ordered([...all.values()].filter(c=>c.parent_ticket_id===card.parent_ticket_id&&c.node_id===card.node_id&&c.state===card.state&&c.board_column===card.board_column&&!c.archived));peers.forEach((value,index)=>{const position=(index+1)*1024;if(value.position!==position){value.position=position;if(value.id!==card.id)value.row_version++;save(value);}});}
    if(structural||definitionChanged)invalidateMany([old.parent_ticket_id,card.parent_ticket_id],all);
    if(old.completion_gate==='merged'&&card.completion_gate==='work_completed'&&!structural&&
       [...all.values()].some(child=>child.parent_ticket_id===card.id)&&
       old.title===card.title&&old.work_branch===card.work_branch&&sameJSON(old.definition,card.definition))
      audit(card.project_id,card.id,'ticket.merge_requirement_removed',{previous_task_version:old.task_version,task_version:card.task_version});
    if(definitionChanged)audit(card.project_id,card.id,'context.invalidated',{task_version:card.task_version,previous_task_version:old.task_version});
    audit(old.project_id,card.id,'ticket.updated',{before_parent:old.parent_ticket_id,parent_ticket_id:card.parent_ticket_id,archived:card.archived,task_version:card.task_version,etag:card.etag});return card;
  }));
  app.post<{Params:{id:string};Body:Transition}>('/tickets/:id/transition',{schema:{params,body:{$ref:'TransitionRequest#'},response:{200:{$ref:'TicketResponse#'}}}},async(request,reply)=>command(store,request,reply,200,()=>{
    const card=cardById(request.params.id);match(request,card.etag);project(card.project_id,true);
    const all=cards(card.project_id),tree=nodes(card.project_id),input=request.body;if(cancelledAncestor(card,all))throw new CommandError(409,'INVALID_SCOPE',{field:'parent_ticket_id'});
    if(!visibleCard(card,all,tree))throw new CommandError(409,'ARCHIVED');
    if(active(card.project_id,subtree(card.id,all,cardParent)))throw new CommandError(409,'ACTIVE_EXECUTION');
    const from=card.state;
    const reason=()=>{if(!input.reason?.trim())throw new CommandError(422,'VALIDATION_FAILED',{field:'reason'});};
    const invalid=()=>{throw new CommandError(409,'VALIDATION_FAILED');};
    switch(input.action){
      case 'prepare':if(!['backlog','todo'].includes(from))invalid();card.state='todo';break;
      case 'block_before_start':
        if(from!=='todo')invalid();reason();if(!input.unblock_condition?.trim())throw new CommandError(422,'VALIDATION_FAILED',{field:'unblock_condition'});
        card.state='blocked';card.attention={kind:'missing_resource',summary:input.reason!.trim()};break;
      case 'unblock_before_start':{
        if(from!=='blocked')invalid();
        const last=db.prepare("SELECT payload FROM hierarchy_events WHERE object_id=? AND action='ticket.transitioned' ORDER BY sequence DESC LIMIT 1").get(card.id);
        if(!last||JSON.parse(String(last.payload)).action!=='block_before_start')invalid();card.state='todo';card.attention={kind:'none',summary:''};break;
      }
      case 'cancel':if(['done','cancelled'].includes(from))invalid();reason();card.state='cancelled';card.closure_valid=false;card.attention={kind:'none',summary:''};break;
      case 'reopen':if(!['done','cancelled'].includes(from))invalid();reason();card.state='todo';card.closure_valid=false;card.attention={kind:'none',summary:''};break;
    }
    card.board_column='todo';if(card.state!==from)card.position=Math.max(0,...[...all.values()].filter(c=>c.id!==card.id&&c.parent_ticket_id===card.parent_ticket_id&&c.node_id===card.node_id&&c.state===card.state&&c.board_column===card.board_column).map(c=>c.position))+1024;card.row_version++;all.set(card.id,card);save(card);
    if(['reopen','cancel'].includes(input.action))invalidate(card.parent_ticket_id,all);
    if(input.action==='reopen')for(const dependent of all.values())if(dependent.definition.depends_on_ids.includes(card.id)){
      dependent.attention={kind:'context_changed',summary:'依赖已变更，待核对'};dependent.row_version++;save(dependent);
      audit(card.project_id,dependent.id,'dependency.changed',{dependency_id:card.id});
    }
    audit(card.project_id,card.id,'ticket.transitioned',{action:input.action,from,to:card.state,reason:input.reason?.trim()??null,unblock_condition:input.unblock_condition?.trim()??null,source:'owner'});return card;
  }));

  return {createTicket,cardById,cards,ready,save,audit,invalidate,validateGraph,visibleCard,nodes};

}
