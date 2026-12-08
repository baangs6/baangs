import { useState } from 'react';
import { PackagePlus, Plus, Trash2, Upload, X } from 'lucide-react';
import { inventoryApi } from '../../api';
import { formatDate, todayInIndia } from '../../utils/dateFormat';
import { money } from './inventoryTools';

const newLine = () => ({ key: crypto.randomUUID(), barcode: '', quantity: '', cost: '', serials: '', openingCost: '' });
const returnLabel = { resellable: 'Resellable', defective: 'Defective', warranty: 'Sent for warranty' };

export default function StockReceipts({ items, onReceived }) {
  const [open, setOpen] = useState(false);
  const [supplier, setSupplier] = useState('');
  const [invoice, setInvoice] = useState('');
  const [date, setDate] = useState(todayInIndia);
  const [lines, setLines] = useState(() => [newLine()]);
  const [receipts, setReceipts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [returnForm, setReturnForm] = useState(null);
  const [pdfDraft, setPdfDraft] = useState(null);

  const uploadBill = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;
    if (file.size > 5 * 1024 * 1024) {
      setError('Choose a PDF no larger than 5 MB.');
      return;
    }
    if ((supplier || invoice || lines.some(row => row.barcode || row.quantity || row.cost || row.serials || row.openingCost))
      && !window.confirm('Replace the current receipt draft with the uploaded invoice?')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await inventoryApi.extractReceiptPdf(file);
      setSupplier((data.supplier || '').slice(0, 200));
      setInvoice((data.invoice_number || '').slice(0, 100));
      setDate(data.invoice_date || '');
      setLines(data.lines.length ? data.lines.map(line => {
        const description = line.description.trim().toLowerCase();
        const matches = items.filter(item => [item.barcode, item.item_name, item.model_number].some(value => value?.trim().toLowerCase() === description));
        return { ...newLine(), description: line.description, discount: line.discount, tax: line.tax,
          barcode: matches.length === 1 ? matches[0].barcode : '', quantity: line.quantity,
          quotedRate: line.unit_cost, cost: line.discount || line.tax ? '' : line.unit_cost, serials: line.serials.join('\n') };
      }) : [newLine()]);
      setPdfDraft(data.text);
      setNotice(data.lines.length ? 'Draft imported. Verify items, quantities, and final unit costs before saving.' : 'No item rows were recognized. Review the extracted text and add products manually.');
    } catch (err) {
      const detail = err.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Unable to read this bill.');
    } finally { setBusy(false); }
  };

  const show = async () => {
    setOpen(true);
    setError('');
    try { setReceipts((await inventoryApi.receipts()).data); }
    catch { setError('Could not load supplier receipt history.'); }
  };

  const change = (key, values) => setLines(rows => rows.map(row => row.key === key ? { ...row, ...values } : row));

  const save = async event => {
    event.preventDefault();
    if (busy || returnForm) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await inventoryApi.receiveStock({
        supplier: supplier.trim(), invoice_number: invoice.trim(), invoice_date: date,
        lines: lines.map(row => ({
          barcode: row.barcode, quantity: Number(row.quantity), unit_cost: Number(row.cost),
          verified_opening_unit_cost: row.openingCost === '' ? null : Number(row.openingCost),
          serial_numbers: row.serials.split(/\r?\n/).map(serial => serial.trim()).filter(Boolean),
          ...(row.description != null && { invoice_details: {
            description: row.description.trim(), printed_unit_rate: row.quotedRate || null,
            discount: row.discount.trim(), tax: row.tax.trim(),
          } }),
        })),
      });
      setReceipts(previous => [data, ...previous]);
      setNotice(`Stock received: ${data.receipt_id}`);
      setInvoice('');
      setLines([newLine()]);
      setPdfDraft(null);
    } catch (err) {
      const detail = err.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Unable to confirm receipt. Check receipt history before retrying.');
      return;
    } finally { setBusy(false); }
    await onReceived();
  };

  const sendReturn = async () => {
    if (busy || !returnForm) return;
    const serials = returnForm.serials;
    const quantity = Number(returnForm.quantity);
    if (!returnForm.barcode || !Number.isFinite(quantity) || quantity <= 0 || !returnForm.reason.trim()) {
      setError('Select a product and enter the return quantity and reason.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await inventoryApi.returnToSupplier(returnForm.receipt, {
        request_id: returnForm.requestId, barcode: returnForm.barcode, quantity, serial_numbers: serials,
        condition: returnForm.condition, reason: returnForm.reason.trim(),
      });
      setReceipts(previous => previous.map(receipt => receipt.receipt_id === returnForm.receipt
        ? { ...receipt, returns: [...(receipt.returns || []), data] } : receipt));
      setReturnForm(null);
      setNotice(`Supplier return recorded: ${data.return_id}`);
    } catch (err) {
      const detail = err.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Unable to confirm supplier return. Check receipt history before retrying.');
      return;
    } finally { setBusy(false); }
    await onReceived();
  };

  return <>
    <button type="button" className="btn btn-secondary" onClick={show}><PackagePlus size={17} /> Receive Stock</button>
    {open && <div className="modal-overlay">
      <section className="modal modal-lg stock-receipt-dialog" role="dialog" aria-modal="true" aria-label="Supplier stock receipt">
        <header className="modal-header"><h3 className="modal-title">Supplier Stock Receipt</h3>
          <button type="button" className="btn-icon" aria-label="Close receipt" disabled={busy} onClick={() => setOpen(false)}><X size={18} /></button>
        </header>
        <form onSubmit={save}>
          <div className="modal-body">
            <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0 }}>
              <label><Upload size={16} /> Upload Supplier Bill (PDF)<input className="form-input" type="file" accept=".pdf,application/pdf" disabled={!!returnForm} onChange={uploadBill} /></label>
              {pdfDraft !== null && <label>Extracted invoice text (draft reference)
                <textarea className="form-input" rows={8} value={pdfDraft} onChange={event => setPdfDraft(event.target.value)} />
              </label>}
              <div className="form-grid">
                <label>Supplier<input className="form-input" required maxLength={200} value={supplier} onChange={event => setSupplier(event.target.value)} /></label>
                <label>Supplier invoice number<input className="form-input" required maxLength={100} value={invoice} onChange={event => setInvoice(event.target.value)} /></label>
                <label>Invoice date<input className="form-input" type="date" required max={todayInIndia()} value={date} onChange={event => setDate(event.target.value)} /></label>
              </div>
              {lines.map((row, index) => <fieldset key={row.key} className="stock-receipt-line">
                <legend>Product {index + 1}</legend>
                {row.description != null && <div className="form-grid">
                  <label>Invoice description<input className="form-input" maxLength={500} value={row.description} onChange={event => change(row.key, { description: event.target.value })} /></label>
                  <label>Printed unit rate<input className="form-input" type="number" min="0" step="any" value={row.quotedRate} onChange={event => change(row.key, { quotedRate: event.target.value })} /></label>
                  <label>Printed discount<input className="form-input" maxLength={80} value={row.discount} onChange={event => change(row.key, { discount: event.target.value })} /></label>
                  <label>Printed tax<input className="form-input" maxLength={80} value={row.tax} onChange={event => change(row.key, { tax: event.target.value })} /></label>
                </div>}
                <div className="form-grid">
                  <label>Inventory item<select className="form-select" required value={row.barcode} onChange={event => change(row.key, { barcode: event.target.value, serials: '', openingCost: '' })}>
                    <option value="">Select item</option>
                    {items.filter(item => item.status == null || item.status === 'active').map(item => <option key={item.barcode} value={item.barcode} disabled={lines.some(other => other.key !== row.key && other.barcode === item.barcode)}>{item.item_name} ({item.barcode})</option>)}
                  </select></label>
                  <label>Quantity<input className="form-input" type="number" min="0.000001" step="any" required value={row.quantity} onChange={event => change(row.key, { quantity: event.target.value })} /></label>
                  <label>Actual unit cost (Rs)<input className="form-input" type="number" min="0" max="100000000" step="0.01" required value={row.cost} onChange={event => change(row.key, { cost: event.target.value })} /></label>
                  <label>Incoming serials<textarea className="form-input" placeholder="One serial number per line" value={row.serials} onChange={event => change(row.key, { serials: event.target.value })} /></label>
                  <label>Verified opening unit cost (optional)<input className="form-input" type="number" min="0" max="100000000" step="0.01" value={row.openingCost} onChange={event => change(row.key, { openingCost: event.target.value })} /></label>
                  {lines.length > 1 && <button type="button" className="btn-icon" aria-label={`Remove product ${index + 1}`} onClick={() => setLines(previous => previous.filter(item => item.key !== row.key))}><Trash2 size={17} /></button>}
                </div>
              </fieldset>)}
              <button type="button" className="btn btn-secondary" disabled={lines.length >= 50} onClick={() => setLines(previous => [...previous, newLine()])}><Plus size={16} /> Add Product</button>
            </fieldset>
            {error && <p role="alert">{error}</p>}
            {notice && <p role="status">{notice}</p>}
            <h4 style={{ marginTop: 20 }}>Recent Receipts</h4>
            {receipts.length === 0 && <p>No receipts to display.</p>}
            {receipts.map(receipt => <details key={receipt.receipt_id}>
              <summary>{receipt.invoice_number} · {receipt.supplier} · {formatDate(receipt.invoice_date)}</summary>
              <ul>{receipt.lines.map(line => <li key={line.barcode}>{line.item_name}: {line.quantity} × {money(line.unit_cost)}{line.serial_numbers.length ? ` (${line.serial_numbers.join(', ')})` : ''}
                {line.invoice_details && <div>{[line.invoice_details.description, line.invoice_details.printed_unit_rate != null && `Printed rate: ${money(line.invoice_details.printed_unit_rate)}`, line.invoice_details.discount && `Discount: ${line.invoice_details.discount}`, line.invoice_details.tax && `Tax: ${line.invoice_details.tax}`].filter(Boolean).join(' · ')}</div>}
              </li>)}</ul>
              {(receipt.returns || []).map(row => <p key={row.return_id}>{row.return_id} · {row.quantity} returned · {returnLabel[row.condition]} · {row.reason}</p>)}
              {returnForm?.receipt !== receipt.receipt_id
                ? <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => {
                  setError('');
                  setReturnForm({ receipt: receipt.receipt_id, requestId: crypto.randomUUID(), barcode: '', quantity: '', serials: [], condition: 'defective', reason: '' });
                }}>Return to Supplier</button>
                : <fieldset className="stock-receipt-line" disabled={busy}>
                  <legend>Return to Supplier</legend>
                  <div className="form-grid">
                    <label>Return product<select className="form-select" value={returnForm.barcode} onChange={event => setReturnForm({ ...returnForm, barcode: event.target.value, quantity: '', serials: [] })}>
                      <option value="">Select item</option>
                      {receipt.lines.map(line => <option key={line.barcode} value={line.barcode}>{line.item_name}</option>)}
                    </select></label>
                    <label>Return quantity<input className="form-input" type="number" min="0.000001" step="any" value={returnForm.quantity} onChange={event => setReturnForm({ ...returnForm, quantity: event.target.value })} /></label>
                    <label>Condition<select className="form-select" value={returnForm.condition} onChange={event => setReturnForm({ ...returnForm, condition: event.target.value })}>
                      {Object.entries(returnLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select></label>
                    <label>Return reason<input className="form-input" maxLength={500} value={returnForm.reason} onChange={event => setReturnForm({ ...returnForm, reason: event.target.value })} /></label>
                  </div>
                  {receipt.lines.find(line => line.barcode === returnForm.barcode)?.serial_numbers.map(serial => <label key={serial}>
                    <input type="checkbox" checked={returnForm.serials.includes(serial)} disabled={(receipt.returns || []).some(row => row.barcode === returnForm.barcode && row.serial_numbers.includes(serial))}
                      onChange={event => {
                        const serials = event.target.checked ? [...returnForm.serials, serial] : returnForm.serials.filter(value => value !== serial);
                        setReturnForm({ ...returnForm, serials, quantity: String(serials.length) });
                      }} /> {serial}
                  </label>)}
                  <div className="stock-actions">
                    <button type="button" className="btn btn-secondary" onClick={() => setReturnForm(null)}>Cancel Return</button>
                    <button type="button" className="btn btn-primary" onClick={sendReturn}>Record Supplier Return</button>
                  </div>
                </fieldset>}
            </details>)}
          </div>
          <footer className="modal-footer">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setOpen(false)}>Close</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !!returnForm}>{busy ? 'Saving...' : 'Save Receipt'}</button>
          </footer>
        </form>
      </section>
    </div>}
  </>;
}
