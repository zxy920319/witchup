import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {exportSchemas} from '../../../apps/api/src/local/export-schema.ts';
import {derivedAssignments} from '../../../apps/api/src/local/export-derived.ts';
import {historicalClaims, migrationSchemas} from './migration-history.mjs';

function example() {
  const project_id = randomUUID(), id = randomUUID(), session_id = randomUUID();
  const agent_id = randomUUID(), owner = randomUUID(), assignment_epoch = 1;
  return {
    tickets:[{id,project_id,session_id,assignment_epoch,assignee:{kind:'agent',id:agent_id}}],
    sessions:[{id:session_id,project_id,agent_id}],
    executions:[{id:randomUUID(),ticket_id:id,session_id,assignment_epoch,actor_id:agent_id,started_at:'2026-12-11T12:01:00Z'}],
    hierarchy_events:[{action:'ticket.claimed',sequence:1,project_id,object_id:id,
      actor_id:owner,created_at:'2026-12-11T12:00:00Z',
      payload:{assignment_epoch,actor_id:owner,source:'owner',session_id:null}}],
    principals:[{id:owner,kind:'owner'}]
  };
}

test('migration uniquely corroborates a historical claim and preserves the event', () => {
  const p = example(), original = structuredClone(p);
  assert.throws(() => derivedAssignments(p, () => 'agent'), /CHECKSUM_MISMATCH/);
  const [row] = derivedAssignments(p, () => 'agent', historicalClaims);
  assert.equal(row.session_id,p.sessions[0].id);
  assert.deepEqual(row.assignee,p.tickets[0].assignee);
  assert.deepEqual(p,original);
  p.hierarchy_events[0].payload.target_session_id = p.sessions[0].id;
  p.executions = [];
  assert.deepEqual(derivedAssignments(p, () => 'agent', historicalClaims),[row]);
});

test('missing or contradictory evidence never supplies a session', () => {
  for (const change of [
    p => p.executions.pop(),
    p => p.executions.push({...p.executions[0],id:randomUUID()}),
    p => p.executions[0].assignment_epoch++,
    p => p.executions[0].actor_id = randomUUID(),
    p => p.executions[0].started_at = '2026-12-11T11:00:00Z',
    p => p.tickets[0].session_id = null,
    p => p.sessions[0].project_id = randomUUID(),
    p => p.principals[0].kind = 'agent',
    p => p.hierarchy_events[0].payload.actor_id = randomUUID(),
    p => p.hierarchy_events[0].payload.session_id = randomUUID(),
    p => p.hierarchy_events[0].payload.target_session_id = randomUUID(),
  ]) {
    const p = example();
    change(p);
    assert.throws(() => derivedAssignments(p, () => 'agent', historicalClaims), /CHECKSUM_MISMATCH/);
  }
});

test('typed historical payload extensions are scoped to the emitting action', async t => {
  const app = Fastify({ajv:{customOptions:{removeAdditional:false,coerceTypes:false,useDefaults:false}}});
  t.after(() => app.close());
  const before = structuredClone(exportSchemas);
  const schemas = migrationSchemas(exportSchemas);
  assert.deepEqual(exportSchemas,before);
  for (const [name,schema] of Object.entries(schemas)) app.addSchema({...schema,$id:name});
  for (const type of ['Hierarchy','Identity'])
    app.post('/'+type,{schema:{body:{$ref:'Export'+type+'Event#'}}},async () => 'ok');
  const event = example().hierarchy_events[0];
  const check = async (type,action,payload,status) => {
    const body = {...event,action,payload};
    if (type === 'Identity') delete body.project_id;
    const r = await app.inject({method:'POST',url:'/'+type,payload:body});
    assert.equal(r.statusCode,status,action);
  };
  const reorder = {ordered_ids:[randomUUID()],board_column:'todo'};
  const repair = {request_id:randomUUID(),before:randomUUID(),after:null,
    stopped_execution_state:'stopped',source:'user_authorized_maintenance',backup_file:'trial.sqlite'};
  await check('Hierarchy','tickets.reordered',reorder,200);
  await check('Hierarchy','tickets.reordered',{...reorder,ordered_ids:['invalid']},400);
  await check('Hierarchy','maintenance.stale_execution_pointer_repaired',repair,200);
  await check('Hierarchy','ticket.claimed',repair,400);
  await check('Hierarchy','ticket.claimed',reorder,400);
  await check('Identity','codex.permissions_updated',{scopes:['read']},200);
  await check('Identity','codex.permissions_updated',{scopes:['owner_only']},400);
  await check('Identity','agent.created',{scopes:['read']},400);
});
