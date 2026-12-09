import { queryAll, queryOne, execute, withTransaction, nowIso } from '../db/connection.js';
import { newId } from '../utils/crypto.js';
import { toKg } from '../utils/units.js';
import { nextSequenceNumber } from '../utils/numbering.js';
import { recordInventoryMovement } from './inventory.js';
import { createBags, resolveOrCreateProduct } from './bags.js';
import { createPurchaseDocument, getPurchaseDocument, reversePurchaseDocument } from './commercial.js';
import { recordAudit } from '../middleware/audit.js';

export interface TruckLotItemInput {
  materialType?: 'PADDY' | 'RICE' | 'BROKEN_RICE' | 'BRAN' | 'HUSK' | 'OTHER';
  productId?: string;
  productName?: string;
  varietyId?: string | null;
  gradeId?: string | null;
  warehouseId?: string;
  locationId?: string | null;
  weightMode?: 'EXACT' | 'BAG_BY_BAG';
  weighbridgeGross?: number;
  tareWeight?: number;
  netWeight?: number;
  weighedBags?: Array<{ netWeightKg: number; qrToken?: string }>;
  unit?: string;
  ratePerUnit?: number;
  rateUnit?: string;
}

export interface CreateTruckLotInput extends TruckLotItemInput {
  businessId: string;
  receivedAt?: string;
  truckNumber: string;
  customerName?: string;
  customerPhone?: string;
  driverName?: string;
  driverPhone?: string;
  supplierId?: string | null;
  supplierInvoiceNo?: string;
  poReference?: string;
  warehouseId: string;
  items?: TruckLotItemInput[];
  moisturePercent?: number;
  foreignMatterPercent?: number;
  brokenPercent?: number;
  qualityRemarks?: string;
  freightCharges?: number;
  otherCharges?: number;
  taxId?: string | null;
  billType?: 'GST' | 'SUPPLY_ONLY';
  autoGenerateBill?: boolean;
  paymentTerms?: string;
  notes?: string;
  status?: 'Draft' | 'Received';
  userId: string;
  deviceId: string;
  isDemo?: number;
}

export interface UpdateTruckLotInput {
  businessId: string;
  lotId: string;
  truckNumber?: string;
  customerName?: string;
  customerPhone?: string;
  supplierId?: string | null;
  supplierInvoiceNo?: string;
  productId?: string;
  productName?: string;
  warehouseId?: string;
  unit?: string;
  netWeight?: number;
  weighbridgeGross?: number;
  tareWeight?: number;
  ratePerUnit?: number;
  rateUnit?: string;
  freightCharges?: number;
  billType?: 'GST' | 'SUPPLY_ONLY';
  taxId?: string | null;
  notes?: string | null;
  userId: string;
  deviceId: string;
}

function resolveOrCreateTruckSupplier(
  businessId: string,
  userId: string,
  supplierId: string | null | undefined,
  customerName: string | null,
  customerPhone: string | null,
  isDemo: number,
  fallbackWalkInName?: string
): string | null {
  if (supplierId) return supplierId;
  const targetName = customerName || fallbackWalkInName;
  if (!targetName) return null;

  const existingSup = queryOne<{ id: string }>(
    'SELECT id FROM suppliers WHERE business_id = ? AND LOWER(name) = LOWER(?)',
    [businessId, targetName]
  );
  if (existingSup) return existingSup.id;

  const newSupId = newId();
  const now = nowIso();
  execute(
    `INSERT INTO suppliers (id, business_id, code, name, phone, is_active, is_demo, created_at, updated_at, created_by)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      newSupId,
      businessId,
      `SUP-${Math.floor(1000 + Math.random() * 9000)}`,
      targetName,
      customerPhone,
      isDemo,
      now,
      now,
      userId,
    ]
  );
  return newSupId;
}

function resolveLotItemMetrics(businessId: string, item: TruckLotItemInput) {
  const weightMode: 'EXACT' | 'BAG_BY_BAG' = item.weightMode === 'BAG_BY_BAG' ? 'BAG_BY_BAG' : 'EXACT';
  const unit = item.unit || 'kg';
  let grossKg = 0;
  let tareKg = 0;
  let computedNetKg = 0;

  if (weightMode === 'BAG_BY_BAG') {
    const bagsList = item.weighedBags || [];
    if (!bagsList.length) {
      throw new Error('Add at least one weighed bag in Bag-by-Bag weighing mode.');
    }
    for (const b of bagsList) {
      if (!b.netWeightKg || b.netWeightKg <= 0) {
        throw new Error('Every weighed bag must have a positive weight (kg).');
      }
      computedNetKg += Number(b.netWeightKg);
    }
    computedNetKg = Number(computedNetKg.toFixed(4));
    grossKg = computedNetKg;
    tareKg = 0;
  } else {
    const netRaw = item.netWeight !== undefined && Number(item.netWeight) > 0 ? Number(item.netWeight) : undefined;
    const grossRaw = item.weighbridgeGross !== undefined ? Number(item.weighbridgeGross) : netRaw ?? 0;
    const tareRaw = item.tareWeight !== undefined ? Number(item.tareWeight) : 0;

    grossKg = toKg(businessId, grossRaw, unit);
    tareKg = toKg(businessId, tareRaw, unit);
    computedNetKg = netRaw !== undefined ? toKg(businessId, netRaw, unit) : Number((grossKg - tareKg).toFixed(4));

    if (grossKg <= 0 || tareKg < 0 || computedNetKg <= 0) {
      throw new Error('Invalid weights: net weight must be positive and tare cannot be negative.');
    }
    if (tareKg >= grossKg && netRaw === undefined) {
      throw new Error('Tare weight cannot be greater than or equal to gross weight.');
    }
  }

  const rateUnit = (item.rateUnit || unit || 'kg').toLowerCase();
  const kgPerRateUnit = toKg(businessId, 1, rateUnit);
  const ratePerKg = Number(((Number(item.ratePerUnit || 0)) / kgPerRateUnit).toFixed(4));
  if (Number.isNaN(ratePerKg) || ratePerKg < 0) {
    throw new Error('Rate per unit cannot be negative.');
  }

  return {
    weightMode,
    displayUnit: weightMode === 'BAG_BY_BAG' ? 'kg' : unit,
    grossKg,
    tareKg,
    computedNetKg,
    ratePerKg,
    weighedBags: item.weighedBags || [],
  };
}

export function createTruckAndLot(input: CreateTruckLotInput) {
  return withTransaction(() => {
    const rawItems: TruckLotItemInput[] =
      Array.isArray(input.items) && input.items.length > 0
        ? input.items
        : [
            {
              materialType: input.materialType,
              productId: input.productId,
              productName: input.productName,
              varietyId: input.varietyId,
              gradeId: input.gradeId,
              warehouseId: input.warehouseId,
              locationId: input.locationId,
              weightMode: input.weightMode,
              weighbridgeGross: input.weighbridgeGross,
              tareWeight: input.tareWeight,
              netWeight: input.netWeight,
              weighedBags: input.weighedBags,
              unit: input.unit,
              ratePerUnit: input.ratePerUnit,
              rateUnit: input.rateUnit,
            },
          ];

    const resolvedItems = rawItems.map((it) => {
      const targetWhId = it.warehouseId || input.warehouseId;
      const wh = queryOne('SELECT id FROM warehouses WHERE id = ? AND business_id = ?', [
        targetWhId,
        input.businessId,
      ]);
      if (!wh) throw new Error('Warehouse not found.');

      const prod = resolveOrCreateProduct(
        input.businessId,
        input.userId,
        it.productId,
        it.productName,
        it.materialType || input.materialType || 'PADDY'
      );
      const metrics = resolveLotItemMetrics(input.businessId, it);
      return {
        ...it,
        prod,
        warehouseId: targetWhId,
        locationId: it.locationId ?? input.locationId ?? null,
        materialType: (it.materialType || prod.material_type || 'PADDY') as CreateTruckLotInput['materialType'],
        ...metrics,
      };
    });

    const totalNetKg = Number(resolvedItems.reduce((a, it) => a + it.computedNetKg, 0).toFixed(4));
    const totalGrossKg = Number(resolvedItems.reduce((a, it) => a + it.grossKg, 0).toFixed(4));
    const totalTareKg = Number(resolvedItems.reduce((a, it) => a + it.tareKg, 0).toFixed(4));
    const freightCharges = Number((input.freightCharges || 0).toFixed(2));
    const otherCharges = Number((input.otherCharges || 0).toFixed(2));
    const freightPerKg = totalNetKg > 0 ? Number(((freightCharges + otherCharges) / totalNetKg).toFixed(4)) : 0;

    const now = nowIso();
    const customerName = (input.customerName || input.driverName || '').trim() || null;
    const customerPhone = (input.customerPhone || input.driverPhone || '').trim() || null;
    const isDemo = input.isDemo ?? 0;

    let resolvedSupplierId = resolveOrCreateTruckSupplier(
      input.businessId,
      input.userId,
      input.supplierId,
      customerName,
      customerPhone,
      isDemo
    );

    const biz = queryOne<{ receiving_prefix: string; lot_prefix: string }>(
      'SELECT receiving_prefix, lot_prefix FROM businesses WHERE id = ?',
      [input.businessId]
    );
    const receivingNumber = nextSequenceNumber(
      input.businessId,
      'trucks',
      'receiving_number',
      biz?.receiving_prefix || 'RCV'
    );

    const truckId = newId();
    const receivedAt = input.receivedAt || now;
    const status = input.status || 'Received';
    const billType = input.billType || (input.taxId ? 'GST' : 'SUPPLY_ONLY');
    const effectiveTaxId = billType === 'SUPPLY_ONLY' ? null : (input.taxId ?? null);
    const truckWeightMode = resolvedItems.every((i) => i.weightMode === 'BAG_BY_BAG') ? 'BAG_BY_BAG' : 'EXACT';

    execute(
      `INSERT INTO trucks (
        id, business_id, receiving_number, received_at, truck_number, driver_name, driver_phone,
        customer_name, customer_phone, weight_mode,
        supplier_id, supplier_invoice_no, po_reference, weighbridge_gross_kg, tare_kg, net_kg,
        display_unit, freight_charges, other_charges, payment_terms, notes, is_demo,
        created_at, updated_at, created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        truckId,
        input.businessId,
        receivingNumber,
        receivedAt,
        input.truckNumber.trim().toUpperCase(),
        customerName,
        customerPhone,
        customerName,
        customerPhone,
        truckWeightMode,
        resolvedSupplierId,
        input.supplierInvoiceNo ?? null,
        input.poReference ?? null,
        totalGrossKg,
        totalTareKg,
        totalNetKg,
        resolvedItems[0].displayUnit,
        freightCharges,
        otherCharges,
        input.paymentTerms ?? null,
        input.notes ?? null,
        isDemo,
        now,
        now,
        input.userId,
        input.userId,
      ]
    );

    const createdLotIds: string[] = [];
    for (const item of resolvedItems) {
      const lotId = newId();
      const lotNumber = nextSequenceNumber(
        input.businessId,
        'inbound_lots',
        'lot_number',
        biz?.lot_prefix || 'LOT'
      );
      const landedCostPerKg = Number((item.ratePerKg + freightPerKg).toFixed(4));

      execute(
        `INSERT INTO inbound_lots (
          id, business_id, lot_number, truck_id, supplier_id, product_id, material_type,
          variety_id, grade_id, warehouse_id, location_id, received_qty_kg, display_unit,
          moisture_percent, foreign_matter_percent, broken_percent, quality_remarks,
          rate_per_kg, freight_per_kg, landed_cost_per_kg, tax_id, bill_type,
          wastage_adjusted_kg, status, notes, sync_status, is_demo,
          created_at, updated_at, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Synced', ?, ?, ?, ?, ?)`,
        [
          lotId,
          input.businessId,
          lotNumber,
          truckId,
          resolvedSupplierId,
          item.prod.id,
          item.materialType,
          item.varietyId ?? item.prod.variety_id ?? null,
          item.gradeId ?? item.prod.grade_id ?? null,
          item.warehouseId,
          item.locationId,
          item.computedNetKg,
          item.displayUnit,
          input.moisturePercent ?? null,
          input.foreignMatterPercent ?? null,
          input.brokenPercent ?? null,
          input.qualityRemarks ?? null,
          item.ratePerKg,
          freightPerKg,
          landedCostPerKg,
          effectiveTaxId,
          billType,
          status,
          input.notes ?? null,
          isDemo,
          now,
          now,
          input.userId,
          input.userId,
        ]
      );

      if (status === 'Received') {
        recordInventoryMovement({
          businessId: input.businessId,
          movementType: 'GOODS_RECEIVED',
          productId: item.prod.id,
          varietyId: item.varietyId ?? item.prod.variety_id,
          gradeId: item.gradeId ?? item.prod.grade_id,
          lotId,
          warehouseId: item.warehouseId,
          locationId: item.locationId,
          qtyKg: item.computedNetKg,
          displayUnit: item.displayUnit,
          unitCost: landedCostPerKg,
          sourceDocType: 'INBOUND_LOT',
          sourceDocId: lotId,
          sourceDocNumber: lotNumber,
          note: `Truck ${input.truckNumber} (${receivingNumber})`,
          occurredAt: receivedAt,
          userId: input.userId,
          isDemo,
        });
      }

      if (item.weightMode === 'BAG_BY_BAG' && item.weighedBags.length > 0) {
        createBags({
          businessId: input.businessId,
          sourceType: 'LOT',
          lotId,
          productId: item.prod.id,
          varietyId: item.varietyId ?? item.prod.variety_id,
          gradeId: item.gradeId ?? item.prod.grade_id,
          warehouseId: item.warehouseId,
          locationId: item.locationId,
          packingDate: receivedAt.slice(0, 10),
          costRatePerKg: landedCostPerKg,
          mode: 'VARIABLE',
          variableBags: item.weighedBags.map((wb) => ({ netWeightKg: Number(wb.netWeightKg), tareWeightKg: 0 })),
          userId: input.userId,
          deviceId: input.deviceId,
          isDemo,
        });
      }

      createdLotIds.push(lotId);
    }

    // Auto-generate ONE combined GST or Supply-Only Bill covering all product/variety rows on this truck
    if (input.autoGenerateBill && status === 'Received') {
      const billSupplierId =
        resolvedSupplierId ||
        resolveOrCreateTruckSupplier(
          input.businessId,
          input.userId,
          null,
          customerName,
          customerPhone,
          isDemo,
          `Walk-in Farmer (${input.truckNumber.trim().toUpperCase()})`
        )!;

      if (billSupplierId && billSupplierId !== resolvedSupplierId) {
        execute('UPDATE inbound_lots SET supplier_id = ? WHERE truck_id = ?', [billSupplierId, truckId]);
        execute('UPDATE trucks SET supplier_id = ? WHERE id = ?', [billSupplierId, truckId]);
        resolvedSupplierId = billSupplierId;
      }

      const bill = createPurchaseDocument({
        businessId: input.businessId,
        docType: 'INVOICE',
        billType,
        docDate: receivedAt.slice(0, 10),
        supplierId: billSupplierId,
        truckId,
        lotId: createdLotIds[0],
        freightAmount: freightCharges + otherCharges,
        lines: resolvedItems.map((item) => ({
          productId: item.prod.id,
          warehouseId: item.warehouseId,
          qtyKg: item.computedNetKg,
          displayUnit: item.displayUnit,
          ratePerKg: item.ratePerKg,
          taxId: effectiveTaxId,
          description: item.prod.name,
        })),
        postImmediately: true,
        notes: `${billType === 'GST' ? 'GST Bill' : 'Supply Only Bill'} for Truck ${input.truckNumber.trim().toUpperCase()} (${receivingNumber})`,
        userId: input.userId,
        deviceId: input.deviceId,
        isDemo,
      });

      if (bill?.id) {
        execute('UPDATE inbound_lots SET bill_document_id = ? WHERE truck_id = ?', [bill.id, truckId]);
      }
    }

    const firstLot = getLotWithSummary(input.businessId, createdLotIds[0]);
    const allLots = createdLotIds.map((id) => getLotWithSummary(input.businessId, id));

    recordAudit({
      businessId: input.businessId,
      userId: input.userId,
      deviceId: input.deviceId,
      action: 'TRUCK_LOT_CREATED',
      entityType: 'inbound_lot',
      entityId: createdLotIds[0],
      summary: `Received ${allLots.map((l) => l.lot_number).join(', ')} (${totalNetKg} kg, ${resolvedItems.length} item(s)) via Truck ${input.truckNumber}`,
      after: { truckId, receivingNumber, lotIds: createdLotIds, netKg: totalNetKg, status, billType },
    });

    if (createdLotIds.length === 1) {
      return firstLot;
    }
    return { ...firstLot, lots: allLots };
  });
}

export function updateTruckAndLot(input: UpdateTruckLotInput) {
  return withTransaction(() => {
    const existing = queryOne<any>(
      `SELECT l.*, t.truck_number, t.receiving_number, t.received_at,
              t.customer_name, t.customer_phone, t.supplier_invoice_no, t.freight_charges, t.other_charges
       FROM inbound_lots l
       JOIN trucks t ON t.id = l.truck_id
       WHERE l.id = ? AND l.business_id = ?`,
      [input.lotId, input.businessId]
    );
    if (!existing) throw new Error('Lot not found.');
    if (existing.status === 'Cancelled') throw new Error('Cannot edit a cancelled lot.');

    const nextWhId = input.warehouseId || existing.warehouse_id;
    const wh = queryOne('SELECT id FROM warehouses WHERE id = ? AND business_id = ?', [
      nextWhId,
      input.businessId,
    ]);
    if (!wh) throw new Error('Warehouse not found.');

    const nextProd =
      input.productId || input.productName?.trim()
        ? resolveOrCreateProduct(
            input.businessId,
            input.userId,
            input.productId,
            input.productName,
            existing.material_type || 'PADDY'
          )
        : queryOne<any>('SELECT id, name, material_type, variety_id, grade_id FROM products WHERE id = ?', [
            existing.product_id,
          ]);
    if (!nextProd) throw new Error('Product not found.');

    const nextUnit = input.unit || existing.display_unit || 'kg';
    let nextNetKg = Number(existing.received_qty_kg || 0);
    if (input.netWeight !== undefined) {
      nextNetKg = toKg(input.businessId, Number(input.netWeight), nextUnit);
    } else if (input.weighbridgeGross !== undefined) {
      const tareRaw = input.tareWeight !== undefined ? Number(input.tareWeight) : 0;
      nextNetKg = Number(
        (toKg(input.businessId, Number(input.weighbridgeGross), nextUnit) - toKg(input.businessId, tareRaw, nextUnit)).toFixed(4)
      );
    }
    if (!(nextNetKg > 0)) {
      throw new Error('Net weight must be positive.');
    }

    const rateUnit = (input.rateUnit || 'kg').toLowerCase();
    const kgPerRateUnit = toKg(input.businessId, 1, rateUnit);
    const nextRatePerKg =
      input.ratePerUnit !== undefined
        ? Number((Number(input.ratePerUnit) / kgPerRateUnit).toFixed(4))
        : Number(existing.rate_per_kg || 0);
    if (Number.isNaN(nextRatePerKg) || nextRatePerKg < 0) {
      throw new Error('Rate per unit cannot be negative.');
    }

    const nextFreight =
      input.freightCharges !== undefined
        ? Number(Number(input.freightCharges).toFixed(2))
        : Number(existing.freight_charges || 0);
    const nextOther = Number(existing.other_charges || 0);

    const nextTruckNumber =
      input.truckNumber !== undefined && input.truckNumber.trim()
        ? input.truckNumber.trim().toUpperCase()
        : existing.truck_number;
    const nextCustomerName =
      input.customerName !== undefined ? input.customerName.trim() || null : existing.customer_name;
    const nextCustomerPhone =
      input.customerPhone !== undefined ? input.customerPhone.trim() || null : existing.customer_phone;
    const nextInvoiceNo =
      input.supplierInvoiceNo !== undefined
        ? input.supplierInvoiceNo.trim() || null
        : existing.supplier_invoice_no;
    const nextNotes = input.notes !== undefined ? input.notes : existing.notes;
    const nextBillType: 'GST' | 'SUPPLY_ONLY' =
      input.billType || (existing.bill_type === 'GST' ? 'GST' : 'SUPPLY_ONLY');
    const nextTaxId = nextBillType === 'SUPPLY_ONLY' ? null : (input.taxId !== undefined ? input.taxId : existing.tax_id);

    const nextSupplierId =
      input.supplierId !== undefined || input.customerName !== undefined
        ? resolveOrCreateTruckSupplier(
            input.businessId,
            input.userId,
            input.supplierId,
            nextCustomerName,
            nextCustomerPhone,
            existing.is_demo || 0
          ) ?? existing.supplier_id
        : existing.supplier_id;

    // Recompute truck totals across all active lots on this truck
    const truckLots = queryAll<any>(
      `SELECT id, received_qty_kg FROM inbound_lots WHERE truck_id = ? AND business_id = ? AND status != 'Cancelled'`,
      [existing.truck_id, input.businessId]
    );
    const totalTruckNetKg = truckLots.reduce(
      (sum, row) => sum + (row.id === existing.id ? nextNetKg : Number(row.received_qty_kg || 0)),
      0
    );
    const nextFreightPerKg =
      totalTruckNetKg > 0 ? Number(((nextFreight + nextOther) / totalTruckNetKg).toFixed(4)) : 0;
    const nextLandedCostPerKg = Number((nextRatePerKg + nextFreightPerKg).toFixed(4));

    // Check if linked bill exists & prevent invalid edit if paid_amount > 0
    const financialChanged =
      Math.abs(nextNetKg - Number(existing.received_qty_kg || 0)) > 0.0001 ||
      Math.abs(nextRatePerKg - Number(existing.rate_per_kg || 0)) > 0.0001 ||
      Math.abs(nextFreight - Number(existing.freight_charges || 0)) > 0.01 ||
      nextBillType !== (existing.bill_type || 'SUPPLY_ONLY') ||
      (nextTaxId || null) !== (existing.tax_id || null) ||
      nextProd.id !== existing.product_id ||
      (nextSupplierId || null) !== (existing.supplier_id || null);

    if (existing.bill_document_id && financialChanged) {
      const oldBill = queryOne<any>(
        'SELECT id, status, paid_amount FROM purchase_documents WHERE id = ? AND business_id = ?',
        [existing.bill_document_id, input.businessId]
      );
      if (oldBill && Number(oldBill.paid_amount || 0) > 0) {
        throw new Error(
          'Cannot change weight, rate, freight, or party after payment has been recorded against this truck bill.'
        );
      }
    }

    const now = nowIso();
    execute(
      `UPDATE trucks
       SET truck_number = ?, customer_name = ?, customer_phone = ?, driver_name = ?, driver_phone = ?,
           supplier_id = ?, supplier_invoice_no = ?, weighbridge_gross_kg = ?, tare_kg = 0, net_kg = ?,
           freight_charges = ?, notes = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND business_id = ?`,
      [
        nextTruckNumber,
        nextCustomerName,
        nextCustomerPhone,
        nextCustomerName,
        nextCustomerPhone,
        nextSupplierId,
        nextInvoiceNo,
        Number(totalTruckNetKg.toFixed(4)),
        Number(totalTruckNetKg.toFixed(4)),
        nextFreight,
        nextNotes,
        now,
        input.userId,
        existing.truck_id,
        input.businessId,
      ]
    );

    execute(
      `UPDATE inbound_lots
       SET supplier_id = ?, product_id = ?, material_type = ?, warehouse_id = ?,
           received_qty_kg = ?, display_unit = ?, rate_per_kg = ?, freight_per_kg = ?,
           landed_cost_per_kg = ?, bill_type = ?, tax_id = ?, notes = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND business_id = ?`,
      [
        nextSupplierId,
        nextProd.id,
        nextProd.material_type || existing.material_type,
        nextWhId,
        nextNetKg,
        nextUnit,
        nextRatePerKg,
        nextFreightPerKg,
        nextLandedCostPerKg,
        nextBillType,
        nextTaxId,
        nextNotes,
        now,
        input.userId,
        existing.id,
        input.businessId,
      ]
    );

    // Sync Stock Ledger cleanly for received lots
    if (existing.status !== 'Draft') {
      const prodOrWhChanged = nextProd.id !== existing.product_id || nextWhId !== existing.warehouse_id;
      const oldNetKg = Number(existing.received_qty_kg || 0);
      if (prodOrWhChanged) {
        recordInventoryMovement({
          businessId: input.businessId,
          movementType: 'TRANSFER_OUT',
          productId: existing.product_id,
          lotId: existing.id,
          warehouseId: existing.warehouse_id,
          qtyKg: -oldNetKg,
          unitCost: existing.landed_cost_per_kg || nextLandedCostPerKg,
          sourceDocType: 'LOT_EDIT',
          sourceDocId: existing.id,
          sourceDocNumber: existing.lot_number,
          note: `Edited lot ${existing.lot_number} (moved stock out)`,
          occurredAt: now,
          userId: input.userId,
          isDemo: existing.is_demo,
        });
        recordInventoryMovement({
          businessId: input.businessId,
          movementType: 'TRANSFER_IN',
          productId: nextProd.id,
          lotId: existing.id,
          warehouseId: nextWhId,
          qtyKg: nextNetKg,
          displayUnit: nextUnit,
          unitCost: nextLandedCostPerKg,
          sourceDocType: 'LOT_EDIT',
          sourceDocId: existing.id,
          sourceDocNumber: existing.lot_number,
          note: `Edited lot ${existing.lot_number} (moved stock in)`,
          occurredAt: now,
          userId: input.userId,
          isDemo: existing.is_demo,
        });
      } else {
        const deltaKg = Number((nextNetKg - oldNetKg).toFixed(4));
        if (Math.abs(deltaKg) > 0.0001) {
          recordInventoryMovement({
            businessId: input.businessId,
            movementType: 'ADJUSTMENT',
            productId: nextProd.id,
            lotId: existing.id,
            warehouseId: nextWhId,
            qtyKg: deltaKg,
            displayUnit: nextUnit,
            unitCost: nextLandedCostPerKg,
            sourceDocType: 'LOT_EDIT',
            sourceDocId: existing.id,
            sourceDocNumber: existing.lot_number,
            note: `Edited lot ${existing.lot_number} weight (${oldNetKg} -> ${nextNetKg} kg)`,
            occurredAt: now,
            userId: input.userId,
            isDemo: existing.is_demo,
          });
        }
      }
    }

    // Re-post updated Purchase Bill if this lot has an active auto-generated bill & financials changed
    if (existing.bill_document_id && financialChanged && existing.status !== 'Draft') {
      const oldBill = queryOne<any>(
        'SELECT id, status FROM purchase_documents WHERE id = ? AND business_id = ?',
        [existing.bill_document_id, input.businessId]
      );
      if (oldBill && oldBill.status === 'Posted') {
        reversePurchaseDocument(
          input.businessId,
          oldBill.id,
          `Updated via Edit of ${existing.lot_number}`,
          input.userId,
          input.deviceId
        );
      }

      const allTruckLots = queryAll<any>(
        `SELECT l.*, p.name AS product_name
         FROM inbound_lots l
         JOIN products p ON p.id = l.product_id
         WHERE l.truck_id = ? AND l.business_id = ? AND l.status != 'Cancelled'`,
        [existing.truck_id, input.businessId]
      );
      const billSupplierId =
        nextSupplierId ||
        resolveOrCreateTruckSupplier(
          input.businessId,
          input.userId,
          null,
          nextCustomerName,
          nextCustomerPhone,
          existing.is_demo || 0,
          `Walk-in Farmer (${nextTruckNumber})`
        )!;
      const newBill = createPurchaseDocument({
        businessId: input.businessId,
        docType: 'INVOICE',
        billType: nextBillType,
        docDate: (existing.received_at || now).slice(0, 10),
        supplierId: billSupplierId,
        truckId: existing.truck_id,
        lotId: allTruckLots[0]?.id || existing.id,
        freightAmount: nextFreight + nextOther,
        lines: allTruckLots.map((row) => ({
          productId: row.product_id,
          warehouseId: row.warehouse_id,
          qtyKg: row.received_qty_kg,
          displayUnit: row.display_unit || 'kg',
          ratePerKg: row.rate_per_kg,
          taxId: nextBillType === 'GST' ? (row.tax_id || nextTaxId || null) : null,
          description: row.product_name,
        })),
        postImmediately: true,
        notes: `${nextBillType === 'GST' ? 'GST Bill' : 'Supply Only Bill'} for Truck ${nextTruckNumber} (Updated ${existing.lot_number})`,
        userId: input.userId,
        deviceId: input.deviceId,
        isDemo: existing.is_demo || 0,
      });
      if (newBill?.id) {
        execute('UPDATE inbound_lots SET bill_document_id = ? WHERE truck_id = ?', [
          newBill.id,
          existing.truck_id,
        ]);
      }
    }

    recordAudit({
      businessId: input.businessId,
      userId: input.userId,
      deviceId: input.deviceId,
      action: 'LOT_UPDATED',
      entityType: 'inbound_lot',
      entityId: existing.id,
      summary: `Edited lot ${existing.lot_number} (Truck ${nextTruckNumber}, ${nextProd.name}, ${nextNetKg} kg @ ₹${nextRatePerKg}/kg)`,
      before: {
        truckNumber: existing.truck_number,
        productId: existing.product_id,
        receivedQtyKg: existing.received_qty_kg,
        ratePerKg: existing.rate_per_kg,
      },
      after: {
        truckNumber: nextTruckNumber,
        productId: nextProd.id,
        receivedQtyKg: nextNetKg,
        ratePerKg: nextRatePerKg,
      },
    });

    return getLotWithSummary(input.businessId, existing.id);
  });
}

export function getLotWithSummary(businessId: string, lotId: string) {
  const lot = queryOne<any>(
    `SELECT l.*, t.receiving_number, t.received_at, t.truck_number,
            COALESCE(t.customer_name, t.driver_name) AS customer_name,
            COALESCE(t.customer_phone, t.driver_phone) AS customer_phone,
            t.weight_mode,
            t.supplier_invoice_no, t.po_reference, t.weighbridge_gross_kg, t.tare_kg AS truck_tare_kg,
            t.net_kg AS truck_net_kg, t.freight_charges, t.other_charges, t.payment_terms,
            p.name AS product_name, p.sku AS product_sku, p.hsn_code,
            s.name AS supplier_name, w.name AS warehouse_name
     FROM inbound_lots l
     JOIN trucks t ON t.id = l.truck_id
     JOIN products p ON p.id = l.product_id
     LEFT JOIN suppliers s ON s.id = l.supplier_id
     JOIN warehouses w ON w.id = l.warehouse_id
     WHERE l.id = ? AND l.business_id = ?`,
    [lotId, businessId]
  );
  if (!lot) return null;

  const generatedBill = lot.bill_document_id ? getPurchaseDocument(businessId, lot.bill_document_id) : null;

  const bagStats = queryOne<{
    bag_count: number;
    assigned_kg: number;
    sealed_kg: number;
    sold_dispatched_kg: number;
  }>(
    `SELECT
       COUNT(*) AS bag_count,
       COALESCE(SUM(CASE WHEN current_status NOT IN ('Cancelled', 'Rejected') THEN net_weight_kg ELSE 0 END), 0) AS assigned_kg,
       COALESCE(SUM(CASE WHEN current_status IN ('Sealed', 'In Stock', 'Reserved', 'Dispatched', 'Sold', 'Delivered') THEN net_weight_kg ELSE 0 END), 0) AS sealed_kg,
       COALESCE(SUM(CASE WHEN current_status IN ('Dispatched', 'Sold', 'Delivered') THEN net_weight_kg ELSE 0 END), 0) AS sold_dispatched_kg
     FROM bags WHERE business_id = ? AND lot_id = ?`,
    [businessId, lotId]
  );

  const prodStats = queryOne<{ consumed_kg: number }>(
    `SELECT COALESCE(SUM(pi.qty_kg), 0) AS consumed_kg
     FROM production_inputs pi
     JOIN production_batches pb ON pb.id = pi.batch_id
     WHERE pi.business_id = ? AND pi.lot_id = ? AND pb.status != 'Cancelled'`,
    [businessId, lotId]
  );

  const receivedKg = Number(lot.received_qty_kg || 0);
  const assignedKg = Number((bagStats?.assigned_kg || 0).toFixed(4));
  const sealedKg = Number((bagStats?.sealed_kg || 0).toFixed(4));
  const soldDispatchedKg = Number((bagStats?.sold_dispatched_kg || 0).toFixed(4));
  const consumedInProductionKg = Number((prodStats?.consumed_kg || 0).toFixed(4));
  const wastageAdjustedKg = Number((lot.wastage_adjusted_kg || 0).toFixed(4));

  // Unaccounted remaining quantity in lot
  const remainingKg = Number(
    (receivedKg - assignedKg - consumedInProductionKg - wastageAdjustedKg).toFixed(4)
  );
  const varianceKg = Number((receivedKg - assignedKg).toFixed(4));

  return {
    ...lot,
    generated_bill: generatedBill,
    summary: {
      total_received_kg: receivedKg,
      total_assigned_to_bags_kg: assignedKg,
      total_sealed_kg: sealedKg,
      total_sold_dispatched_kg: soldDispatchedKg,
      total_consumed_in_production_kg: consumedInProductionKg,
      total_wastage_adjustment_kg: wastageAdjustedKg,
      remaining_qty_kg: remainingKg,
      bag_count: bagStats?.bag_count || 0,
      total_bag_weight_kg: assignedKg,
      variance_kg: varianceKg,
    },
  };
}

export function listLotsWithSummary(businessId: string, filters?: { status?: string; search?: string }) {
  let sql = 'SELECT id FROM inbound_lots WHERE business_id = ?';
  const params: unknown[] = [businessId];
  if (filters?.status) {
    sql += ' AND status = ?';
    params.push(filters.status);
  }
  sql += ' ORDER BY created_at DESC';
  const rows = queryAll<{ id: string }>(sql, params);
  let results = rows.map((r) => getLotWithSummary(businessId, r.id)).filter(Boolean);
  if (filters?.search) {
    const q = filters.search.toLowerCase();
    results = results.filter(
      (l) =>
        l.lot_number.toLowerCase().includes(q) ||
        l.truck_number.toLowerCase().includes(q) ||
        l.receiving_number.toLowerCase().includes(q) ||
        (l.supplier_name || '').toLowerCase().includes(q)
    );
  }
  return results;
}

export function recordLotWastageOrAdjustment(
  businessId: string,
  lotId: string,
  adjustmentKg: number,
  reason: string,
  userId: string,
  deviceId: string
) {
  return withTransaction(() => {
    const lot = getLotWithSummary(businessId, lotId);
    if (!lot) throw new Error('Lot not found.');
    if (lot.status === 'Cancelled') throw new Error('Cannot adjust a cancelled lot.');
    if (!reason || reason.trim().length < 3) {
      throw new Error('A clear reason is required for wastage or quantity adjustment.');
    }

    const newWastage = Number((Number(lot.wastage_adjusted_kg || 0) + adjustmentKg).toFixed(4));
    if (newWastage < 0) {
      throw new Error('Total wastage adjustment cannot become negative.');
    }

    const now = nowIso();
    execute(
      `UPDATE inbound_lots
       SET wastage_adjusted_kg = ?, wastage_reason = ?, wastage_approved_by = ?, updated_at = ?, updated_by = ?
       WHERE id = ? AND business_id = ?`,
      [newWastage, reason.trim(), userId, now, userId, lotId, businessId]
    );

    // Record stock ledger adjustment (negative reduces available stock)
    if (adjustmentKg !== 0) {
      recordInventoryMovement({
        businessId,
        movementType: 'ADJUSTMENT',
        productId: lot.product_id,
        varietyId: lot.variety_id,
        gradeId: lot.grade_id,
        lotId,
        warehouseId: lot.warehouse_id,
        locationId: lot.location_id,
        qtyKg: -adjustmentKg,
        unitCost: lot.landed_cost_per_kg || 0,
        sourceDocType: 'LOT_ADJUSTMENT',
        sourceDocId: lotId,
        sourceDocNumber: lot.lot_number,
        note: `Wastage/Adjustment: ${reason.trim()}`,
        userId,
        isDemo: lot.is_demo,
      });
    }

    recordAudit({
      businessId,
      userId,
      deviceId,
      action: 'LOT_WASTAGE_ADJUSTED',
      entityType: 'inbound_lot',
      entityId: lotId,
      summary: `Adjusted ${lot.lot_number} by ${adjustmentKg} kg: ${reason}`,
      before: { wastage_adjusted_kg: lot.wastage_adjusted_kg },
      after: { wastage_adjusted_kg: newWastage, reason },
    });

    return getLotWithSummary(businessId, lotId);
  });
}

export function updateLotStatus(
  businessId: string,
  lotId: string,
  newStatus: 'Draft' | 'Received' | 'In Processing' | 'Partially Bagged' | 'Completed' | 'Cancelled',
  userId: string,
  deviceId: string
) {
  return withTransaction(() => {
    const lot = getLotWithSummary(businessId, lotId);
    if (!lot) throw new Error('Lot not found.');

    if (newStatus === 'Completed') {
      const rem = Math.abs(lot.summary.remaining_qty_kg);
      if (rem > 0.5) {
        throw new Error(
          `Cannot mark lot ${lot.lot_number} Completed while unexplained quantity (${lot.summary.remaining_qty_kg} kg) remains. Bag the remaining quantity, mill it in production, or record an approved wastage/adjustment first.`
        );
      }
    }

    execute(
      'UPDATE inbound_lots SET status = ?, updated_at = ?, updated_by = ? WHERE id = ? AND business_id = ?',
      [newStatus, nowIso(), userId, lotId, businessId]
    );

    recordAudit({
      businessId,
      userId,
      deviceId,
      action: 'LOT_STATUS_UPDATED',
      entityType: 'inbound_lot',
      entityId: lotId,
      summary: `${lot.lot_number}: ${lot.status} -> ${newStatus}`,
      before: { status: lot.status },
      after: { status: newStatus },
    });

    return getLotWithSummary(businessId, lotId);
  });
}
