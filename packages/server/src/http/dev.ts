/** Dev entry: `npm run dev -w @herzallah/server` → API on http://127.0.0.1:4317 using data/demo.db (seeded on first run). */
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../db/client';
import { seedDemo } from '../seed/demo';
import { startServer } from './server';

const file = path.resolve(process.argv[2] ?? '../../data/demo.db');
fs.mkdirSync(path.dirname(file), { recursive: true });
{
  const { db, sqlite } = openDb(file);
  seedDemo(db); // idempotent
  sqlite.close();
}
const app = await startServer({ dbFile: file, logger: true });
console.log(`API جاهز على http://127.0.0.1:4317 — قاعدة البيانات: ${file}`);
process.on('SIGINT', () => void app.close().then(() => process.exit(0)));
