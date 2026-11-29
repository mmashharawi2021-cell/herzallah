import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { allocateFifoAging, groupSupplierOrders, REPORT_IDS } from '../src/services/reports';

let dir:string;let db:Db;let sqlite:Database.Database;let app:FastifyInstance;
let owner:{authorization:string};let cashier:{authorization:string};
const today=()=>new Date().toLocaleDateString('en-CA');

beforeEach(async()=>{
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'herzallah-reports-'));({db,sqlite}=openDb(path.join(dir,'shop.db')));seedDemo(db);app=buildApp(db);
  const users=(await app.inject('/api/auth/users')).json<{id:number;role:string}[]>();
  const login=async(role:'owner'|'cashier')=>{const response=await app.inject({method:'POST',url:'/api/auth/login',payload:{userId:users.find(u=>u.role===role)!.id,pin:DEFAULT_PINS[role]}});return{authorization:`Bearer ${response.json().token}`}};
  owner=await login('owner');cashier=await login('cashier');
});
afterEach(async()=>{await app.close();sqlite.close();fs.rmSync(dir,{recursive:true,force:true})});
const report=(id:string,headers=owner,query='')=>app.inject({url:`/api/reports/${id}?${query}`,headers});

describe('reports',()=>{
  it('groups reorder suggestions by the last supplier for WhatsApp ordering',()=>{
    expect(groupSupplierOrders([
      {supplierId:1,supplier:'شركة حبوش',name:'صنف أ',cartons:4,unitName:'كرتونة'},
      {supplierId:1,supplier:'شركة حبوش',name:'صنف ب',cartons:2,unitName:'كرتونة'},
      {supplierId:2,supplier:'مورد آخر',name:'صنف ج',cartons:1,unitName:'جالون'},
    ])).toEqual([
      {supplierId:1,supplier:'شركة حبوش',items:[{name:'صنف أ',cartons:4,unitName:'كرتونة'},{name:'صنف ب',cartons:2,unitName:'كرتونة'}]},
      {supplierId:2,supplier:'مورد آخر',items:[{name:'صنف ج',cartons:1,unitName:'جالون'}]},
    ]);
  });
  it('allocates credits FIFO across partial receipts, returns, and clearing entries into exact age buckets',async()=>{
    expect(allocateFifoAging([
      {date:'2026-07-01',debit:10_000,credit:0},{date:'2026-09-01',debit:20_000,credit:0},
      {date:'2026-09-05',debit:0,credit:15_000},{date:'2026-10-01',debit:0,credit:10_000},
      {date:'2026-10-05',debit:0,credit:2_000},{date:'2026-10-15',debit:30_000,credit:0},{date:'2026-11-20',debit:40_000,credit:0},
    ],'2026-11-28')).toEqual({current:40_000,days31:30_000,days61:3_000,days90:0,total:73_000});
    const userId=sqlite.prepare("SELECT id FROM users WHERE role='cashier'").pluck().get() as number;
    sqlite.prepare("INSERT INTO customers(code,name,name_normalized,price_tier,credit_limit,is_walk_in,active) VALUES('CTEST','اختبار أعمار','اختبار اعمار','retail',100000,0,1)").run();
    const customerId=sqlite.prepare("SELECT id FROM customers WHERE code='CTEST'").pluck().get() as number;
    const entries=[['2026-07-01','sale',10000,0],['2026-09-01','sale',20000,0],['2026-09-05','receipt',0,15000],['2026-10-01','clearing',0,10000],['2026-10-05','sale_return',0,2000],['2026-10-15','sale',30000,0],['2026-11-20','sale',40000,0]] as const;
    const insert=sqlite.prepare('INSERT INTO party_ledger(party_type,party_id,date,doc_type,debit,credit,user_id) VALUES(?,?,?,?,?,?,?)');
    for(const [date,type,debit,credit]of entries)insert.run('customer',customerId,date,type,debit,credit,userId);
    const response=await report('debt-aging',owner,'from=2026-11-01&to=2026-11-28');expect(response.statusCode).toBe(200);
    expect(response.json().rows.find((x:{code:string})=>x.code==='CTEST')).toMatchObject({current:40000,days31:30000,days61:3000,days90:0,total:73000});
  });

  it('uses locked line COGS, sales returns, expenses, and stock adjustments in P&L',async()=>{
    const date=today();const response=await report('profit-loss',owner,`from=${date}&to=${date}`);expect(response.statusCode).toBe(200);const data=response.json();
    const sales=sqlite.prepare("SELECT COALESCE(SUM(total),0) FROM sales_invoices WHERE status='posted'").pluck().get() as number;
    const cogs=sqlite.prepare("SELECT COALESCE(SUM(x.cogs),0) FROM sales_invoice_items x JOIN sales_invoices i ON i.id=x.invoice_id WHERE i.status='posted'").pluck().get() as number;
    const returns=sqlite.prepare('SELECT COALESCE(SUM(total),0) FROM sales_returns').pluck().get() as number;
    const restocked=sqlite.prepare('SELECT COALESCE(SUM(cogs),0) FROM sales_return_items WHERE to_damaged=0').pluck().get() as number;
    const expenses=sqlite.prepare('SELECT COALESCE(SUM(amount),0) FROM expenses WHERE date=?').pluck().get(date) as number;
    const adjustments=0-(sqlite.prepare("SELECT COALESCE(SUM(value),0) FROM stock_movements WHERE type IN ('damage','count','cost_variance')").pluck().get() as number);
    expect(data.summary).toMatchObject({sales,returns,cogs:cogs-restocked,expenses,adjustments,netProfit:sales-returns-(cogs-restocked)-expenses-adjustments});
    expect(data.rows.map((x:{tier:string})=>x.tier)).toEqual(expect.arrayContaining(['مفرق','جملة','جملة الجملة']));
  });

  it('enforces sensitive report RBAC and strips cost and profit fields from cashier results and exports',async()=>{
    for(const id of ['profit-loss','inventory']){
      expect((await report(id,cashier)).statusCode).toBe(403);
      expect((await app.inject({url:`/api/reports/${id}.xlsx`,headers:cashier})).statusCode).toBe(403);
    }
    const top=await report('top-performance',cashier);expect(top.statusCode).toBe(200);expect(top.json().columns.map((c:{key:string})=>c.key)).not.toContain('profit');expect(JSON.stringify(top.json().rows)).not.toMatch(/profit|cogs|cost/i);
    const movement=await report('item-movement',cashier);expect(JSON.stringify(movement.json())).not.toMatch(/valueAfter|"value"/);
  });

  it('serves every report with the common date contract and exports every permitted report as RTL xlsx',async()=>{
    for(const id of REPORT_IDS){
      const response=await report(id);expect(response.statusCode,`${id} JSON`).toBe(200);expect(response.json()).toMatchObject({id,from:expect.any(String),to:expect.any(String),columns:expect.any(Array),rows:expect.any(Array)});
      const excel=await app.inject({url:`/api/reports/${id}.xlsx`,headers:owner});expect(excel.statusCode,`${id} Excel`).toBe(200);expect(excel.headers['content-type']).toContain('spreadsheetml');expect(excel.rawPayload.subarray(0,2).toString()).toBe('PK');
    }
    const response=await app.inject({url:'/api/reports/profit-loss.xlsx',headers:owner});const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(response.rawPayload as unknown as ArrayBuffer);const sheet=workbook.worksheets[0]!;
    expect(sheet.views[0]).toMatchObject({rightToLeft:true,state:'frozen',ySplit:3});
    expect(sheet.getColumn(3).numFmt).toBe('#,##0.00 "₪"');
    expect(sheet.getCell(4,3).value).toBe((sqlite.prepare("SELECT SUM(total) FROM sales_invoices WHERE status='posted' AND price_tier='retail'").pluck().get() as number)/100);
  },30_000);
});
