// Isolated M1 codec and schema bridge. No listener or production store.
// Reserve exits 42/43 for confirmed input failures. Runtime errors propagate.
import {containsCredential} from './credential-scan.mjs';
import {historicalClaims,migrationSchemas,offlineLimit} from './migration-history.mjs';
import Fastify from 'fastify';
import {readFileSync} from 'node:fs';
import {CommandError} from '../../../apps/api/src/local/commands.ts';
import {exportSchemas} from '../../../apps/api/src/local/export-schema.ts';
import {validateImportGraph} from '../../../apps/api/src/local/import-graph.ts';
import {projectMarkdown} from '../../../apps/api/src/local/export-project.ts';
import {validateImage} from '../../../apps/api/src/local/image.ts';

const raw = readFileSync(0);
const mode = process.argv[2];
if (mode === 'image') {
  try {
    const {width,height,frames} = await validateImage(raw, process.argv[3]);
    process.stdout.write(JSON.stringify({width,height,frames}));
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    process.exitCode = error.status === 413 ? 43 : 42;
  }
} else {
  const app = Fastify({bodyLimit:mode === "migration" ? offlineLimit : 10*1024*1024,ajv:{customOptions:{removeAdditional:false,coerceTypes:false,useDefaults:false}}});
  for (const [name,schema] of Object.entries(mode === 'migration' ? migrationSchemas(exportSchemas) : exportSchemas)) app.addSchema({...schema,$id:name});
  app.setErrorHandler((error,request,reply)=>{
    if (error instanceof CommandError) return reply.code(error.status).send();
    return reply.send(error);
  });
  app.post('/', {schema:{body:{$ref:'ExportBundle#'}}}, (request,reply) => {
    if (mode === 'migration' && containsCredential(request.body)) return reply.code(422).send();
    validateImportGraph(request.body.payload,mode === 'migration' ? historicalClaims : undefined);
    return mode === 'markdown' ? projectMarkdown(request.body.payload) : 'valid';
  });
  const result = await app.inject({method:'POST',url:'/',headers:{'content-type':'application/json'},payload:raw});
  await app.close();
  if (result.statusCode === 200) process.stdout.write(result.rawPayload);
  else if (result.statusCode === 413) process.exitCode = 43;
  else if ([400,422].includes(result.statusCode)) process.exitCode = 42;
  else process.exitCode = 1;
}
