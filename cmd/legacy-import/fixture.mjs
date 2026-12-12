import {readFileSync, writeFileSync} from 'node:fs';
import {backup} from 'node:sqlite';
import {exportFixture} from '../../apps/api/test/export-fixture.ts';

const cleanups = [];
try {
  const f = await exportFixture({after: fn => cleanups.push(fn)});
  const path = process.argv[2];
  await backup(f.store.db, path);
  const bytes = readFileSync(path);
  const offset = bytes.indexOf(f.bytes);
  if (offset < 0) throw new Error('fixture image not found');
  bytes[offset] ^= 1;
  writeFileSync(path + '.blob', bytes, {flag:'wx',mode:0o600});
  f.store.db.exec("UPDATE tickets SET record=json_set(record,'$.parent_ticket_id','missing') WHERE json_extract(record,'$.parent_ticket_id') IS NOT NULL");
  await backup(f.store.db, path + '.parent');
} finally {
  for (const fn of cleanups.reverse()) await fn();
}
