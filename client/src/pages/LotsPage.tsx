import React, { useEffect, useState } from 'react';
import { Truck, Plus, CheckCircle, AlertTriangle, Calculator, Scale, FileText, Trash2, QrCode, Pencil } from 'lucide-react';
import { apiFetch, isNetworkError } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { StatusBadge } from '../components/StatusBadge';
import { NumericKeypad } from '../components/NumericKeypad';
import { BillPreviewModal, type BillData } from '../components/BillPreviewModal';

interface TruckProductItem {
  id: string;
  productName: string;
  weightMode: 'EXACT' | 'BAG_BY_BAG';
  unit: string;
  netWeight: string;
  bagInputKg: string;
  bagScanRef: string;
  weighedBags: Array<{ id: string; netWeightKg: number; tagRef?: string }>;
  ratePerUnit: string;
  rateUnit: string;
}

const unitToKgFactor = (u: string) =>
  u === 'ton' ? 1000 : u === 'quintal' ? 100 : u === 'g' ? 0.001 : u === 'bag' ? 50 : 1;

const rateUnitToKgFactor = (u: string) =>
  u === 'ton' ? 1000 : u === 'quintal' ? 100 : 1;

const makeEmptyItem = (defaultProductName = ''): TruckProductItem => ({
  id: `${Date.now()}-${Math.random()}`,
  productName: defaultProductName,
  weightMode: 'EXACT',
  unit: 'kg',
  netWeight: '100',
  bagInputKg: '50',
  bagScanRef: '',
  weighedBags: [],
  ratePerUnit: '35',
  rateUnit: 'kg',
});

export function LotsPage({ onCreateBagsForLot }: { onCreateBagsForLot?: (lot: any) => void }) {
  const { hasPerm, business } = useAuth();
  const { isOnline, snapshot, outbox, queueOfflineOp, refreshSnapshot } = useSync();

  const [lots, setLots] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<any>({ products: [], warehouses: [], taxes: [] });
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [keypadTarget, setKeypadTarget] = useState<{ itemId: string; field: 'net' | 'bagWeight' } | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [activeBill, setActiveBill] = useState<BillData | null>(null);

  // Create Truck & Multi-Variety Form State
  const [truckNumber, setTruckNumber] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [items, setItems] = useState<TruckProductItem[]>([makeEmptyItem()]);
  const [freightCharges, setFreightCharges] = useState('0');
  const [billType, setBillType] = useState<'SUPPLY_ONLY' | 'GST'>('SUPPLY_ONLY');
  const [taxId, setTaxId] = useState('');
  const [autoGenerateBill, setAutoGenerateBill] = useState(true);
  const [notes, setNotes] = useState('');

  // Edit Lot Modal State
  const [editLot, setEditLot] = useState<any | null>(null);
  const [editTruckNumber, setEditTruckNumber] = useState('');
  const [editCustomerName, setEditCustomerName] = useState('');
  const [editCustomerPhone, setEditCustomerPhone] = useState('');
  const [editInvoiceNo, setEditInvoiceNo] = useState('');
  const [editProductName, setEditProductName] = useState('');
  const [editWarehouseId, setEditWarehouseId] = useState('');
  const [editUnit, setEditUnit] = useState('kg');
  const [editNetWeight, setEditNetWeight] = useState('');
  const [editRatePerUnit, setEditRatePerUnit] = useState('');
  const [editRateUnit, setEditRateUnit] = useState('kg');
  const [editFreightCharges, setEditFreightCharges] = useState('0');
  const [editBillType, setEditBillType] = useState<'SUPPLY_ONLY' | 'GST'>('SUPPLY_ONLY');
  const [editTaxId, setEditTaxId] = useState('');
  const [editNotes, setEditNotes] = useState('');

  // Wastage adjustment modal
  const [wastageModalLot, setWastageModalLot] = useState<any | null>(null);
  const [wastageKg, setWastageKg] = useState('');
  const [wastageReason, setWastageReason] = useState('');

  const computeItemTotals = (it: TruckProductItem) => {
    const bagKg = Number(it.weighedBags.reduce((a, b) => a + b.netWeightKg, 0).toFixed(2));
    const netKg =
      it.weightMode === 'BAG_BY_BAG'
        ? bagKg
        : Math.max(0, Number(it.netWeight || 0)) * unitToKgFactor(it.unit);
    const ratePerKg = Number(it.ratePerUnit || 0) / rateUnitToKgFactor(it.rateUnit);
    const lineSub = Number((netKg * ratePerKg).toFixed(2));
    return { bagKg, netKg, ratePerKg, lineSub };
  };

  const mergePendingLots = (baseLots: any[]) => {
    const pending = outbox
      .filter((o) => o.entityType === 'LOT_DRAFT' && o.syncStatus !== 'Synced')
      .flatMap((o) => {
        const p = o.payload || {};
        const wh =
          catalog.warehouses.find((w: any) => w.id === p.warehouseId) ||
          snapshot?.warehouses?.find((w: any) => w.id === p.warehouseId);
        const rawItems = Array.isArray(p.items) && p.items.length > 0 ? p.items : [p];
        return rawItems.map((it: any, idx: number) => {
          const prod =
            catalog.products.find((pr: any) => pr.id === it.productId) ||
            snapshot?.products?.find((pr: any) => pr.id === it.productId);
          const factor = unitToKgFactor(it.unit || 'kg');
          const netKg =
            it.weightMode === 'BAG_BY_BAG'
              ? Number(it.weighbridgeGross || 0)
              : it.netWeight !== undefined
                ? Number(it.netWeight || 0) * factor
                : Math.max(0, (Number(it.weighbridgeGross || 0) - Number(it.tareWeight || 0)) * factor);
          const ratePerKg = Number(it.ratePerUnit || 0) / rateUnitToKgFactor(it.rateUnit || 'kg');
          return {
            id: `offline-${o.idempotencyKey}-${idx}`,
            lot_number: `OFF-${o.idempotencyKey.slice(0, 6).toUpperCase()}${rawItems.length > 1 ? `-${idx + 1}` : ''}`,
            receiving_number: `RCV-OFF-${o.idempotencyKey.slice(0, 6).toUpperCase()}`,
            truck_number: p.truckNumber,
            customer_name: p.customerName,
            customer_phone: p.customerPhone,
            supplier_invoice_no: p.supplierInvoiceNo,
            product_id: it.productId,
            product_name: it.productName || prod?.name || 'Paddy/Rice',
            warehouse_id: p.warehouseId,
            warehouse_name: wh?.name || 'Godown',
            received_qty_kg: Number(netKg.toFixed(2)),
            rate_per_kg: Number(ratePerKg.toFixed(4)),
            freight_charges: Number(p.freightCharges || 0),
            bill_type: p.billType || 'SUPPLY_ONLY',
            status: `Offline (${o.syncStatus})`,
            created_at: o.offlineCreatedAt,
          };
        });
      });
    return [...pending, ...baseLots];
  };

  const loadData = async () => {
    if (isOnline) {
      const [l, cat, sups] = await Promise.all([
        apiFetch<any[]>('/lots'),
        apiFetch<any>('/masters/catalog'),
        apiFetch<any[]>('/masters/suppliers'),
      ]);
      setLots(mergePendingLots(l));
      setCatalog(cat);
      setSuppliers(sups);
      if (!warehouseId && cat.warehouses.length) setWarehouseId(cat.warehouses[0].id);
      if (!taxId && cat.taxes?.length) {
        const gstTax = cat.taxes.find((tx: any) => tx.rate_percent > 0) || cat.taxes[0];
        setTaxId(gstTax.id);
      }
    } else if (snapshot) {
      setLots(mergePendingLots(snapshot.lots || []));
      const offlineCat = {
        products: snapshot.products || [],
        warehouses: snapshot.warehouses || [],
        taxes: snapshot.taxes || [],
      };
      setCatalog(offlineCat);
      setSuppliers(snapshot.suppliers || []);
      if (!warehouseId && offlineCat.warehouses.length) setWarehouseId(offlineCat.warehouses[0].id);
      if (!taxId && offlineCat.taxes.length) {
        const gstTax = offlineCat.taxes.find((tx: any) => tx.rate_percent > 0) || offlineCat.taxes[0];
        setTaxId(gstTax.id);
      }
    } else {
      const [l, cat, sups] = await Promise.all([
        apiFetch<any[]>('/lots').catch(() => []),
        apiFetch<any>('/masters/catalog').catch(() => ({ products: [], warehouses: [], taxes: [] })),
        apiFetch<any[]>('/masters/suppliers').catch(() => []),
      ]);
      setLots(mergePendingLots(l));
      setCatalog(cat);
      setSuppliers(sups);
    }
  };

  useEffect(() => {
    loadData();
  }, [isOnline, outbox.length]);

  const updateItem = (itemId: string, patch: Partial<TruckProductItem>) => {
    setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)));
  };

  const addWeighedBag = (itemId: string, weightVal?: number) => {
    const target = items.find((it) => it.id === itemId);
    if (!target) return;
    const w = Number(weightVal ?? target.bagInputKg);
    if (!w || w <= 0) {
      setError('Enter a positive bag weight in kg.');
      return;
    }
    setError('');
    updateItem(itemId, {
      weighedBags: [
        ...target.weighedBags,
        { id: `${Date.now()}-${Math.random()}`, netWeightKg: Number(w.toFixed(2)), tagRef: target.bagScanRef.trim() || undefined },
      ],
      bagScanRef: '',
    });
  };

  const totalNetKgPreview = items.reduce((acc, it) => acc + computeItemTotals(it).netKg, 0);
  const goodsSubtotalPreview = items.reduce((acc, it) => acc + computeItemTotals(it).lineSub, 0);
  const selectedTax = catalog.taxes?.find((tx: any) => tx.id === taxId);
  const taxPercentPreview = billType === 'GST' ? Number(selectedTax?.rate_percent || 0) : 0;
  const taxAmtPreview = (goodsSubtotalPreview * taxPercentPreview) / 100;
  const grandTotalPreview = goodsSubtotalPreview + taxAmtPreview + Number(freightCharges || 0);

  const openLotBill = (lot: any) => {
    const gb = lot.generated_bill;
    if (gb) {
      setActiveBill({
        docNumber: gb.doc_number,
        docDate: gb.doc_date,
        billType: (gb.bill_type || lot.bill_type || 'SUPPLY_ONLY') as 'GST' | 'SUPPLY_ONLY',
        partyLabel: 'Customer / Party',
        partyName: lot.customer_name || gb.supplier_name || 'Walk-in Customer',
        partyPhone: lot.customer_phone || gb.supplier_phone || undefined,
        partyGstin: gb.supplier_gstin || undefined,
        truckNumber: lot.truck_number,
        challanNo: lot.supplier_invoice_no || undefined,
        lotNumber: lot.lot_number,
        subtotal: gb.subtotal,
        freightAmount: gb.freight_amount,
        discountAmount: gb.discount_amount,
        taxAmount: gb.tax_amount,
        totalAmount: gb.total_amount,
        lines: (gb.lines || []).map((l: any) => ({
          description: l.description || l.product_name,
          hsnCode: l.hsn_code,
          qtyKg: l.qty_kg,
          ratePerKg: l.rate_per_kg,
          taxRatePercent: l.tax_rate_percent,
          taxAmount: l.tax_amount,
          lineTotal: l.line_total,
        })),
      });
      return;
    }

    const qty = Number(lot.received_qty_kg || 0);
    const rate = Number(lot.rate_per_kg || 0);
    const sub = Number((qty * rate).toFixed(2));
    const freight = Number((lot.freight_charges || 0) + (lot.other_charges || 0));
    setActiveBill({
      docNumber: lot.receiving_number || lot.lot_number,
      docDate: (lot.received_at || lot.created_at || '').slice(0, 10),
      billType: (lot.bill_type || 'SUPPLY_ONLY') as 'GST' | 'SUPPLY_ONLY',
      partyLabel: 'Customer / Party',
      partyName: lot.customer_name || lot.supplier_name || 'Walk-in Customer',
      partyPhone: lot.customer_phone || undefined,
      truckNumber: lot.truck_number,
      challanNo: lot.supplier_invoice_no || undefined,
      lotNumber: lot.lot_number,
      subtotal: sub,
      freightAmount: freight,
      taxAmount: 0,
      totalAmount: Number((sub + freight).toFixed(2)),
      lines: [
        {
          description: lot.product_name,
          hsnCode: lot.hsn_code,
          qtyKg: qty,
          ratePerKg: rate,
          taxRatePercent: 0,
          taxAmount: 0,
          lineTotal: sub,
        },
      ],
    });
  };

  const resetCreateForm = () => {
    setShowCreate(false);
    setTruckNumber('');
    setCustomerName('');
    setCustomerPhone('');
    setSupplierId('');
    setSupplierInvoiceNo('');
    setFreightCharges('0');
    setNotes('');
    setItems([makeEmptyItem()]);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');

    const apiItems = [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const trimmedName = it.productName.trim();
      if (!trimmedName) {
        setError(`Enter a Product / Variety name for Item #${idx + 1}.`);
        return;
      }
      if (it.weightMode === 'BAG_BY_BAG' && it.weighedBags.length === 0) {
        setError(`Add at least one bag weight for ${trimmedName} (Item #${idx + 1}).`);
        return;
      }
      const { bagKg } = computeItemTotals(it);
      if (it.weightMode === 'EXACT' && !(Number(it.netWeight) > 0)) {
        setError(`Enter a positive Net Weight for ${trimmedName} (Item #${idx + 1}).`);
        return;
      }
      const matched = catalog.products.find(
        (p: any) => p.name.trim().toLowerCase() === trimmedName.toLowerCase()
      );
      apiItems.push({
        productId: matched?.id,
        productName: trimmedName,
        warehouseId,
        weightMode: it.weightMode,
        unit: it.weightMode === 'BAG_BY_BAG' ? 'kg' : it.unit,
        netWeight: it.weightMode === 'BAG_BY_BAG' ? bagKg : Number(it.netWeight),
        weighbridgeGross: it.weightMode === 'BAG_BY_BAG' ? bagKg : Number(it.netWeight),
        tareWeight: 0,
        weighedBags: it.weightMode === 'BAG_BY_BAG' ? it.weighedBags.map((b) => ({ netWeightKg: b.netWeightKg })) : undefined,
        ratePerUnit: Number(it.ratePerUnit || 0),
        rateUnit: it.rateUnit,
      });
    }

    const payload = {
      truckNumber,
      supplierId: supplierId || null,
      customerName: customerName.trim() || undefined,
      customerPhone: customerPhone.trim() || undefined,
      supplierInvoiceNo,
      warehouseId,
      items: apiItems,
      freightCharges: Number(freightCharges || 0),
      billType,
      taxId: billType === 'GST' ? taxId || null : null,
      autoGenerateBill,
      notes,
      status: isOnline ? 'Received' : 'Draft',
    };

    const buildOfflineBillLot = (opKey: string) => {
      const sub = Number(goodsSubtotalPreview.toFixed(2));
      const taxAmt = Number(taxAmtPreview.toFixed(2));
      const freight = Number(freightCharges || 0);
      const totalAmt = Number((sub + taxAmt + freight).toFixed(2));
      const docNum = `OFF-BILL-${opKey.slice(0, 6).toUpperCase()}`;
      return {
        id: `offline-${opKey}`,
        lot_number: `OFF-${opKey.slice(0, 6).toUpperCase()}`,
        receiving_number: `RCV-OFF-${opKey.slice(0, 6).toUpperCase()}`,
        truck_number: truckNumber,
        customer_name: customerName.trim() || 'Walk-in Customer',
        customer_phone: customerPhone.trim() || undefined,
        supplier_invoice_no: supplierInvoiceNo,
        product_name: items.map((i) => i.productName.trim()).join(', '),
        received_qty_kg: Number(totalNetKgPreview.toFixed(2)),
        freight_charges: freight,
        bill_type: billType,
        created_at: new Date().toISOString(),
        generated_bill: autoGenerateBill
          ? {
              doc_number: docNum,
              doc_date: new Date().toISOString().slice(0, 10),
              bill_type: billType,
              subtotal: sub,
              freight_amount: freight,
              discount_amount: 0,
              tax_amount: taxAmt,
              total_amount: totalAmt,
              lines: items.map((it) => {
                const { netKg, ratePerKg, lineSub } = computeItemTotals(it);
                const lTax = Number(((lineSub * taxPercentPreview) / 100).toFixed(2));
                return {
                  description: it.productName.trim(),
                  qtyKg: Number(netKg.toFixed(2)),
                  ratePerKg: Number(ratePerKg.toFixed(4)),
                  taxRatePercent: taxPercentPreview,
                  taxAmount: lTax,
                  lineTotal: Number((lineSub + lTax).toFixed(2)),
                  qty_kg: Number(netKg.toFixed(2)),
                  rate_per_kg: Number(ratePerKg.toFixed(4)),
                  tax_rate_percent: taxPercentPreview,
                  tax_amount: lTax,
                  line_total: Number((lineSub + lTax).toFixed(2)),
                };
              }),
            }
          : null,
      };
    };

    const saveOfflineLot = async () => {
      const op = await queueOfflineOp('LOT_DRAFT', 'CREATE_LOT_DRAFT', { ...payload, status: 'Received' });
      const offlineLot = buildOfflineBillLot(op.idempotencyKey);
      setMsg(
        `Saved OFFLINE (${offlineLot.lot_number}, ${offlineLot.received_qty_kg} kg).${autoGenerateBill ? ' Offline bill ready — auto-syncs when online!' : ' Will auto-sync when Wi-Fi returns.'}`
      );
      resetCreateForm();
      await loadData();
      if (autoGenerateBill) openLotBill(offlineLot);
    };

    try {
      if (isOnline) {
        const created = await apiFetch('/lots', { method: 'POST', body: JSON.stringify(payload) });
        const createdList = Array.isArray(created.lots) ? created.lots : [created];
        const totalKg = createdList.reduce((acc: number, l: any) => acc + Number(l.received_qty_kg || 0), 0);
        setMsg(
          `Saved ${createdList.map((l: any) => l.lot_number).join(', ')} (${totalKg.toLocaleString('en-IN')} kg)${created.generated_bill ? ` • Bill ${created.generated_bill.doc_number} generated!` : '.'}`
        );
        resetCreateForm();
        await loadData();
        refreshSnapshot();
        if (autoGenerateBill) openLotBill(created);
      } else {
        await saveOfflineLot();
      }
    } catch (err: any) {
      if (isNetworkError(err)) {
        await saveOfflineLot();
      } else {
        setError(err.message);
      }
    }
  };

  const openEditLotModal = (lot: any) => {
    setError('');
    setMsg('');
    setEditLot(lot);
    setEditTruckNumber(lot.truck_number || '');
    setEditCustomerName(lot.customer_name || lot.supplier_name || '');
    setEditCustomerPhone(lot.customer_phone || '');
    setEditInvoiceNo(lot.supplier_invoice_no || '');
    setEditProductName(lot.product_name || '');
    setEditWarehouseId(lot.warehouse_id || warehouseId || catalog.warehouses[0]?.id || '');
    const dispUnit = lot.display_unit || 'kg';
    setEditUnit(dispUnit);
    const factor = unitToKgFactor(dispUnit);
    setEditNetWeight(String(Number((Number(lot.received_qty_kg || 0) / factor).toFixed(4))));
    setEditRateUnit('kg');
    setEditRatePerUnit(String(Number(lot.rate_per_kg || 0)));
    setEditFreightCharges(String(Number(lot.freight_charges || 0)));
    setEditBillType(lot.bill_type === 'GST' ? 'GST' : 'SUPPLY_ONLY');
    setEditTaxId(lot.tax_id || taxId || '');
    setEditNotes(lot.notes || '');
  };

  const handleSaveEditLot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editLot) return;
    setError('');
    setMsg('');

    const trimmedProd = editProductName.trim();
    if (!trimmedProd) {
      setError('Product / Variety name is required.');
      return;
    }
    if (!(Number(editNetWeight) > 0)) {
      setError('Net weight must be positive.');
      return;
    }
    const matchedProd = catalog.products.find(
      (p: any) => p.name.trim().toLowerCase() === trimmedProd.toLowerCase()
    );
    const payload = {
      truckNumber: editTruckNumber.trim(),
      customerName: editCustomerName.trim(),
      customerPhone: editCustomerPhone.trim(),
      supplierInvoiceNo: editInvoiceNo.trim(),
      productId: matchedProd?.id,
      productName: trimmedProd,
      warehouseId: editWarehouseId,
      unit: editUnit,
      netWeight: Number(editNetWeight),
      ratePerUnit: Number(editRatePerUnit || 0),
      rateUnit: editRateUnit,
      freightCharges: Number(editFreightCharges || 0),
      billType: editBillType,
      taxId: editBillType === 'GST' ? editTaxId || null : null,
      notes: editNotes.trim() || null,
    };

    const saveOfflineEdit = async () => {
      await queueOfflineOp('LOT_UPDATE', 'UPDATE_LOT_OFFLINE', { lotId: editLot.id, ...payload });
      setMsg(`Saved offline edit for ${editLot.lot_number}. Will sync when online.`);
      setEditLot(null);
    };

    try {
      if (isOnline && !String(editLot.id).startsWith('offline-')) {
        const updated = await apiFetch(`/lots/${editLot.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        setMsg(`Updated lot ${updated.lot_number} (${updated.product_name}, ${updated.received_qty_kg} kg).`);
        setEditLot(null);
        await loadData();
        refreshSnapshot();
      } else {
        await saveOfflineEdit();
      }
    } catch (err: any) {
      if (isNetworkError(err)) {
        await saveOfflineEdit();
      } else {
        setError(err.message);
      }
    }
  };

  const handleWastage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wastageModalLot) return;
    setError('');
    try {
      await apiFetch(`/lots/${wastageModalLot.id}/wastage`, {
        method: 'POST',
        body: JSON.stringify({ adjustmentKg: Number(wastageKg), reason: wastageReason }),
      });
      setWastageModalLot(null);
      setWastageKg('');
      setWastageReason('');
      await loadData();
      refreshSnapshot();
    } catch (err: any) {
      setError(err.message);
    }
  };

  const handleCompleteLot = async (lot: any) => {
    setError('');
    try {
      await apiFetch(`/lots/${lot.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'Completed' }),
      });
      await loadData();
      refreshSnapshot();
      setMsg(`Lot ${lot.lot_number} marked Completed.`);
    } catch (err: any) {
      setError(err.message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#1F2937]">Truck Receiving & Inbound Lots</h1>
          <p className="text-sm text-stone-600">Type product varieties with custom weights & rates, and edit receipts anytime.</p>
        </div>
        {hasPerm('lots.manage') && (
          <button onClick={() => setShowCreate(!showCreate)} className="btn-primary">
            <Plus className="w-5 h-5" /> Receive New Truck
          </button>
        )}
      </div>

      {error && <div className="p-3 rounded-xl bg-red-50 border border-red-300 text-red-900 text-sm font-semibold">{error}</div>}
      {msg && <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-sm font-semibold">{msg}</div>}

      <datalist id="truck-products-list">
        {catalog.products.map((p: any) => (
          <option key={p.id} value={p.name} />
        ))}
      </datalist>

      {showCreate && (
        <form onSubmit={handleCreate} className="card p-4 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-bold text-lg text-[#1B4D3E] flex items-center gap-2">
              <Truck className="w-5 h-5" /> New Truck Receipt & Auto Bill
            </h2>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setBillType('SUPPLY_ONLY')}
                className={`px-3 py-2 rounded-xl text-xs font-bold border ${
                  billType === 'SUPPLY_ONLY' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                }`}
              >
                Supply Only Bill (0%)
              </button>
              <button
                type="button"
                onClick={() => setBillType('GST')}
                className={`px-3 py-2 rounded-xl text-xs font-bold border ${
                  billType === 'GST' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                }`}
              >
                GST Bill (Tax Invoice)
              </button>
            </div>
          </div>

          {/* Truck & Customer Header */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="text-xs font-bold text-stone-600">Truck Number *</label>
              <input value={truckNumber} onChange={(e) => setTruckNumber(e.target.value)} placeholder="MH-48-BM-4291" className="input-field" required />
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Customer Name *</label>
              <input
                value={customerName}
                onChange={(e) => {
                  setCustomerName(e.target.value);
                  setSupplierId('');
                }}
                list="existing-parties-list"
                placeholder="Enter or select customer/farmer name"
                className="input-field"
                required={!supplierId}
              />
              <datalist id="existing-parties-list">
                {suppliers.map((s) => (
                  <option key={s.id} value={s.name} />
                ))}
              </datalist>
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Customer Phone</label>
              <input value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} placeholder="Mobile number" className="input-field" />
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Challan / Slip No</label>
              <input value={supplierInvoiceNo} onChange={(e) => setSupplierInvoiceNo(e.target.value)} className="input-field" />
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Warehouse (Godown) *</label>
              <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className="input-field" required>
                {catalog.warehouses.map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Notes</label>
              <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional remarks" className="input-field" />
            </div>
          </div>

          {/* Products / Varieties Section (supports 1 or multiple varieties with individual rates & net weights, NO tare) */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-sm text-[#1B4D3E]">Products / Varieties on This Truck *</h3>
                <p className="text-xs text-stone-500">Type the product name, weight (no tare), and rate. Add multiple rows if customer brought multiple varieties.</p>
              </div>
              <button
                type="button"
                onClick={() => setItems((prev) => [...prev, makeEmptyItem()])}
                className="btn-secondary !min-h-[36px] !py-1.5 text-xs text-[#1B4D3E]"
              >
                <Plus className="w-4 h-4" /> Add Another Product / Variety
              </button>
            </div>

            {items.map((it, idx) => {
              const { bagKg, netKg, lineSub } = computeItemTotals(it);
              return (
                <div key={it.id} className="bg-[#FAF7F0] border border-stone-200 rounded-2xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-2">
                    <span className="font-bold text-sm text-[#1B4D3E] flex items-center gap-2">
                      <Scale className="w-4 h-4" /> Item #{idx + 1}
                      {it.productName.trim() ? ` — ${it.productName.trim()}` : ''}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => updateItem(it.id, { weightMode: 'EXACT' })}
                        className={`px-2.5 py-1.5 rounded-xl text-xs font-bold border ${
                          it.weightMode === 'EXACT' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                        }`}
                      >
                        Exact Net Weight
                      </button>
                      <button
                        type="button"
                        onClick={() => updateItem(it.id, { weightMode: 'BAG_BY_BAG' })}
                        className={`px-2.5 py-1.5 rounded-xl text-xs font-bold border ${
                          it.weightMode === 'BAG_BY_BAG' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                        }`}
                      >
                        Weigh 1-by-1 Bags
                      </button>
                      {items.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setItems((prev) => prev.filter((x) => x.id !== it.id))}
                          className="btn-secondary !min-h-[32px] !py-1 !px-2 text-xs text-red-700"
                          title="Remove this variety"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Typed Product Name + Rate */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="lg:col-span-2">
                      <label className="text-xs font-bold text-stone-600">Product / Variety Name *</label>
                      <input
                        type="text"
                        value={it.productName}
                        onChange={(e) => updateItem(it.id, { productName: e.target.value })}
                        list="truck-products-list"
                        placeholder="Type product / variety (e.g. Old Kolam, Kani Kolam)"
                        className="input-field bg-white"
                        required
                      />
                    </div>

                    <div>
                      <label className="text-xs font-bold text-stone-600">Rate (₹ per {it.rateUnit}) *</label>
                      <div className="flex gap-1">
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={it.ratePerUnit}
                          onChange={(e) => updateItem(it.id, { ratePerUnit: e.target.value })}
                          className="input-field bg-white"
                          required
                        />
                        <select
                          value={it.rateUnit}
                          onChange={(e) => updateItem(it.id, { rateUnit: e.target.value })}
                          className="input-field !w-24 bg-white"
                        >
                          <option value="kg">/kg</option>
                          <option value="quintal">/qtl</option>
                          <option value="ton">/ton</option>
                        </select>
                      </div>
                    </div>

                    {it.weightMode === 'EXACT' && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <div>
                          <label className="text-xs font-bold text-stone-600">Unit</label>
                          <select
                            value={it.unit}
                            onChange={(e) => updateItem(it.id, { unit: e.target.value })}
                            className="input-field bg-white"
                          >
                            <option value="kg">kg</option>
                            <option value="quintal">Quintal</option>
                            <option value="ton">Ton</option>
                            <option value="bag">Bag (50kg)</option>
                            <option value="g">Gram</option>
                          </select>
                        </div>
                        <div>
                          <label className="text-xs font-bold text-stone-600">Weight *</label>
                          <div className="flex gap-1">
                            <input
                              type="number"
                              step="0.001"
                              min="0.001"
                              value={it.netWeight}
                              onChange={(e) => updateItem(it.id, { netWeight: e.target.value })}
                              className="input-field bg-white"
                              required
                            />
                            <button
                              type="button"
                              onClick={() => setKeypadTarget({ itemId: it.id, field: 'net' })}
                              className="btn-secondary !px-2.5"
                            >
                              <Calculator className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {it.weightMode === 'BAG_BY_BAG' && (
                    <div className="space-y-2 pt-1">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div className="flex gap-1">
                          <input
                            type="number"
                            step="0.01"
                            value={it.bagInputKg}
                            onChange={(e) => updateItem(it.id, { bagInputKg: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addWeighedBag(it.id);
                              }
                            }}
                            placeholder="Bag weight (kg)"
                            className="input-field bg-white"
                          />
                          <button
                            type="button"
                            onClick={() => setKeypadTarget({ itemId: it.id, field: 'bagWeight' })}
                            className="btn-secondary !px-3"
                          >
                            <Calculator className="w-4 h-4" />
                          </button>
                        </div>
                        <div className="flex gap-1 items-center">
                          <QrCode className="w-4 h-4 text-stone-500 shrink-0" />
                          <input
                            value={it.bagScanRef}
                            onChange={(e) => updateItem(it.id, { bagScanRef: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addWeighedBag(it.id);
                              }
                            }}
                            placeholder="Optional scan/tag ref"
                            className="input-field bg-white"
                          />
                        </div>
                        <div className="flex gap-1.5">
                          <button type="button" onClick={() => addWeighedBag(it.id)} className="btn-primary flex-1">
                            + Add Bag
                          </button>
                          {[50, 25, 60].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => addWeighedBag(it.id, preset)}
                              className="btn-secondary !px-2.5 text-xs"
                            >
                              +{preset}
                            </button>
                          ))}
                        </div>
                      </div>

                      {it.weighedBags.length > 0 && (
                        <div className="flex flex-wrap gap-2 max-h-36 overflow-y-auto p-2 bg-white rounded-xl border border-stone-200">
                          {it.weighedBags.map((wb, bIdx) => (
                            <div key={wb.id} className="inline-flex items-center gap-1.5 bg-[#FAF7F0] border border-stone-300 rounded-lg px-2.5 py-1 text-xs font-semibold">
                              <span>#{bIdx + 1}: <strong>{wb.netWeightKg} kg</strong></span>
                              {wb.tagRef && <span className="text-stone-500">({wb.tagRef})</span>}
                              <button
                                type="button"
                                onClick={() =>
                                  updateItem(it.id, { weighedBags: it.weighedBags.filter((x) => x.id !== wb.id) })
                                }
                                className="text-red-600 hover:text-red-800 ml-1"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="text-xs font-semibold text-[#1B4D3E]">
                        Bags: <strong>{it.weighedBags.length}</strong> • Weight: <strong>{bagKg.toLocaleString('en-IN')} kg</strong> (individual QR bags will be auto-created)
                      </div>
                    </div>
                  )}

                  <div className="text-xs font-semibold text-stone-700 flex justify-between pt-1">
                    <span>Item Net Weight: <strong>{netKg.toLocaleString('en-IN')} kg</strong></span>
                    <span>Item Amount: <strong className="text-[#1B4D3E]">₹{lineSub.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</strong></span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Freight & Tax Section */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold text-stone-600">Freight & Other Charges (₹)</label>
              <input type="number" step="0.01" value={freightCharges} onChange={(e) => setFreightCharges(e.target.value)} className="input-field" />
            </div>
            {billType === 'GST' ? (
              <div>
                <label className="text-xs font-bold text-stone-600">GST Rate</label>
                <select value={taxId} onChange={(e) => setTaxId(e.target.value)} className="input-field">
                  {(catalog.taxes || []).map((tx: any) => (
                    <option key={tx.id} value={tx.id}>{tx.name}</option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-xs font-bold text-[#1B4D3E] cursor-pointer">
                  <input type="checkbox" checked={autoGenerateBill} onChange={(e) => setAutoGenerateBill(e.target.checked)} className="w-4 h-4 accent-[#1B4D3E]" />
                  Auto-Generate Supply Only Bill on Save
                </label>
              </div>
            )}
          </div>

          {billType === 'GST' && (
            <label className="flex items-center gap-2 text-xs font-bold text-[#1B4D3E] cursor-pointer">
              <input type="checkbox" checked={autoGenerateBill} onChange={(e) => setAutoGenerateBill(e.target.checked)} className="w-4 h-4 accent-[#1B4D3E]" />
              Auto-Generate GST Bill on Save
            </label>
          )}

          <div className="bg-[#FAF7F0] border border-emerald-300 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm space-y-0.5">
              <div>
                Items: <strong>{items.length}</strong> • Total Net Weight: <strong className="text-[#1B4D3E]">{totalNetKgPreview.toLocaleString('en-IN')} kg</strong>
              </div>
              <div className="text-xs text-stone-700">
                Estimated {billType === 'GST' ? `GST Bill (${taxPercentPreview}% tax)` : 'Supply Only Bill (0% tax)'}: <strong>₹{grandTotalPreview.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</strong>
              </div>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={resetCreateForm} className="btn-secondary">Cancel</button>
              <button type="submit" className="btn-primary">Save Truck & Generate Bill</button>
            </div>
          </div>
        </form>
      )}

      {/* Lot List */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {lots.map((lot) => {
          const sum = lot.summary || {};
          return (
            <div key={lot.id} className="card p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-bold text-lg text-[#1B4D3E]">{lot.lot_number}</div>
                  <div className="text-xs text-stone-600">
                    Truck: <strong>{lot.truck_number}</strong> • {lot.receiving_number} • Customer: <strong>{lot.customer_name || lot.supplier_name || 'Walk-in'}</strong>
                    {lot.customer_phone ? ` (${lot.customer_phone})` : ''}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <StatusBadge status={lot.status} />
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-stone-100 border">
                    {lot.bill_type === 'GST' ? 'GST BILL' : 'SUPPLY ONLY'}
                  </span>
                </div>
              </div>

              <div className="text-sm font-semibold">
                {lot.product_name} ({lot.warehouse_name})
                {Number(lot.rate_per_kg || 0) > 0 && (
                  <span className="text-xs text-stone-600 ml-2">• ₹{Number(lot.rate_per_kg).toLocaleString('en-IN')}/kg</span>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2 text-xs">
                <div className="bg-[#FAF7F0] p-2 rounded-lg">
                  <div className="text-stone-500">Received</div>
                  <div className="font-bold text-sm">{Number(lot.received_qty_kg).toLocaleString('en-IN')} kg</div>
                </div>
                <div className="bg-[#FAF7F0] p-2 rounded-lg">
                  <div className="text-stone-500">Bagged ({sum.bag_count || 0})</div>
                  <div className="font-bold text-sm">{Number(sum.total_assigned_to_bags_kg || 0).toLocaleString('en-IN')} kg</div>
                </div>
                <div className="bg-[#FAF7F0] p-2 rounded-lg">
                  <div className="text-stone-500">Sealed</div>
                  <div className="font-bold text-sm">{Number(sum.total_sealed_kg || 0).toLocaleString('en-IN')} kg</div>
                </div>
                <div className="bg-[#FAF7F0] p-2 rounded-lg">
                  <div className="text-stone-500">Milled</div>
                  <div className="font-bold text-sm">{Number(sum.total_consumed_in_production_kg || 0).toLocaleString('en-IN')} kg</div>
                </div>
                <div className="bg-[#FAF7F0] p-2 rounded-lg">
                  <div className="text-stone-500">Wastage Adj</div>
                  <div className="font-bold text-sm">{Number(sum.total_wastage_adjustment_kg || 0).toLocaleString('en-IN')} kg</div>
                </div>
                <div className={`p-2 rounded-lg ${Math.abs(sum.remaining_qty_kg || 0) > 0.5 ? 'bg-amber-50 border border-amber-300' : 'bg-emerald-50'}`}>
                  <div className="text-stone-600">Remaining</div>
                  <div className="font-bold text-sm">{Number(sum.remaining_qty_kg ?? lot.received_qty_kg).toLocaleString('en-IN')} kg</div>
                </div>
              </div>

              <div className="flex flex-wrap gap-2 pt-2 border-t border-stone-200">
                <button onClick={() => openLotBill(lot)} className="btn-amber !min-h-[40px] !py-1.5 text-xs">
                  <FileText className="w-3.5 h-3.5" /> View / Print Bill
                </button>
                {hasPerm('lots.manage') && lot.status !== 'Cancelled' && (
                  <button onClick={() => openEditLotModal(lot)} className="btn-secondary !min-h-[40px] !py-1.5 text-xs text-[#1B4D3E]">
                    <Pencil className="w-3.5 h-3.5" /> Edit
                  </button>
                )}
                {onCreateBagsForLot && hasPerm('bags.create') && lot.status !== 'Completed' && lot.status !== 'Cancelled' && (
                  <button onClick={() => onCreateBagsForLot(lot)} className="btn-primary !min-h-[40px] !py-1.5 text-xs">
                    Create Bags & QR
                  </button>
                )}
                {hasPerm('lots.manage') && lot.status !== 'Completed' && lot.status !== 'Cancelled' && (
                  <>
                    <button onClick={() => setWastageModalLot(lot)} className="btn-secondary !min-h-[40px] !py-1.5 text-xs">
                      <AlertTriangle className="w-3.5 h-3.5 text-[#D97706]" /> Wastage/Adj
                    </button>
                    <button onClick={() => handleCompleteLot(lot)} className="btn-secondary !min-h-[40px] !py-1.5 text-xs">
                      <CheckCircle className="w-3.5 h-3.5 text-emerald-700" /> Complete
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Edit Lot Modal */}
      {editLot && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveEditLot} className="bg-white rounded-2xl max-w-xl w-full p-5 max-h-[90vh] overflow-y-auto space-y-4">
            <div className="flex justify-between items-center border-b border-stone-200 pb-2">
              <div>
                <h3 className="text-lg font-bold text-[#1B4D3E]">Edit Lot {editLot.lot_number}</h3>
                <div className="text-xs text-stone-500">Updates truck info, Stock Ledger & linked Purchase Bill automatically.</div>
              </div>
              <StatusBadge status={editLot.status} />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-bold text-stone-600">Truck Number *</label>
                <input value={editTruckNumber} onChange={(e) => setEditTruckNumber(e.target.value)} className="input-field" required />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Customer Name</label>
                <input value={editCustomerName} onChange={(e) => setEditCustomerName(e.target.value)} list="existing-parties-list" className="input-field" />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Customer Phone</label>
                <input value={editCustomerPhone} onChange={(e) => setEditCustomerPhone(e.target.value)} className="input-field" />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Challan / Slip No</label>
                <input value={editInvoiceNo} onChange={(e) => setEditInvoiceNo(e.target.value)} className="input-field" />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Product / Variety Name *</label>
                <input
                  type="text"
                  value={editProductName}
                  onChange={(e) => setEditProductName(e.target.value)}
                  list="truck-products-list"
                  className="input-field"
                  required
                />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Warehouse (Godown) *</label>
                <select value={editWarehouseId} onChange={(e) => setEditWarehouseId(e.target.value)} className="input-field" required>
                  {catalog.warehouses.map((w: any) => (
                    <option key={w.id} value={w.id}>{w.name}</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label className="text-xs font-bold text-stone-600">Unit</label>
                  <select value={editUnit} onChange={(e) => setEditUnit(e.target.value)} className="input-field">
                    <option value="kg">kg</option>
                    <option value="quintal">Quintal</option>
                    <option value="ton">Ton</option>
                    <option value="bag">Bag (50kg)</option>
                    <option value="g">Gram</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-bold text-stone-600">Net Weight *</label>
                  <input type="number" step="0.001" min="0.001" value={editNetWeight} onChange={(e) => setEditNetWeight(e.target.value)} className="input-field" required />
                </div>
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Rate (₹ per {editRateUnit}) *</label>
                <div className="flex gap-1">
                  <input type="number" step="0.01" min="0" value={editRatePerUnit} onChange={(e) => setEditRatePerUnit(e.target.value)} className="input-field" required />
                  <select value={editRateUnit} onChange={(e) => setEditRateUnit(e.target.value)} className="input-field !w-24">
                    <option value="kg">/kg</option>
                    <option value="quintal">/qtl</option>
                    <option value="ton">/ton</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Freight Charges (₹)</label>
                <input type="number" step="0.01" value={editFreightCharges} onChange={(e) => setEditFreightCharges(e.target.value)} className="input-field" />
              </div>
              <div>
                <label className="text-xs font-bold text-stone-600">Bill Type</label>
                <select value={editBillType} onChange={(e) => setEditBillType(e.target.value as 'SUPPLY_ONLY' | 'GST')} className="input-field">
                  <option value="SUPPLY_ONLY">Supply Only (0%)</option>
                  <option value="GST">GST Bill</option>
                </select>
              </div>
              {editBillType === 'GST' && (
                <div className="sm:col-span-2">
                  <label className="text-xs font-bold text-stone-600">GST Tax Slab</label>
                  <select value={editTaxId} onChange={(e) => setEditTaxId(e.target.value)} className="input-field">
                    {(catalog.taxes || []).map((tx: any) => (
                      <option key={tx.id} value={tx.id}>{tx.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="sm:col-span-2">
                <label className="text-xs font-bold text-stone-600">Notes</label>
                <input value={editNotes} onChange={(e) => setEditNotes(e.target.value)} className="input-field" />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditLot(null)} className="btn-secondary">Cancel</button>
              <button type="submit" className="btn-primary">Save Changes</button>
            </div>
          </form>
        </div>
      )}

      {/* Wastage Modal */}
      {wastageModalLot && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleWastage} className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4">
            <h3 className="font-bold text-lg">Wastage / Adjustment — {wastageModalLot.lot_number}</h3>
            <p className="text-xs text-stone-600">
              Remaining unexplained quantity: <strong>{wastageModalLot.summary?.remaining_qty_kg} kg</strong>
            </p>
            <div>
              <label className="text-xs font-bold text-stone-600">Adjustment Quantity (kg)</label>
              <input type="number" step="0.01" value={wastageKg} onChange={(e) => setWastageKg(e.target.value)} className="input-field" required />
            </div>
            <div>
              <label className="text-xs font-bold text-stone-600">Approved Reason *</label>
              <input value={wastageReason} onChange={(e) => setWastageReason(e.target.value)} placeholder="Dry weight loss / cleaning dust" className="input-field" required />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setWastageModalLot(null)} className="btn-secondary">Cancel</button>
              <button type="submit" className="btn-primary">Approve & Record</button>
            </div>
          </form>
        </div>
      )}

      {keypadTarget && (() => {
        const targetItem = items.find((it) => it.id === keypadTarget.itemId);
        if (!targetItem) return null;
        return (
          <NumericKeypad
            label={keypadTarget.field === 'net' ? `Net Weight (${targetItem.unit})` : 'Single Bag Weight'}
            initialValue={keypadTarget.field === 'net' ? targetItem.netWeight : targetItem.bagInputKg}
            unit={keypadTarget.field === 'bagWeight' ? 'kg' : targetItem.unit}
            onConfirm={(v) => {
              updateItem(
                targetItem.id,
                keypadTarget.field === 'net' ? { netWeight: String(v) } : { bagInputKg: String(v) }
              );
              setKeypadTarget(null);
            }}
            onClose={() => setKeypadTarget(null)}
          />
        );
      })()}

      {activeBill && (
        <BillPreviewModal bill={activeBill} business={business} onClose={() => setActiveBill(null)} />
      )}
    </div>
  );
}
