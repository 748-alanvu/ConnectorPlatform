import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  migrateUp,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  BINH_AN_TENANT_ID,
  PgBinhAnInventoryService,
  type ActorContext,
} from "@connector-platform/inventory";

function loadLocalEnv(): void {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env) && val) process.env[key] = val;
  }
}

loadLocalEnv();
const rawDbUrl = process.env.DATABASE_URL;
const DATABASE_URL = rawDbUrl && !rawDbUrl.includes("<password>") ? rawDbUrl : undefined;
const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

const OWNER: ActorContext = { userId: "owner-int", role: "OWNER" };
const ACCOUNTANT: ActorContext = { userId: "acc-int", role: "ACCOUNTANT" };
const SALES: ActorContext = { userId: "sales-int", role: "SALES" };

describe.skipIf(!DATABASE_URL)(
  "Integration (Real DB): PgBinhAnInventoryService CRUD, Atomic RPCs, Snapshots & Delete Guard",
  () => {
    let pool: Pool;
    let svc: PgBinhAnInventoryService;
    const createdProductIds: string[] = [];
    const createdDocIds: string[] = [];
    const createdOrderIds: string[] = [];

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);
      svc = new PgBinhAnInventoryService({
        pool,
        tenantId: BINH_AN_TENANT_ID,
        enforceAppRole: true,
      });
    }, 30_000);

    afterAll(async () => {
      if (pool) {
        await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
          await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
          if (createdDocIds.length) {
            await client.query("DELETE FROM retroactive_approval_requests WHERE entity_id = ANY($1::uuid[])", [createdDocIds]).catch(() => {});
            await client.query("DELETE FROM disposal_hold_lots WHERE source_outbound_id = ANY($1::uuid[]) OR disposal_document_id = ANY($1::uuid[])", [createdDocIds]).catch(() => {});
            await client.query("DELETE FROM cost_recalc_jobs WHERE trigger_document_id = ANY($1::uuid[])", [createdDocIds]);
            await client.query("DELETE FROM stock_movements WHERE document_id = ANY($1::uuid[])", [createdDocIds]).catch(() => {});
            await client.query("DELETE FROM inventory_documents WHERE ref_document_id = ANY($1::uuid[])", [createdDocIds]).catch(() => {});
            await client.query("DELETE FROM inventory_documents WHERE id = ANY($1::uuid[])", [createdDocIds]);
          }
          if (createdOrderIds.length) {
            await client.query("DELETE FROM refunds WHERE order_id = ANY($1::uuid[])", [createdOrderIds]);
            await client.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [createdOrderIds]);
          }
          if (createdProductIds.length) {
            await client.query("DELETE FROM daily_inventory_snapshots WHERE product_id = ANY($1::uuid[])", [createdProductIds]).catch(() => {});
            await client.query("DELETE FROM stock_balances WHERE product_id = ANY($1::uuid[])", [createdProductIds]);
            await client.query("DELETE FROM products WHERE id = ANY($1::uuid[])", [createdProductIds]).catch(() => {});
          }
        }).catch(() => {});
        await pool.end();
      }
    });

    it("executes full PostgreSQL lifecycle: variant SKU, idempotent inbound WAC, order snapshot, delete guard, refund & recalc job", async () => {
      const suffix = String(Date.now()).slice(-5);
      const sku = `BA-INT-${suffix}`;

      // 1. Create SKU with width_cm=320 & raw_spec_label & SKU_LOCATION
      const prod = await svc.createProduct(OWNER, {
        sku_code: sku,
        width_cm: 320,
        raw_spec_label: `${sku}-320+-5cm`,
        name: `Vải Integration ${suffix}`,
        default_cost: 100000,
        sale_price: 150000,
        location_code: `${sku}-320-5`,
        on_hand_qty: 0,
      });
      createdProductIds.push(prod.id);
      expect(prod.raw_spec_label).toBe(`${sku}-320+-5cm`);

      // Duplicate (sku_code, 320) fails; different width_cm (280) succeeds
      await expect(
        svc.createProduct(OWNER, { sku_code: sku, width_cm: 320, name: "Dup", default_cost: 100000 }),
      ).rejects.toThrow(/DUPLICATE_SKU_VARIANT|trùng/);

      const unusedVariant = await svc.createProduct(OWNER, {
        sku_code: sku,
        width_cm: 280,
        name: `Vải Integration ${suffix} (280cm)`,
        default_cost: 90000,
      });
      // Unused variant can be hard-deleted via rpc_delete_product
      const delUnused = await svc.deleteProductGuard(OWNER, unusedVariant.id);
      expect(delUnused.deleted).toBe(true);

      // 2. Inbound receipt + idempotent rpc_confirm_inbound_receipt
      const inb = await svc.createInboundReceipt(OWNER, {
        supplier_code: "NCC-01",
        items: [{ product_id: prod.id, qty: 100, unit_cost: 120000 }],
      });
      createdDocIds.push(inb.id);

      const c1 = await svc.confirmInboundReceipt(inb.id, OWNER);
      const c2 = await svc.confirmInboundReceipt(inb.id, OWNER);
      expect(c1.idempotent_replay).toBe(false);
      expect(c2.idempotent_replay).toBe(true);

      const afterInb = await svc.getProductById(OWNER, prod.id);
      expect(afterInb.on_hand_qty).toBe(100);
      expect(afterInb.avg_cost_price).toBe(120000);

      // 3. Order snapshot preserved after product price change
      const order = await svc.createOrderSnapshot(SALES, {
        customer_name: "KH Integration",
        customer_phone: "0909 888 777",
        items: [{ product_id: prod.id, qty: 10, unit_price: 150000, pack_spec: "Cây 50m", unit: "m" }],
      });
      createdOrderIds.push(order.id);
      await svc.updateProduct(OWNER, prod.id, { sale_price: 200000, pack_spec: "Cây 60m" });
      const reloadedOrder = await svc.getOrderById(OWNER, order.id);
      expect(reloadedOrder.items[0]?.unit_price).toBe(150000);
      expect(reloadedOrder.items[0]?.pack_spec).toBe("Cây 50m");

      // 4. Transacted product cannot be hard-deleted
      await expect(svc.deleteProductGuard(OWNER, prod.id)).rejects.toThrow(/PRODUCT_HAS_TRANSACTIONS/);

      // 5. Refund guard: move order to CANCELLED + PAID -> ACCOUNTANT succeeds, SALES blocked
      await svc.updateOrder(OWNER, order.id, { order_status: "CANCELLED", payment_status: "PAID" });
      await expect(
        svc.executeRefund(SALES, order.id, { amount: 1500000, method: "BANK_TRANSFER" }),
      ).rejects.toThrow(/FORBIDDEN/);
      const refundRes = await svc.executeRefund(ACCOUNTANT, order.id, {
        amount: 1500000,
        method: "BANK_TRANSFER",
        transaction_ref: "VCB-INT-001",
      });
      expect(refundRes.order.payment_status).toBe("REFUNDED");

      // 6. Retroactive recalculation background job enqueued
      const jobRes = await svc.recalculateFromRetroactiveEdit("2026-12-20", OWNER, {
        documentId: inb.id,
        reason: "Integration test recalc",
      });
      expect(jobRes.queuedAsync).toBe(true);
      expect(jobRes.job.status).toBe("QUEUED");

      // 7. Personal Gmail OAuth Pending -> Approve -> Active Session Profile via PgBinhAnInventoryService
      const warehouses = await svc.listWarehouses(OWNER);
      expect(warehouses.length).toBeGreaterThan(0);
      const oauthEmail = `int.oauth.${suffix}@gmail.com`;
      const pending = await svc.upsertOAuthPendingUser({
        email: oauthEmail,
        full_name: `NV OAuth ${suffix}`,
      });
      expect(pending.user.status).toBe("PENDING_APPROVAL");
      expect(pending.user.role).toBeNull();

      const rbac = await svc.getRbacMetadata(OWNER);
      expect(rbac.pending_users.some((u) => u.id === pending.user.id)).toBe(true);

      const approvedUser = await svc.approveUser(OWNER, pending.user.id, {
        role: "WAREHOUSE_STAFF",
        warehouse_id: warehouses[0]!.id,
        note: "Integration approve test",
      });
      expect(approvedUser.status).toBe("ACTIVE");
      expect(approvedUser.role).toBe("WAREHOUSE_STAFF");
      expect(approvedUser.session_version).toBe(2);

      const liveProfile = await svc.getUserSessionProfile(approvedUser.id);
      expect(liveProfile?.status).toBe("ACTIVE");
      expect(liveProfile?.role).toBe("WAREHOUSE_STAFF");
      expect(liveProfile?.default_warehouse_id).toBe(warehouses[0]!.id);

      // 8. FLOOR_METER odd-lot (< 1m) detection & 2-step IS_DISPOSAL workflow on real PostgreSQL
      const oddSku = `BA-ODD-${suffix}`;
      const oddProd = await svc.createProduct(OWNER, {
        sku_code: oddSku,
        width_cm: 280,
        name: `Vải Lẻ Integration ${suffix}`,
        default_cost: 100000,
        sale_price: 140000,
        on_hand_qty: 1.5,
      });
      createdProductIds.push(oddProd.id);

      const ownerOdd = await svc.getOddLotDisposalOverview(OWNER);
      expect(ownerOdd.rounding_mode).toBe("FLOOR_METER");
      const sug = ownerOdd.suggestions.find((s) => s.product_id === oddProd.id);
      expect(sug?.on_hand_qty).toBe(1.5);
      expect(sug?.sellable_floor_qty).toBe(1);
      expect(sug?.odd_lot_qty).toBe(0.5);
      expect(sug?.estimated_disposal_value).toBe(50000);

      // Cost masked for SALES at DB RPC layer
      const salesOdd = await svc.getOddLotDisposalOverview(SALES);
      const salesSug = salesOdd.suggestions.find((s) => s.product_id === oddProd.id);
      expect(salesSug?.odd_lot_qty).toBe(0.5);
      expect("unit_cost" in (salesSug ?? {})).toBe(false);
      expect("estimated_disposal_value" in (salesSug ?? {})).toBe(false);

      // Step 1: Create disposal slip (is_disposal=true) -> Step 2: Confirm disposal -> 1.5m becomes 1.0m
      const dispSlip = await svc.createOddLotDisposalSlip(OWNER, { product_id: oddProd.id });
      createdDocIds.push(dispSlip.id);
      expect(dispSlip.is_disposal).toBe(true);
      expect(dispSlip.outbound_reason).toBe("DISPOSAL");
      await svc.confirmOutboundSlip(dispSlip.id, OWNER);

      const oddProdAfter = await svc.getProductById(OWNER, oddProd.id);
      expect(oddProdAfter.on_hand_qty).toBe(1);
      expect(oddProdAfter.odd_lot_qty).toBe(0);

      // 9. Opt-in DISPOSAL_HOLD on outbound confirmation + supports_odd_lot_disposal=false guard + batch 2-step approval on real PostgreSQL
      const accProd = await svc.createProduct(OWNER, {
        sku_code: `PK-HOLD-${suffix}`,
        name: `Phụ kiện Test ${suffix}`,
        item_type: "ACCESSORY",
        unit: "cái",
        default_cost: 20000,
        on_hand_qty: 10,
      });
      createdProductIds.push(accProd.id);
      expect(accProd.supports_odd_lot_disposal).toBe(false);

      const accSlip = await svc.createOutboundSlip(OWNER, {
        receiver_name: "KH Phụ kiện",
        items: [{ product_id: accProd.id, qty: 2 }],
      });
      createdDocIds.push(accSlip.id);
      await expect(
        svc.confirmOutboundSlip(accSlip.id, OWNER, {
          disposal_holds: [{ product_id: accProd.id, qty: 1, reason: "DEFECT" }],
        }),
      ).rejects.toThrow(/DISPOSAL_HOLD_NOT_SUPPORTED/);

      // Opt-in hold on FABRIC prod (has 100m on hand)
      const holdSlip = await svc.createOutboundSlip(OWNER, {
        receiver_name: "KH Cắt Vải Hold",
        items: [{ product_id: prod.id, qty: 5 }],
      });
      createdDocIds.push(holdSlip.id);
      const holdConfirm = await svc.confirmOutboundSlip(holdSlip.id, OWNER, {
        disposal_holds: [
          {
            product_id: prod.id,
            qty: 0.85,
            reason: "SHORT_END_LT_1M",
            note: "Khúc cuối cây integration test",
          },
        ],
      });
      expect(holdConfirm.disposal_holds_created).toHaveLength(1);
      const holdId = String(holdConfirm.disposal_holds_created![0]!.id);

      const prodWithHold = await svc.getProductById(OWNER, prod.id);
      expect(prodWithHold.damaged_qty).toBe(0.85);

      const salesHoldRep = await svc.getDisposalHoldReport(SALES);
      const salesLot = salesHoldRep.items.find((h) => h.id === holdId);
      expect(salesLot?.qty).toBe(0.85);
      expect("unit_cost" in (salesLot ?? {})).toBe(false);
      expect("pending_hold_value" in salesHoldRep.summary).toBe(false);

      const accHoldRep = await svc.getDisposalHoldReport(ACCOUNTANT);
      expect(accHoldRep.items.find((h) => h.id === holdId)?.hold_value).toBeGreaterThan(0);

      const batchSlip = await svc.createBatchDisposalSlipFromHolds(ACCOUNTANT, { hold_ids: [holdId] });
      createdDocIds.push(batchSlip.document_id);
      expect(batchSlip.lot_count).toBe(1);

      await svc.confirmOutboundSlip(batchSlip.document_id, OWNER);
      const prodAfterBatch = await svc.getProductById(OWNER, prod.id);
      expect(prodAfterBatch.damaged_qty).toBe(0);

      const finalHoldRep = await svc.getDisposalHoldReport(OWNER);
      expect(finalHoldRep.items.find((h) => h.id === holdId)?.status).toBe("DISPOSED");
    }, 60_000);

    it("enforces <= 1-month retroactive approval guard, marks is_dirty=true on approval, and runs idempotent EOD 22:00-23:59 snapshot job guaranteeing closing(D) == opening(D+1) on real PostgreSQL", async () => {
      const suffix = String(Date.now()).slice(-5);
      const vnNowMs = Date.now() + 7 * 60 * 60 * 1000;
      const toIso = (deltaDays: number) => new Date(vnNowMs + deltaDays * 86400 * 1000).toISOString().slice(0, 10);
      const oldDate = toIso(-45); // > 1 month ago -> must be blocked
      const dayD = toIso(-2);
      const dayD1 = toIso(-1);

      const eodProd = await svc.createProduct(OWNER, {
        sku_code: `BA-EODDB-${suffix}`,
        width_cm: 280,
        name: `Vải EOD DB ${suffix}`,
        default_cost: 100000,
        on_hand_qty: 0,
      });
      createdProductIds.push(eodProd.id);

      // 1. Old doc (> 1 month) -> blocked by DB RPC with RETROACTIVE_PERIOD_EXCEEDED
      const oldInb = await svc.createInboundReceipt(OWNER, {
        doc_date: oldDate,
        supplier_code: "NCC-01",
        items: [{ product_id: eodProd.id, qty: 10, unit_cost: 100000 }],
      });
      createdDocIds.push(oldInb.id);
      await svc.confirmInboundReceipt(oldInb.id, OWNER);

      await expect(
        svc.createRetroactiveApprovalRequest(OWNER, {
          entity_type: "INBOUND",
          entity_id: oldInb.id,
          action_type: "EDIT",
          new_values: { unit_cost: 115000 },
          reason: "Quá 1 tháng phải bị chặn cứng",
        }),
      ).rejects.toMatchObject({ code: "RETROACTIVE_PERIOD_EXCEEDED" });

      // 2. Day D inbound (+50m @ 100,000) & Day D+1 outbound (-15m)
      const dayDInb = await svc.createInboundReceipt(OWNER, {
        doc_date: dayD,
        supplier_code: "NCC-01",
        items: [{ product_id: eodProd.id, qty: 50, unit_cost: 100000 }],
      });
      createdDocIds.push(dayDInb.id);
      await svc.confirmInboundReceipt(dayDInb.id, OWNER);

      const dayD1Out = await svc.createOutboundSlip(OWNER, {
        doc_date: dayD1,
        receiver_name: "KH EOD DB",
        items: [{ product_id: eodProd.id, qty: 15 }],
      });
      createdDocIds.push(dayD1Out.id);
      await svc.confirmOutboundSlip(dayD1Out.id, OWNER);

      // Run EOD job from dayD to dayD1
      const run1 = await svc.runEodWacAndSnapshotJob(OWNER, { from_date: dayD, target_date: dayD1 });
      expect(run1.status).toBe("COMPLETED");

      const snaps1 = await svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: eodProd.sku_code });
      const sD = snaps1.find((s) => s.snapshot_date === dayD)!;
      const sD1 = snaps1.find((s) => s.snapshot_date === dayD1)!;
      expect(sD.closing_qty).toBe(60);
      expect(sD1.opening_qty).toBe(sD.closing_qty);
      expect(sD1.opening_value).toBe(sD.closing_value);
      expect(sD1.closing_qty).toBe(45);

      // Cost masked for SALES at DB RPC layer
      const salesSnaps = await svc.listDailySnapshots(SALES, { from: dayD, to: dayD1, sku_q: eodProd.sku_code });
      expect(salesSnaps.length).toBe(2);
      expect("unit_cost" in salesSnaps[0]!).toBe(false);
      expect("closing_value" in salesSnaps[0]!).toBe(false);

      // 3. Valid <= 1-month retroactive approval -> approves with 1-time token -> marks is_dirty = true
      const reqRes = await svc.createRetroactiveApprovalRequest(OWNER, {
        entity_type: "INBOUND",
        entity_id: dayDInb.id,
        action_type: "EDIT",
        new_values: { qty: 40, unit_cost: 120000 },
        reason: "Điều chỉnh đơn giá & SL hồi tố trong vòng 1 tháng",
      });
      expect(reqRes.request.status).toBe("PENDING_APPROVAL");

      const reviewed = await svc.reviewRetroactiveApprovalRequest(OWNER, reqRes.request.id, {
        decision: "APPROVE",
        token: reqRes.one_time_token,
      });
      expect(reviewed.status).toBe("APPROVED");
      expect(reviewed.dirty_from_date).toBe(dayD);

      const dirtyCheck = await svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: eodProd.sku_code });
      expect(dirtyCheck.every((s) => s.is_dirty)).toBe(true);

      // 4. Re-run EOD job -> picks up dirty dayD, clears is_dirty, recalculates WAC & guarantees closing(D) == opening(D+1)
      const run2 = await svc.runEodWacAndSnapshotJob(OWNER, { target_date: dayD1 });
      expect(run2.status).toBe("COMPLETED");
      expect(run2.start_date).toBe(dayD);

      const snaps2 = await svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: eodProd.sku_code });
      const sD2 = snaps2.find((s) => s.snapshot_date === dayD)!;
      const sD12 = snaps2.find((s) => s.snapshot_date === dayD1)!;
      expect(sD2.is_dirty).toBe(false);
      expect(sD12.is_dirty).toBe(false);
      expect(sD2.closing_qty).toBe(50);
      expect(sD12.opening_qty).toBe(sD2.closing_qty);
      expect(sD12.opening_value).toBe(sD2.closing_value);
      expect(sD12.closing_qty).toBe(35);
      expect(sD2.unit_cost).toBeGreaterThan(100000);

      const runs = await svc.listJobRuns(OWNER);
      expect(runs.length).toBeGreaterThanOrEqual(2);
      expect(runs[0]?.schedule_window_tz).toContain("22:00-23:59");
    }, 60_000);
  },
);
