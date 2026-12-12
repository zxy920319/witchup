// Scan decoded data, including nested event payloads. Never echo a match.
// UUID token_id references are historical evidence and are intentionally allowed.
const forbidden = new Set([
  'tokensecret','tokenhash','verifier','password','accesstoken','refreshtoken',
  'privatekey','signingkey','backupkey','dpapi','dpapiciphertext','sessioncookie',
  'secret','bearertoken','apikey','clientsecret','dpapiblob','agenttokens','sessioncredentials','ownersessions'
]);
const marker = /(?:acb|acs|wu2)_[0-9a-f]{64}|AQAAANCMnd8BFdERjHoAwE\/Cl\+[s-v]|01000000d08c9ddf0115d1118c7a00c04fc297eb|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i;
const dpapi = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb','hex');

export function containsCredential(value) {
  if (typeof value === 'string') return marker.test(value);
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsCredential);
  for (const [name,item] of Object.entries(value)) {
    if (marker.test(name) || forbidden.has(name.toLowerCase().replace(/[-_]/g,''))) return true;
    if (name === 'content_base64' && typeof item === 'string') {
      const bytes = Buffer.from(item,'base64');
      if (bytes.includes(dpapi) || marker.test(bytes.toString('latin1'))) return true;
      continue;
    }
    if (containsCredential(item)) return true;
  }
  return false;
}
