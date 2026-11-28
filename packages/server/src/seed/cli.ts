/**
 * Usage:
 *   npm run seed -w @herzallah/server -- <db-file>          seed demo data (idempotent)
 *   npm run seed -w @herzallah/server -- <db-file> --clear  wipe demo data, keep defaults
 */
import { openDb } from '../db/client';
import { DEFAULT_PINS } from './defaults';
import { seedDemo } from './demo';
import { clearDemoData } from './reset';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('حدد مسار ملف قاعدة البيانات، مثلاً: data/shop.db');
  process.exit(1);
}
const { db, sqlite } = openDb(file);
try {
  if (flag === '--clear') {
    clearDemoData(db);
    console.log('تم مسح البيانات التجريبية.');
  } else {
    const r = seedDemo(db);
    console.log(r.skipped ? 'البيانات التجريبية موجودة مسبقاً — لم يتغير شيء.' : `تمت التهيئة — الأصناف: ${r.products} · فواتير الشراء: ${r.purchases} · فواتير المبيعات: ${r.sales}`);
    console.log(`رموز الدخول المبدئية: المالك ${DEFAULT_PINS.owner} — الكاشير ${DEFAULT_PINS.cashier} (غيّرها من الإعدادات).`);
  }
} finally {
  sqlite.close();
}
