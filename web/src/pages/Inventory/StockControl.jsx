import { useState } from 'react';
import { ClipboardCheck, X } from 'lucide-react';
import { inventoryApi } from '../../api';
import { formatDateTime } from '../../utils/dateFormat';

export default function StockControl({ items, onSaved }) {
  const [open, setOpen] = useState(false);
  const [barcode, setBarcode] = useState('');
  const [state, setState] = useState(null);
  const [mode, setMode] = useState('count');
  const [quantity, setQuantity] = useState('');
  const [serialText, setSerialText] = useState('');
  const [reason, setReason] = useState('');
  const [releaseId, setReleaseId] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const serials = serialText.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  const serialMode = state?.serialized || serials.length > 0;
  const count = serialMode ? serials.length : Number(quantity);
  const counted = serialMode ? serials.length > 0 || quantity === '0' : quantity !== '';
  const added = serials.filter(value => !state?.serial_numbers.some(serial => serial.toLowerCase() === value.toLowerCase()));
  const missing = state?.serial_numbers.filter(value => !serials.some(serial => serial.toLowerCase() === value.toLowerCase())) || [];

  const reset = () => { setQuantity(''); setSerialText(''); setReason(''); setReleaseId(''); setFeedback(null); };

  const select = async value => {
    setBarcode(value);
    setState(null);
    reset();
    if (!value) return;
    setBusy(true);
    try { setState((await inventoryApi.stockControl(value)).data); }
    catch { setFeedback({ error: 'Could not load stock. Select the item again.' }); }
    finally { setBusy(false); }
  };

  const save = async event => {
    event.preventDefault();
    if (busy || !state || !reason.trim() || (mode !== 'release' && !counted)) return;
    const confirmMessage = mode === 'count' ? `Apply physical count of ${count} to ${state.item_name}?`
      : mode === 'quarantine' ? `Remove ${count} units of ${state.item_name} from available stock?`
        : 'Release this inspected batch back to available stock?';
    if (!window.confirm(confirmMessage)) return;
    setBusy(true);
    setFeedback(null);
    const payload = { version: state.version, quantity: count, serial_numbers: serials, reason: reason.trim() };
    try {
      if (mode === 'release') await inventoryApi.releaseStock(barcode, releaseId, { version: state.version, reason: payload.reason });
      else if (mode === 'quarantine') await inventoryApi.quarantineStock(barcode, payload);
      else await inventoryApi.countStock(barcode, payload);
    } catch (error) {
      const detail = error.response?.data?.detail;
      setFeedback({ error: typeof detail === 'string' ? detail : 'Could not confirm the stock change. Reload before retrying.' });
      return;
    } finally { setBusy(false); }
    await select(barcode);
    setFeedback(previous => previous?.error ? previous : { message: 'Stock movement recorded.' });
    await onSaved();
  };

  return <>
    <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}><ClipboardCheck size={17} /> Stock Control</button>
    {open && <div className="modal-overlay"><section className="modal modal-lg stock-receipt-dialog" role="dialog" aria-modal="true" aria-label="Stock control">
      <header className="modal-header"><h3 className="modal-title">Stock Control</h3>
        <button type="button" className="btn-icon" aria-label="Close stock control" disabled={busy} onClick={() => setOpen(false)}><X size={18} /></button>
      </header>
      <form onSubmit={save}>
        <div className="modal-body">
          {feedback?.error && <p role="alert">{feedback.error}</p>}
          {feedback?.message && <p role="status">{feedback.message}</p>}
          <div className="form-grid">
            <label>Inventory item<select className="form-select" value={barcode} disabled={busy} onChange={event => select(event.target.value)}>
              <option value="">Select item</option>{items.map(item => <option key={item.barcode} value={item.barcode}>{item.item_name} ({item.barcode})</option>)}
            </select></label>
            <label>Stock action<select className="form-select" value={mode} disabled={busy} onChange={event => { setMode(event.target.value); reset(); }}>
              <option value="count">Physical Count</option><option value="quarantine">Quarantine Defective Stock</option><option value="release">Release Inspected Stock</option>
            </select></label>
          </div>
          {state && <>
            <p>Available: {state.quantity} · Quarantined: {state.quarantine.reduce((total, row) => total + row.quantity, 0)}</p>
            {mode !== 'release' && <div className="form-grid">
              <label>{mode === 'count' ? 'Counted available quantity' : 'Quantity to quarantine'}<input className="form-input" type="number" min="0" step="any" value={serialMode && serials.length ? count : quantity} disabled={serialMode && serials.length > 0} onChange={event => setQuantity(event.target.value)} /></label>
              <label>{mode === 'count' ? 'Counted available serials' : 'Serials to quarantine'}<textarea className="form-input" placeholder="One serial number per line" value={serialText} onChange={event => setSerialText(event.target.value)} /></label>
            </div>}
            {mode === 'count' && counted && <div className="stock-receipt-line">
              <strong>Count difference: {Number((count - state.quantity).toFixed(6))}</strong>
              {added.length > 0 && <p>New serials: {added.join(', ')}</p>}
              {missing.length > 0 && <p>Missing serials: {missing.join(', ')}</p>}
            </div>}
            {mode === 'release' && <label>Quarantine batch<select className="form-select" value={releaseId} onChange={event => setReleaseId(event.target.value)} required>
              <option value="">Select batch</option>{state.quarantine.map(row => <option key={row.id} value={row.id}>{row.quantity} units · {formatDateTime(row.created_at)} · {row.reason}</option>)}
            </select></label>}
            <label>Reason<input className="form-input" required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
          </>}
        </div>
        <footer className="modal-footer">
          {barcode && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => select(barcode)}>Reload Stock</button>}
          <button className="btn btn-primary" disabled={busy || !state || (mode === 'release' ? !releaseId : !counted)}>{mode === 'count' ? 'Approve Count' : mode === 'release' ? 'Release Stock' : 'Quarantine Stock'}</button>
        </footer>
      </form>
    </section></div>}
  </>;
}
