export const offlineLimit = 64 * 1024 * 1024;

// Only the offline migration supplies this projection. Leave the source
// event untouched. An explicit but unknown session must still fail closed.
export function historicalClaims(payload) {
  const tickets = new Map(payload.tickets.map(t => [t.id, t]));
  const sessions = new Map(payload.sessions.map(s => [s.id, s]));
  // Export builds principals after assignment history. The import pass
  // has the complete principal inventory and also verifies actor kind.
  const principals = new Map(payload.principals.map(p => [p.id, p.kind]));
  const executions = new Map();
  for (const e of payload.executions) {
    const key = e.ticket_id + '/' + e.assignment_epoch;
    // Multiple runs in this epoch cannot establish a unique claim.
    executions.set(key, executions.has(key) ? null : e);
  }
  // A later claim can link an additional participant without reassigning
  // the ticket. Compare the initial binding by sequence, not array order.
  const first = new Map();
  for (const event of payload.hierarchy_events) {
    if (!['ticket.claimed','execution.handed_off','execution.started'].includes(event.action)) continue;
    const key = event.object_id + '/' + event.payload.assignment_epoch;
    first.set(key,Math.min(first.get(key) ?? Infinity,event.sequence));
  }
  return event => {
    const detail = event.payload;
    const owner = detail.source === 'owner';
    if (event.action !== 'ticket.claimed' || (!owner && detail.source !== 'session') ||
        event.actor_id !== detail.actor_id ||
        (principals.size > 0 && principals.get(event.actor_id) !== (owner ? 'owner' : 'agent')) ||
        !Number.isSafeInteger(detail.assignment_epoch)) return;
    const t = tickets.get(event.object_id);
    if (!t || t.project_id !== event.project_id || detail.assignment_epoch > t.assignment_epoch) return;
    const key = event.object_id + '/' + detail.assignment_epoch;
    const explicit = detail.target_session_id ?? detail.session_id;
    if (explicit != null) {
      const session = sessions.get(explicit);
      if (!session || session.project_id !== t.project_id ||
          (detail.session_id != null && detail.session_id !== explicit) ||
          (!owner && event.actor_id !== session.agent_id)) return;
      if (first.get(key) === event.sequence && t.assignment_epoch === detail.assignment_epoch &&
          (t.session_id !== explicit || t.assignee?.kind !== 'agent' || t.assignee.id !== session.agent_id)) return;
      return explicit;
    }
    if (!owner || first.get(key) !== event.sequence) return;
    const e = executions.get(key);
    const s = sessions.get(e?.session_id);
    if (!e || !s || s.project_id !== t.project_id ||
        t.assignment_epoch !== detail.assignment_epoch || t.session_id !== s.id ||
        t.assignee?.kind !== 'agent' || t.assignee.id !== s.agent_id || e.actor_id !== s.agent_id ||
        !(Date.parse(e.started_at) >= Date.parse(event.created_at))) return;
    return s.id;
  };
}

// Extend only the historical action that actually emitted each field.
// Retain the closed payload schema for every other event and the live API.
export function migrationSchemas(base) {
  const schemas = structuredClone(base);
  const uuid = {type:'string',format:'uuid'};
  const hierarchy = schemas.ExportHierarchyEvent;
  const identity = schemas.ExportIdentityEvent;
  function extend(schema, variants) {
    const original = schema.properties.payload;
    let fallback = {properties:{payload:original}};
    for (const [action, fields] of Object.entries(variants)) {
      const properties = {...original.properties,...fields};
      fallback = {
        if:{properties:{action:{const:action}}},
        then:{properties:{payload:{...original,properties}}},
        else:fallback
      };
    }
    schema.properties.payload = {type:'object'};
    schema.allOf = [...(schema.allOf ?? []),fallback];
  }
  extend(hierarchy,{
    'tickets.reordered':{
      board_column:schemas.ExportTicket.properties.board_column,
      ordered_ids:{type:'array',maxItems:5000,items:uuid,uniqueItems:true}
    },
    'maintenance.stale_execution_pointer_repaired':{
      request_id:uuid, before:uuid, after:{type:'null'},
      stopped_execution_state:{const:'stopped'}, backup_file:{type:'string',maxLength:1024},
      source:{const:'user_authorized_maintenance'}
    }
  });
  extend(identity,{
    'codex.permissions_updated':{
      scopes:{type:'array',uniqueItems:true,items:{enum:['read','plan:write','claim','execution:start',
        'execution:report','execution:complete','project:create','instruction:publish','review:write']}}
    }
  });
  return schemas;
}
