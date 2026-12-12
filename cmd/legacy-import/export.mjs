// Input must be an offline SQLite backup, never the running service's database.
import {historicalClaims,offlineLimit} from '../../internal/adapters/legacy/migration-history.mjs';
import {containsCredential} from '../../internal/adapters/legacy/credential-scan.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {migrations} from '../../apps/api/src/local/store.ts';
import {readExportSnapshot, exportBundle, validateExportImages} from '../../apps/api/src/local/export-read.ts';
import {validateImportGraph} from '../../apps/api/src/local/import-graph.ts';
import {exportTableInventory} from '../../apps/api/src/local/export-inventory.ts';

function snapshot(path, projectId) {
  if (projectId !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) throw Error('project');
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON');
    const versions = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    if (db.prepare('PRAGMA user_version').get().user_version !== migrations.length ||
        versions.length !== migrations.length || versions.some(({version,checksum},i) =>
          version !== migrations[i].version ||
          checksum !== createHash('sha256').update(migrations[i].sql).digest('hex'))) {
      throw new Error('schema');
    }
    const orphans = [];
    for (const row of db.prepare('PRAGMA foreign_key_check').iterate()) {
      if (orphans.length === 100) break;
      orphans.push({table:Object.hasOwn(exportTableInventory,row.table) ? row.table : 'other',
        rowid:row.rowid, foreign_key:row.fkid});
    }
    if (orphans.length) return {orphans};
    const identity = db.prepare('SELECT owner_id,workspace_id FROM local_identity WHERE singleton=1').get();
    const result = readExportSnapshot({db,identity},projectId,historicalClaims,offlineLimit);
    if (projectId) {
      // The projection already filters events, sessions and shared identities.
      const {payload} = result;
      if (payload.projects.length !== 1 || payload.projects[0].id !== projectId) throw Error('scope');
      for (const table of ['tickets','executions','context_snapshots','completions']) {
        const collection = table === 'context_snapshots' ? 'contexts' : table;
        const column = table === 'tickets' ? 'id' : 'ticket_id';
        const expected = db.prepare(`SELECT count(*) n FROM ${table} WHERE ${column} IN
          (SELECT id FROM tickets WHERE project_id=?)`).get(projectId).n;
        if (expected !== payload[collection].length) throw Error('scope');
      }
      return {...result,orphans};
    }
    // Catch rows omitted by project-scoped joins even on schemas without a physical FK.
    const tables = ['projects','tickets','attachments','specs','spec_revisions',
      'instructions','instruction_revisions','project_activity','project_references','executions'];
    for (const name of tables) {
      const collection = ({project_activity:'events',project_references:'references'})[name] ?? name;
      const count = db.prepare('SELECT count(*) AS n FROM ' + name).get().n;
      if (count !== result.payload[collection].length) orphans.push({table:name,source:count,exported:result.payload[collection].length});
    }
    const tickets = new Map(result.payload.tickets.map(t => [t.id,t.project_id]));
    for (const [ordinal,t] of result.payload.tickets.entries()) {
      if (t.parent_ticket_id && tickets.get(t.parent_ticket_id) !== t.project_id && orphans.length < 100)
        orphans.push({table:'tickets',relation:'parent_ticket_id',ordinal});
    }
    return {...result,orphans};
  } finally {
    db.close();
  }
}

try {
  if (process.argv.length !== 3 && (process.argv.length !== 5 || process.argv[3] !== '--project')) throw Error('arguments');
  const {payload,images,orphans} = snapshot(process.argv[2],process.argv[4]);
  if (orphans.length) {
    console.error(JSON.stringify({orphans}));
    process.exitCode = 1;
  } else {
    if (containsCredential(payload)) throw new Error('credential');
    await validateExportImages(images);
    validateImportGraph(payload,historicalClaims);
    process.stdout.write(JSON.stringify(exportBundle(payload,new Date().toISOString(),offlineLimit)));
  }
} catch (error) {
  // Never print source data, paths or driver diagnostics.
  const field = error.details?.field;
  const relation = typeof field === 'string' && /^[a-z_.]{1,80}$/.test(field) ? field : undefined;
  console.error(JSON.stringify({error:error.message === 'credential' ? 'Credential material rejected' : 'Invalid SQLite backup, orphan or checksum failure',relation}));
  process.exitCode = 1;
}
