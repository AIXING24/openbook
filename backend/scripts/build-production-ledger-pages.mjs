import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const output=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../.pages-ledger-output/',import.meta.url));
await mkdir(output,{recursive:true});
await build({entryPoints:[fileURLToPath(new URL('../production-ledger-worker.mjs',import.meta.url))],
  bundle:true,format:'esm',platform:'browser',target:'es2022',outfile:resolve(output,'_worker.js')});
await writeFile(resolve(output,'_routes.json'),JSON.stringify({version:1,include:['/*'],exclude:[]})+'\n');
console.log(JSON.stringify({directory:output,bundle:'_worker.js'}));
