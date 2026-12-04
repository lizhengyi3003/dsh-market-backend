import {mkdir, writeFile} from 'node:fs/promises';
import {createApp} from '../src/app.js';

const {app, doc} = await createApp(false);
await mkdir('docs', {recursive: true});
await writeFile('docs/openapi.json', JSON.stringify(doc, null, 2) + '\n');
await app.close();
console.log('Wrote docs/openapi.json');
