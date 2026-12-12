import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {localFixture} from './local-fixture.ts';
import type {LocalOptions} from '../src/local/app.ts';
export const definition={description:'Work against recorded requirements',scope:[],out_of_scope:[],acceptance:[{id:'AC-1',text:'Proof',required:true}],spec_ids:[],depends_on_ids:[],resource_scopes:[]};
export async function participantFixture(t:Parameters<typeof localFixture>[0],options:Partial<LocalOptions>={},configure?:Parameters<typeof localFixture>[2]){
 const f=await localFixture(t,Date.now,configure,options),project=(await f.write('POST','/projects',{name:'Participants',key:'PART',default_ticket_type:'general'})).json().data;
 let inst=(await f.read('/projects/'+project.id+'/instruction')).json().data;inst=(await f.write('PATCH','/projects/'+project.id+'/instruction',{body:'Current project rules'},inst.etag)).json().data;await f.write('POST','/projects/'+project.id+'/instruction/publish',{change_note:'v1'},inst.etag);
 const agent=(await f.write('POST','/agents',{name:'Codex'})).json().data;
 const token=(await f.write('POST','/agents/'+agent.id+'/tokens',{project_grants:[{project_id:project.id,scopes:['read','claim','execution:start','execution:report','execution:complete','plan:write']}]})).json().data;
 const sessions:any[]=[],secrets:string[]=[];
 for(let i=0;i<2;i++){const bound=await f.app.inject({method:'POST',url:'/api/v1/local/agent/bind',headers:{host:f.headers.host,origin:f.headers.origin,authorization:'Bearer '+token.token_secret},payload:{session_key:'CODEX_THREAD_ID:'+randomUUID(),project_id:project.id}});assert.equal(bound.statusCode,200,bound.body);const cred=bound.json().data;sessions.push((await f.read('/sessions/'+cred.session_id)).json().data);secrets.push(cred.token_secret);}
 async function card(title='Work'){const res=await f.write('POST','/projects/'+project.id+'/tickets',{title,type:'general',definition,completion_gate:'work_completed',priority:'P2'});assert.equal(res.statusCode,201,res.body);return res.json().data;}
 const read=(i:number,path:string)=>f.app.inject({url:'/api/v1'+path,headers:{host:f.headers.host,origin:f.headers.origin,authorization:'Bearer '+secrets[i]}});
 const post=(i:number,path:string,body:object,etag?:string,method:'POST'|'PATCH'='POST')=>f.app.inject({method,url:'/api/v1'+path,headers:{host:f.headers.host,origin:f.headers.origin,authorization:'Bearer '+secrets[i],'idempotency-key':randomUUID(),'x-planning-reason':encodeURIComponent('Report user-authorized work'),...(etag?{'if-match':etag}:{})},payload:body});
 async function start(i:number,id:string,workspace='work-'+i){let c=(await f.read('/tickets/'+id)).json().data,snapshot=(await read(i,'/tickets/'+id+'/context')).json().data;const claim=await post(i,'/tickets/'+id+'/claim',{session_id:sessions[i].id,expected_assignment_epoch:c.assignment_epoch,snapshot_id:snapshot.snapshot_id},c.etag);assert.equal(claim.statusCode,201,claim.body);c=claim.json().data;snapshot=(await read(i,'/tickets/'+id+'/context')).json().data;const res=await post(i,'/tickets/'+id+'/start',{expected_assignment_epoch:c.assignment_epoch,snapshot_id:snapshot.snapshot_id,workspace_report:{host_label:'host',workspace_label:workspace,workspace_mode:'filesystem',checks_summary:'Independent workspace checked'}},c.etag);assert.equal(res.statusCode,201,res.body);return res.json().data;}
 return {...f,ownerRead:f.read,project,agent,token,sessions,card,read,post,start};
}
