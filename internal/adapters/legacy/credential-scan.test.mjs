import test from 'node:test';
import assert from 'node:assert/strict';
import {containsCredential} from './credential-scan.mjs';

test('rejects credential fields and synthetic secrets embedded in text and binary payloads', () => {
  for (const prefix of ['acb_', 'acs_', 'wu2_']) {
    const secret = prefix + 'a'.repeat(64);
    assert.ok(containsCredential([{payload:{note:'before ' + secret + ' after'}}]));
    assert.ok(containsCredential({content_base64:Buffer.from(secret).toString('base64')}));
  }
  for (const field of ['token_secret','Verifier','backup-key','DPAPI_ciphertext','accessToken','token_hash'])
    assert.ok(containsCredential({history:[{[field]:'synthetic'}]}));
  const header = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb','hex');
  for (const byte of [0,64,128,192]) {
    const blob = Buffer.concat([header,Buffer.of(byte)]);
    assert.ok(containsCredential(blob.toString('base64')));
    assert.ok(containsCredential({content_base64:Buffer.concat([Buffer.of(1),blob]).toString('base64')}));
  }
  assert.equal(containsCredential({token_id:'history',sha256:'a'.repeat(64),note:'DPAPI reissue required'}),false);
});
