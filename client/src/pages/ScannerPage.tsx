import { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, CameraOff, CheckCircle2, AlertTriangle, XCircle, ShieldAlert, Search, ReceiptIndianRupee, RotateCcw } from 'lucide-react';
import { apiFetch, isNetworkError, safeRandomUUID } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/I18nContext';
import { useSync } from '../context/SyncContext';
import { getOfflineBagByQrOrNumber, putOfflineBag } from '../offline/db';
import { StatusBadge } from '../components/StatusBadge';
import { BillPreviewModal, type BillData } from '../components/BillPreviewModal';

type ScanMode = 'RECEIVE' | 'PRINT_VERIFY' | 'SEAL' | 'STOCK_CHECK' | 'DISPATCH' | 'SALE_RETURN' | 'AUDIT';

export function ScannerPage() {
  const { hasPerm, business } = useAuth();
  const { t } = useI18n();
  const { isOnline, snapshot, queueOfflineOp, refreshSnapshot } = useSync();

  const [scanMode, setScanMode] = useState<ScanMode>('SEAL');
  const [cameraActive, setCameraActive] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [enableGps, setEnableGps] = useState(false);
  const [lookupResult, setLookupResult] = useState<any | null>(null);
  const [actionMessage, setActionMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  // Quick Output / Sale state
  const [customers, setCustomers] = useState<any[]>([]);
  const [taxes, setTaxes] = useState<any[]>([]);
  const [saleCustomerName, setSaleCustomerName] = useState('Walk-in Customer');
  const [saleCustomerPhone, setSaleCustomerPhone] = useState('');
  const [saleRatePerKg, setSaleRatePerKg] = useState('');
  const [saleBillType, setSaleBillType] = useState<'SUPPLY_ONLY' | 'GST'>('SUPPLY_ONLY');
  const [saleTaxId, setSaleTaxId] = useState('');
  const [activeBill, setActiveBill] = useState<BillData | null>(null);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const readerId = 'ricemill-qr-reader';

  useEffect(() => {
    if (isOnline) {
      Promise.all([
        apiFetch<any[]>('/masters/customers').catch(() => []),
        apiFetch<any>('/masters/catalog').catch(() => ({ taxes: [] })),
      ]).then(([custs, cat]) => {
        setCustomers(custs);
        const taxList = cat?.taxes || [];
        setTaxes(taxList);
        if (!saleTaxId && taxList.length) {
          const gst = taxList.find((tx: any) => tx.rate_percent > 0) || taxList[0];
          setSaleTaxId(gst.id);
        }
      });
    } else if (snapshot) {
      setCustomers(snapshot.customers || []);
      const taxList = snapshot.taxes || [];
      setTaxes(taxList);
      if (!saleTaxId && taxList.length) {
        const gst = taxList.find((tx: any) => tx.rate_percent > 0) || taxList[0];
        setSaleTaxId(gst.id);
      }
    }
  }, [isOnline, snapshot]);

  const stopCamera = async () => {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
        await scannerRef.current.clear();
      } catch {
        // ignore stop cleanup error
      }
      scannerRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  const startCamera = async () => {
    setActionMessage(null);
    try {
      const qr = new Html5Qrcode(readerId);
      scannerRef.current = qr;
      setCameraActive(true);
      await qr.start(
        { facingMode: 'environment' },
        { fps: 12, qrbox: { width: 240, height: 240 } },
        (decodedText) => {
          setManualToken(decodedText);
          handleLookup(decodedText);
          stopCamera();
        },
        () => {}
      );
    } catch (err: any) {
      setCameraActive(false);
      setActionMessage({
        type: 'err',
        text: `Camera unavailable (${err?.message || 'permission denied'}). Use hardware scanner or manual input below.`,
      });
    }
  };

  const handleLookup = async (rawInput?: string) => {
    const query = (rawInput ?? manualToken).trim();
    if (!query) return;
    setActionMessage(null);
    setBusy(true);

    try {
      if (isOnline) {
        // Support looking up either QR token or Bag Number via lookup-qr / bags search
        let res = await apiFetch('/bags/lookup-qr', {
          method: 'POST',
          body: JSON.stringify({ token: query }),
        });
        if (res.validity === 'UNKNOWN' && !query.startsWith('RM1-')) {
          const list = await apiFetch<any[]>(`/bags?search=${encodeURIComponent(query)}`);
          if (list.length > 0) {
            res = await apiFetch('/bags/lookup-qr', {
              method: 'POST',
              body: JSON.stringify({ token: list[0].qr_token }),
            });
          }
        }
        setLookupResult(res);
        if (res.bag) {
          await putOfflineBag(res.bag);
          const prefill = res.bag.sale_price_per_kg || res.bag.cost_rate_per_kg || '';
          setSaleRatePerKg(prefill ? String(prefill) : '');
        }
      } else {
        // Offline IndexedDB fallback!
        const bag = await getOfflineBagByQrOrNumber(query);
        if (!bag) {
          setLookupResult({ validity: 'UNKNOWN', token: query, bag: null, offline: true });
        } else {
          let validity = 'VALID';
          if (bag.current_status === 'Cancelled') validity = 'CANCELLED';
          else if (bag.current_status === 'Damaged') validity = 'DAMAGED';
          else if (['Sold', 'Delivered'].includes(bag.current_status)) validity = 'SOLD';
          else if (['Sealed', 'In Stock'].includes(bag.current_status)) validity = 'ALREADY_SEALED';
          setLookupResult({ validity, token: bag.qr_token, bag, offline: true });
          const prefill = bag.sale_price_per_kg || bag.cost_rate_per_kg || '';
          setSaleRatePerKg(prefill ? String(prefill) : '');
        }
      }
    } catch (err: any) {
      setActionMessage({ type: 'err', text: err.message || 'Lookup failed' });
    } finally {
      setBusy(false);
    }
  };

  const getGps = (): Promise<{ lat: number; lng: number } | null> => {
    if (!enableGps || !navigator.geolocation) return Promise.resolve(null);
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve(null),
        { timeout: 3000 }
      );
    });
  };

  const handleTransition = async (newStatus: string) => {
    const bag = lookupResult?.bag;
    if (!bag) return;
    setActionMessage(null);
    setBusy(true);

    try {
      const gps = await getGps();
      const idempotencyKey = safeRandomUUID();

      if (isOnline) {
        const res = await apiFetch(`/bags/${bag.id}/transition`, {
          method: 'POST',
          body: JSON.stringify({
            newStatus,
            scanMode,
            note: note || `Scanned in ${scanMode} mode`,
            gpsLat: gps?.lat ?? null,
            gpsLng: gps?.lng ?? null,
            idempotencyKey,
          }),
        });
        const refreshed = await apiFetch('/bags/lookup-qr', {
          method: 'POST',
          body: JSON.stringify({ token: bag.qr_token }),
        });
        setLookupResult(refreshed);
        if (refreshed.bag) await putOfflineBag(refreshed.bag);
        setActionMessage({
          type: 'ok',
          text: `${bag.bag_number} -> ${res.newStatus} recorded cleanly.`,
        });
        refreshSnapshot();
      } else {
        // Offline transition validation & durable outbox queue
        if (newStatus === 'Sealed' && ['Sealed', 'In Stock', 'Sold', 'Delivered', 'Cancelled', 'Damaged'].includes(bag.current_status)) {
          throw new Error(t('scanner.alreadySealed'));
        }
        await queueOfflineOp('BAG_TRANSITION', `BAG_${newStatus.toUpperCase()}`, {
          bagId: bag.id,
          newStatus,
          scanMode,
          note: note || `Offline scan (${scanMode})`,
          gpsLat: gps?.lat ?? null,
          gpsLng: gps?.lng ?? null,
        });
        const updatedBag = { ...bag, current_status: newStatus, sync_status: 'Local' };
        await putOfflineBag(updatedBag);
        setLookupResult({ ...lookupResult, validity: newStatus === 'Sealed' ? 'ALREADY_SEALED' : 'VALID', bag: updatedBag });
        setActionMessage({
          type: 'ok',
          text: `${bag.bag_number} -> ${newStatus} saved offline (queued for sync).`,
        });
      }
      setNote('');
    } catch (err: any) {
      setActionMessage({ type: 'err', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleOutputSale = async (e: React.FormEvent) => {
    e.preventDefault();
    const bag = lookupResult?.bag;
    if (!bag) return;
    setActionMessage(null);

    const rateNum = Number(saleRatePerKg || 0);
    if (Number.isNaN(rateNum) || rateNum < 0) {
      setActionMessage({ type: 'err', text: 'Enter a valid sale rate per kg (₹).' });
      return;
    }

    const payload = {
      bagId: bag.id,
      customerName: saleCustomerName.trim() || 'Walk-in Customer',
      customerPhone: saleCustomerPhone.trim() || undefined,
      ratePerKg: rateNum,
      billType: saleBillType,
      taxId: saleBillType === 'GST' ? saleTaxId || null : null,
      note: note.trim() || `QR Scanner Output Sale (${bag.bag_number})`,
    };

    const recordOfflineSale = async () => {
      const qty = Number(bag.net_weight_kg || 0);
      const sub = Number((qty * rateNum).toFixed(2));
      const taxObj = taxes.find((t: any) => t.id === saleTaxId);
      const taxPct = saleBillType === 'GST' ? Number(taxObj?.rate_percent || 0) : 0;
      const taxAmt = Number(((sub * taxPct) / 100).toFixed(2));
      const totalAmt = Number((sub + taxAmt).toFixed(2));
      const op = await queueOfflineOp('SCAN_SELL', 'SCAN_SELL_BAG_OFFLINE', payload);
      const updatedBag = { ...bag, current_status: 'Sold', sync_status: 'Local' };
      await putOfflineBag(updatedBag);
      setLookupResult({ ...lookupResult, validity: 'SOLD', bag: updatedBag });
      setActionMessage({
        type: 'ok',
        text: `Output Sale recorded OFFLINE for ${bag.bag_number} (₹${totalAmt}). Will update Sales, Stock & Dashboard on sync!`,
      });
      setActiveBill({
        docNumber: `OFF-SAL-${op.idempotencyKey.slice(0, 5).toUpperCase()}`,
        docDate: new Date().toISOString().slice(0, 10),
        billType: saleBillType,
        partyLabel: 'Customer',
        partyName: payload.customerName,
        partyPhone: payload.customerPhone,
        subtotal: sub,
        taxAmount: taxAmt,
        totalAmount: totalAmt,
        lines: [
          {
            description: `${bag.product_name} (${bag.bag_number})`,
            qtyKg: qty,
            ratePerKg: rateNum,
            taxRatePercent: taxPct,
            taxAmount: taxAmt,
            lineTotal: totalAmt,
          },
        ],
      });
    };

    setBusy(true);
    try {
      if (isOnline && !String(bag.id).startsWith('offline-')) {
        const res = await apiFetch<{ sale: any; bag: any }>(`/bags/${bag.id}/sell`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const refreshed = await apiFetch('/bags/lookup-qr', {
          method: 'POST',
          body: JSON.stringify({ token: bag.qr_token }),
        });
        setLookupResult(refreshed);
        if (refreshed.bag) await putOfflineBag(refreshed.bag);
        setActionMessage({
          type: 'ok',
          text: `Output recorded! Bag ${bag.bag_number} marked SOLD • Sales Invoice ${res.sale.doc_number} (₹${res.sale.total_amount}) added to Sales, Stock & Dashboard.`,
        });
        setActiveBill({
          docNumber: res.sale.doc_number,
          docDate: res.sale.doc_date,
          billType: res.sale.bill_type || saleBillType,
          partyLabel: 'Customer',
          partyName: res.sale.customer_name || payload.customerName,
          partyPhone: res.sale.customer_phone || payload.customerPhone,
          partyGstin: res.sale.customer_gstin,
          subtotal: res.sale.subtotal,
          freightAmount: res.sale.freight_amount || 0,
          discountAmount: res.sale.discount_amount || 0,
          taxAmount: res.sale.tax_amount || 0,
          totalAmount: res.sale.total_amount,
          lines: (res.sale.lines || []).map((l: any) => ({
            description: l.description || l.product_name,
            hsnCode: l.hsn_code,
            qtyKg: l.qty_kg,
            ratePerKg: l.rate_per_kg,
            taxRatePercent: l.tax_rate_percent,
            taxAmount: l.tax_amount,
            lineTotal: l.line_total,
          })),
        });
        refreshSnapshot();
      } else {
        await recordOfflineSale();
      }
      setNote('');
    } catch (err: any) {
      if (isNetworkError(err)) {
        await recordOfflineSale();
      } else {
        setActionMessage({ type: 'err', text: err.message });
      }
    } finally {
      setBusy(false);
    }
  };

  const renderValidityBanner = () => {
    if (!lookupResult) return null;
    const v = lookupResult.validity;
    if (v === 'VALID') {
      return (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-400 text-emerald-950 flex items-center gap-2 font-bold">
          <CheckCircle2 className="w-6 h-6 text-emerald-700 shrink-0" />
          <span>{t('scanner.validBag')}</span>
        </div>
      );
    }
    if (v === 'ALREADY_SEALED') {
      return (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-400 text-amber-950 flex items-center gap-2 font-bold">
          <AlertTriangle className="w-6 h-6 text-[#D97706] shrink-0" />
          <span>{t('scanner.alreadySealed')}</span>
        </div>
      );
    }
    if (v === 'OTHER_BUSINESS') {
      return (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-400 text-red-950 flex items-center gap-2 font-bold">
          <ShieldAlert className="w-6 h-6 text-red-700 shrink-0" />
          <span>{t('scanner.otherBusiness')}</span>
        </div>
      );
    }
    if (v === 'UNKNOWN') {
      return (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-400 text-red-950 flex items-center gap-2 font-bold">
          <XCircle className="w-6 h-6 text-red-700 shrink-0" />
          <span>{t('scanner.unknownToken')}</span>
        </div>
      );
    }
    const mapMsg: Record<string, string> = {
      SOLD: t('scanner.soldBag'),
      CANCELLED: t('scanner.cancelledBag'),
      DAMAGED: t('scanner.damagedBag'),
    };
    return (
      <div className="p-3.5 rounded-xl bg-red-50 border border-red-400 text-red-950 flex items-center gap-2 font-bold">
        <AlertTriangle className="w-6 h-6 text-red-700 shrink-0" />
        <span>{mapMsg[v] || v}</span>
      </div>
    );
  };

  const bag = lookupResult?.bag;

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      <div className="card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-bold text-[#1B4D3E]">{t('scanner.title')}</h1>
          <label className="flex items-center gap-2 text-xs font-semibold text-stone-600 cursor-pointer">
            <input
              type="checkbox"
              checked={enableGps}
              onChange={(e) => setEnableGps(e.target.checked)}
              className="w-4 h-4 accent-[#1B4D3E]"
            />
            Record GPS (Opt-in)
          </label>
        </div>

        {/* Scan Mode Selector */}
        <div>
          <label className="block text-xs font-bold uppercase text-stone-500 mb-1.5">
            {t('scanner.mode')}
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(['SEAL', 'RECEIVE', 'PRINT_VERIFY', 'STOCK_CHECK', 'DISPATCH', 'SALE_RETURN', 'AUDIT'] as ScanMode[]).map(
              (m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setScanMode(m)}
                  className={`px-3 py-2.5 rounded-xl text-xs font-bold border transition ${
                    scanMode === m
                      ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]'
                      : 'bg-[#FAF7F0] text-[#1F2937] border-stone-300 hover:bg-stone-200'
                  }`}
                >
                  {t(`scanner.modes.${m}`)}
                </button>
              )
            )}
          </div>
        </div>

        {/* Camera Scanner Box */}
        <div className="space-y-2">
          <div id={readerId} className={cameraActive ? 'w-full rounded-xl overflow-hidden border border-stone-300' : 'hidden'} />
          <div className="flex flex-wrap gap-2">
            {!cameraActive ? (
              <button type="button" onClick={startCamera} className="btn-primary flex-1">
                <Camera className="w-5 h-5" /> {t('scanner.startCamera')}
              </button>
            ) : (
              <button type="button" onClick={stopCamera} className="btn-danger flex-1">
                <CameraOff className="w-5 h-5" /> {t('scanner.stopCamera')}
              </button>
            )}
          </div>
        </div>

        {/* Manual / USB Barcode Scanner Input */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleLookup();
          }}
          className="flex gap-2"
        >
          <input
            type="text"
            value={manualToken}
            onChange={(e) => setManualToken(e.target.value)}
            placeholder={t('scanner.manualInput')}
            className="input-field flex-1 font-mono text-sm"
          />
          <button type="submit" disabled={busy} className="btn-secondary shrink-0">
            <Search className="w-5 h-5" /> {t('scanner.lookup')}
          </button>
        </form>
      </div>

      {actionMessage && (
        <div
          className={`p-4 rounded-2xl border font-semibold text-sm ${
            actionMessage.type === 'ok'
              ? 'bg-emerald-50 border-emerald-400 text-emerald-950'
              : 'bg-red-50 border-red-400 text-red-950'
          }`}
        >
          {actionMessage.text}
        </div>
      )}

      {lookupResult && (
        <div className="card p-4 space-y-4">
          {renderValidityBanner()}

          {bag && (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-200 pb-3">
                <div>
                  <div className="text-2xl font-bold text-[#1F2937]">{bag.bag_number}</div>
                  <div className="text-sm font-semibold text-[#1B4D3E]">
                    {bag.product_name} {bag.variety_name ? `• ${bag.variety_name}` : ''} {bag.grade_name ? `• ${bag.grade_name}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge status={bag.current_status} />
                  {bag.sync_status && <StatusBadge status={bag.sync_status} />}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
                <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                  <div className="text-xs text-stone-500">Net Weight</div>
                  <div className="font-bold text-base">{bag.net_weight_kg} kg</div>
                </div>
                <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                  <div className="text-xs text-stone-500">Warehouse</div>
                  <div className="font-bold">{bag.warehouse_name}</div>
                </div>
                <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                  <div className="text-xs text-stone-500">Lot / Batch</div>
                  <div className="font-bold">{bag.lot_number || bag.production_batch_number || bag.batch_lot_ref || '—'}</div>
                </div>
                <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                  <div className="text-xs text-stone-500">Truck / Source</div>
                  <div className="font-bold">{bag.truck_number || bag.source_type}</div>
                </div>
                <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                  <div className="text-xs text-stone-500">Packing Date</div>
                  <div className="font-bold">{bag.packing_date}</div>
                </div>
                {bag.cost_rate_per_kg !== undefined && (
                  <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                    <div className="text-xs text-stone-500">Cost Rate (Restricted)</div>
                    <div className="font-bold">₹{bag.cost_rate_per_kg}/kg</div>
                  </div>
                )}
                {Number(bag.sale_price_per_kg || 0) > 0 && (
                  <div className="bg-[#FAF7F0] p-2.5 rounded-xl">
                    <div className="text-xs text-stone-500">Sale Rate / kg</div>
                    <div className="font-bold text-[#1B4D3E]">₹{bag.sale_price_per_kg}/kg</div>
                  </div>
                )}
              </div>

              {/* Quick Output / Record Sale Box */}
              {hasPerm('sales.manage') &&
                !['Sold', 'Delivered', 'Cancelled', 'Damaged', 'Rejected'].includes(bag.current_status) && (
                  <form onSubmit={handleOutputSale} className="p-3.5 rounded-2xl bg-emerald-50/70 border border-emerald-300 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-sm text-[#1B4D3E] flex items-center gap-1.5">
                        <ReceiptIndianRupee className="w-4 h-4" /> Stock Output / Record Sale (Sell Bag)
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSaleBillType('SUPPLY_ONLY')}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${
                            saleBillType === 'SUPPLY_ONLY' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                          }`}
                        >
                          Supply Only
                        </button>
                        <button
                          type="button"
                          onClick={() => setSaleBillType('GST')}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${
                            saleBillType === 'GST' ? 'bg-[#1B4D3E] text-white border-[#1B4D3E]' : 'bg-white border-stone-300'
                          }`}
                        >
                          GST Bill
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <div>
                        <label className="text-xs font-bold text-stone-600">Customer Name</label>
                        <input
                          type="text"
                          value={saleCustomerName}
                          onChange={(e) => setSaleCustomerName(e.target.value)}
                          list="scanner-customers-list"
                          placeholder="Walk-in Customer"
                          className="input-field !min-h-[40px] text-sm"
                          required
                        />
                        <datalist id="scanner-customers-list">
                          {customers.map((c) => (
                            <option key={c.id} value={c.name} />
                          ))}
                        </datalist>
                      </div>
                      <div>
                        <label className="text-xs font-bold text-stone-600">Customer Phone</label>
                        <input
                          type="text"
                          value={saleCustomerPhone}
                          onChange={(e) => setSaleCustomerPhone(e.target.value)}
                          placeholder="Optional mobile"
                          className="input-field !min-h-[40px] text-sm"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-bold text-stone-600">Sale Rate (₹ / kg) *</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={saleRatePerKg}
                          onChange={(e) => setSaleRatePerKg(e.target.value)}
                          placeholder="e.g. 52"
                          className="input-field !min-h-[40px] text-sm"
                          required
                        />
                      </div>
                    </div>

                    {saleBillType === 'GST' && taxes.length > 0 && (
                      <div>
                        <label className="text-xs font-bold text-stone-600">GST Tax Slab</label>
                        <select value={saleTaxId} onChange={(e) => setSaleTaxId(e.target.value)} className="input-field !min-h-[40px] text-sm">
                          {taxes.map((tx: any) => (
                            <option key={tx.id} value={tx.id}>{tx.name} ({tx.rate_percent}%)</option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="text-xs font-semibold text-emerald-950">
                        Total Sale: ₹{(Number(bag.net_weight_kg || 0) * Number(saleRatePerKg || 0)).toLocaleString('en-IN', { maximumFractionDigits: 2 })} ({bag.net_weight_kg} kg)
                      </span>
                      <button type="submit" disabled={busy} className="btn-primary !min-h-[42px] text-sm">
                        <ReceiptIndianRupee className="w-4 h-4" /> Output — Record Sale
                      </button>
                    </div>
                  </form>
                )}

              {/* Action Controls */}
              <div className="space-y-3 pt-2 border-t border-stone-200">
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional scan note / reason..."
                  className="input-field text-sm"
                />
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {hasPerm('bags.seal') &&
                    ['Generated', 'Printed', 'Applied', 'Filled', 'Weighed', 'Scanned'].includes(bag.current_status) && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleTransition('Sealed')}
                        className="btn-primary text-base"
                      >
                        <CheckCircle2 className="w-5 h-5" /> {t('scanner.sealNow')}
                      </button>
                    )}

                  {bag.current_status === 'Sealed' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTransition('In Stock')}
                      className="btn-primary"
                    >
                      {t('scanner.markInStock')}
                    </button>
                  )}

                  {['Sealed', 'In Stock', 'Reserved'].includes(bag.current_status) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTransition('Damaged')}
                      className="btn-danger"
                    >
                      {t('scanner.markDamaged')}
                    </button>
                  )}

                  {bag.current_status === 'Damaged' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTransition('In Stock')}
                      className="btn-primary"
                    >
                      <RotateCcw className="w-4 h-4" /> Revoke Damaged (Restore to Stock)
                    </button>
                  )}

                  {scanMode === 'PRINT_VERIFY' && bag.current_status === 'Printed' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTransition('Applied')}
                      className="btn-secondary"
                    >
                      Verify Label Applied
                    </button>
                  )}
                </div>
              </div>

              {/* Immutable Event History */}
              {Array.isArray(bag.events) && bag.events.length > 0 && (
                <div className="pt-3 border-t border-stone-200">
                  <h3 className="text-xs font-bold uppercase text-stone-500 mb-2">
                    Immutable Bag Event History
                  </h3>
                  <div className="space-y-1.5 max-h-56 overflow-y-auto">
                    {bag.events.map((ev: any) => (
                      <div key={ev.id} className="text-xs p-2 rounded-lg bg-[#FAF7F0] border border-stone-200 flex justify-between gap-2">
                        <div>
                          <span className="font-bold text-[#1B4D3E]">
                            {ev.previous_status ? `${ev.previous_status} → ` : ''}{ev.new_status}
                          </span>
                          {ev.note && <span className="text-stone-600 ml-2">({ev.note})</span>}
                          <div className="text-stone-500">By {ev.user_name || ev.user_id} • Mode: {ev.scan_mode || '—'}</div>
                        </div>
                        <div className="text-stone-500 shrink-0">
                          {new Date(ev.occurred_at).toLocaleString('en-IN')}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {activeBill && <BillPreviewModal bill={activeBill} business={business} onClose={() => setActiveBill(null)} />}
    </div>
  );
}
