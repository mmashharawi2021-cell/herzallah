import fs from 'node:fs';
import path from 'node:path';

const source = path.resolve('../web/dist');
const target = path.resolve('web');
if (!fs.existsSync(source)) throw new Error(`Web build not found: ${source}`);
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(source, target, { recursive: true });
