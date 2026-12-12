import {readFileSync, writeFileSync} from 'node:fs';
import {backup} from 'node:sqlite';
import {exportFixture} from '../../apps/api/test/export-fixture.ts';

const cleanups = [];
try {
  const f = await exportFixture({after: fn => cleanups.push(fn)});
  // Model an old workspace restored under a different owner. All original
  // revision authors are now historical principals.
  const owner = f.store.identity.owner_id;
  f.store.db.prepare("INSERT INTO historical_principals VALUES (?,?)").run(owner,
    JSON.stringify({id:owner,kind:'owner',display_name:'Historical owner',historical_only:true}));
  f.store.db.prepare("UPDATE local_identity SET owner_id=?").run(crypto.randomUUID());
  f.store.db.exec("UPDATE instructions SET draft_body=NULL; UPDATE specs SET draft_body=NULL");
  const path = process.argv[2];
  await backup(f.store.db, path);
  const bytes = readFileSync(path);
  const offset = bytes.indexOf(f.bytes);
  if (offset < 0) throw new Error('fixture image not found');
  bytes[offset] ^= 1;
  writeFileSync(path + '.blob', bytes, {flag:'wx',mode:0o600});
  // A synthetic legacy token pasted into user content must stop export.
  f.store.db.prepare('UPDATE projects SET description=? WHERE id=?').run(f.token.token_secret,f.p.id);
  await backup(f.store.db, path + '.credential');
  f.store.db.exec("UPDATE tickets SET record=json_set(record,'$.parent_ticket_id','missing') WHERE json_extract(record,'$.parent_ticket_id') IS NOT NULL");
  await backup(f.store.db, path + '.parent');
} finally {
  for (const fn of cleanups.reverse()) await fn();
}
