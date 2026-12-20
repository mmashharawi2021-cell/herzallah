import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_QTY } from '@herzallah/shared';
import { amount, isoDate, lineQty } from './validation';
import type { Db } from '../db/client';
import { BusinessError } from '../services/context';
import { buildImportTemplate, commitImport, exportProducts, previewImport } from '../services/excel';
import { DAMAGE_REASONS, postDamage, postStockCount, previewCount } from '../services/inventory';
import { assertNoOpenCount } from '../services/stock-counts';
import {
  createProduct, deleteCategory, enableAllProductsFractions, enableProductFractions, ensureCategory, findByBarcode, generateBarcode, getProductDetail, listCategories, listProducts,
  productMovements, renameCategory, setProductActive, updateProduct, deleteProduct, updateUnitPrices,
} from '../services/products';
import { getProductLastCosts } from '../services/purchases';

/** Catalog writes, stock adjustments and imports are owner-only; the cashier can browse (without costs). */
export function requireOwner(req: FastifyRequest) {
  if (req.user?.role !== 'owner') throw new BusinessError('هذه العملية متاحة للمالك فقط', 'auth.forbidden');
}

const money = amount;
const unitSchema = z.object({
  id: z.number().int().optional(),
  name: z.string().trim().min(1).max(40),
  factor: z.number().int().min(1),
  priceRetail: money,
  priceWholesale: money,
  priceSuperWholesale: money,
  barcodes: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  isDefaultSale: z.boolean().optional(),
  isDefaultPurchase: z.boolean().optional(),
});
const productSchema = z.object({
  name: z.string().trim().min(1).max(120),
  code: z.string().trim().max(30).optional(),
  categoryId: z.number().int().nullable().optional(),
  minStockBase: z.number().int().min(0).max(100_000_000).default(0),
  trackExpiry: z.boolean().default(false),
  purchaseCost: money.nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  units: z.array(unitSchema).min(1).max(10),
});
const countLines = z.array(z.object({
  productId: z.number().int(),
  parts: z.array(z.object({ unitId: z.number().int(), qty: z.number().int().min(0).max(MAX_QTY) })),
  expiryDate: isoDate.nullable().optional(),
})).min(1).max(2000);
const fileBody = z.object({ file: z.string().min(1) }); // base64 xlsx

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function registerCatalogRoutes(r: FastifyInstance, db: Db) {
  // ---- categories
  r.get('/api/categories', async () => listCategories(db));
  r.post('/api/categories', async (req) => {
    requireOwner(req);
    const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    return { id: ensureCategory(db, name) };
  });
  r.patch('/api/categories/:id', async (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    renameCategory(db, id, z.object({ name: z.string().max(60) }).parse(req.body).name);
    return { ok: true };
  });
  r.delete('/api/categories/:id', async (req) => {
    requireOwner(req);
    deleteCategory(db, z.object({ id: z.coerce.number().int() }).parse(req.params).id);
    return { ok: true };
  });

  // ---- products
  r.get('/api/products', async (req) => {
    const q = z.object({
      q: z.string().max(100).optional(),
      categoryId: z.coerce.number().int().optional(),
      status: z.enum(['all', 'low', 'expiring', 'inactive']).default('all'),
    }).parse(req.query);
    return listProducts(db, { ...q, role: req.user!.role });
  });
  r.get('/api/products/by-barcode/:barcode', async (req) => {
    const { barcode } = z.object({ barcode: z.string().min(1).max(40) }).parse(req.params);
    const hit = findByBarcode(db, barcode);
    if (!hit) throw new BusinessError(`لا يوجد صنف بالباركود ${barcode}`, 'barcode.not_found');
    return { ...hit, product: getProductDetail(db, hit.productId, req.user!.role) };
  });
  r.get('/api/products/:id', async (req) => getProductDetail(db, z.object({ id: z.coerce.number().int() }).parse(req.params).id, req.user!.role));
  r.get('/api/products/:id/movements', async (req) =>
    productMovements(db, z.object({ id: z.coerce.number().int() }).parse(req.params).id, req.user!.role));
  r.post('/api/products', async (req) => {
    requireOwner(req);
    return createProduct(db, productSchema.parse(req.body));
  });
  r.put('/api/products/:id', async (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    updateProduct(db, id, productSchema.parse(req.body), req.user!.id);
    return getProductDetail(db, id, 'owner');
  });
  r.delete('/api/products/:id', async (req) => {
    requireOwner(req);
    deleteProduct(db, z.object({ id: z.coerce.number().int() }).parse(req.params).id, req.user!.id);
    return { ok: true };
  });
  r.post('/api/products/:id/active', async (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    setProductActive(db, id, z.object({ active: z.boolean() }).parse(req.body).active, req.user!.id);
    return { ok: true };
  });
  r.post('/api/products/enable-fractions-all', async (req) => {
    requireOwner(req);
    const b = z.object({ subUnitName: z.string().trim().min(1).max(30).optional(), scale: z.union([z.literal(100), z.literal(1000)]).optional() }).parse(req.body ?? {});
    return enableAllProductsFractions(db, { ...b, userId: req.user!.id });
  });
  r.post('/api/products/:id/enable-fractions', async (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ subUnitName: z.string().trim().min(1).max(30).optional(), scale: z.union([z.literal(100), z.literal(1000)]).optional() }).parse(req.body ?? {});
    enableProductFractions(db, { productId: id, ...b, userId: req.user!.id });
    return getProductDetail(db, id, 'owner');
  });
  r.post('/api/barcodes/generate', async (req) => {
    requireOwner(req);
    return { barcode: generateBarcode(db) };
  });

  r.get('/api/products/:id/last-costs', async (req) => {
    requireOwner(req);
    return getProductLastCosts(db, z.object({ id: z.coerce.number().int() }).parse(req.params).id);
  });
  r.put('/api/product-units/prices/bulk', async (req) => {
    requireOwner(req);
    const body = z.object({
      updates: z.array(z.object({
        productId: z.number().int(),
        unitId: z.number().int(),
        priceRetail: money,
        priceWholesale: money,
        priceSuperWholesale: money,
      })).min(1).max(500),
    }).parse(req.body);
    const byProduct = new Map<number, { id: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number }[]>();
    for (const u of body.updates) {
      const list = byProduct.get(u.productId) ?? [];
      list.push({ id: u.unitId, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale });
      byProduct.set(u.productId, list);
    }
    db.transaction((tx) => {
      for (const [productId, units] of byProduct) {
        updateUnitPrices(tx, productId, units, req.user!.id);
      }
    });
    return { ok: true, updated: body.updates.length };
  });

  // ---- stock adjustments
  r.post('/api/stock/damage', async (req) => {
    requireOwner(req);
    const body = z.object({
      productId: z.number().int(), unitId: z.number().int(), qty: lineQty,
      reason: z.enum(DAMAGE_REASONS), batchId: z.number().int().optional(), notes: z.string().max(500).optional(),
    }).parse(req.body);
    return postDamage(db, { ...body, userId: req.user!.id });
  });
  r.post('/api/stock/count/preview', async (req) => {
    requireOwner(req);
    return previewCount(db, countLines.parse((req.body as { lines?: unknown })?.lines), 'owner');
  });
  r.post('/api/stock/count', async (req) => {
    requireOwner(req);
    const body = z.object({ lines: countLines, notes: z.string().max(500).optional() }).parse(req.body);
    assertNoOpenCount(db); // a direct count while a count session is open would book the same shortage twice
    return postStockCount(db, { ...body, userId: req.user!.id });
  });

  // ---- Excel
  r.get('/api/products/import-template', async (req, reply) => {
    requireOwner(req);
    const buf = await buildImportTemplate();
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="products-template.xlsx"`).send(buf);
  });
  r.get('/api/products/export', async (req, reply) => {
    requireOwner(req);
    const buf = await exportProducts(db);
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="products.xlsx"`).send(buf);
  });
  r.post('/api/products/import/preview', async (req) => {
    requireOwner(req);
    return previewImport(db, Buffer.from(fileBody.parse(req.body).file, 'base64'));
  });
  r.post('/api/products/import/commit', async (req) => {
    requireOwner(req);
    return commitImport(db, Buffer.from(fileBody.parse(req.body).file, 'base64'), req.user!.id);
  });
}
