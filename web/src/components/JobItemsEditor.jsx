import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MdAdd, MdClose, MdDelete, MdEdit } from 'react-icons/md';
import { inventoryApi, jobsApi } from '../api';
import { useAuth } from '../context/useAuth';
import './JobItemsEditor.css';
import { groupJobItems } from '../utils/groupJobItems';

const money = value => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const serialNumbers = stock => [...new Set([...(stock?.serial_numbers || []), ...(stock?.serial_number || '').split(',')].map(value => String(value).trim()).filter(Boolean))];

export default function JobItemsEditor({ job, onSaved, invoice = false, locked = false }) {
  const { user } = useAuth();
  const canEdit = !locked && ['admin', 'manager'].includes(user?.role);
  const dialog = useRef(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState('');
  const [items, setItems] = useState([]);
  const [originalItems, setOriginalItems] = useState([]);
  const [returnReason, setReturnReason] = useState('');
  const [catalogue, setCatalogue] = useState([]);
  const [selected, setSelected] = useState('');
  const [selectedBarcode, setSelectedBarcode] = useState('');
  const [selectedSerials, setSelectedSerials] = useState([]);
  const selectedStock = catalogue.find(item => item.barcode === (selectedBarcode || selected));
  const matches = selected.trim() ? catalogue.filter(item => [item.item_name, item.barcode, item.model_number, ...serialNumbers(item)].some(value => String(value || '').toLowerCase().includes(selected.trim().toLowerCase()))) : [];
  const displayed = open ? items : (job.inventory_used || []);
  const editGroups = groupJobItems(items);
  const productGroups = groupJobItems(job.inventory_used || []);
  const returnsStock = originalItems.some(item =>
    items.reduce((total, row) => total + (row.barcode === item.barcode ? Number(row.quantity_used || 0) : 0), 0) <
    originalItems.reduce((total, row) => total + (row.barcode === item.barcode ? Number(row.quantity_used || 0) : 0), 0));

  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);

  const startEditing = async () => {
    setOpen(true);
    setLoading(true);
    setError('');
    setSelected('');
    setSelectedBarcode('');
    setSelectedSerials([]);
    setReturnReason('');
    try {
      const [used, stock] = await Promise.all([jobsApi.items(job.job_id), inventoryApi.list({ available_only: true })]);
      setVersion(used.data.version);
      setCatalogue(stock.data);
      setOriginalItems(used.data.items);
      setItems(used.data.items.map(row => ({ ...row, usage_id: row._id, key: row._id,
        unit_selling_price: row.unit_selling_price ?? stock.data.find(item => item.barcode === row.barcode)?.selling_price ?? 0,
      })));
    } catch (err) {
      setError(err.response?.data?.detail || 'Unable to load job items');
      setVersion('');
    } finally {
      setLoading(false);
    }
  };

  const add = () => {
    const stock = selectedStock;
    if (!stock) { setError('Select a product from Inventory'); return; }
    if (serialNumbers(stock).length && !selectedSerials.length) { setError('Select at least one serial number'); return; }
    const serials = selectedSerials.length ? selectedSerials : [''];
    setItems(rows => [...rows, ...serials.map(serial => ({ key: crypto.randomUUID(), usage_id: null,
      barcode: stock.barcode, item_name: stock.item_name, model_number: stock.model_number,
      quantity_used: 1, unit_selling_price: stock.selling_price || 0,
      serial_number: serial, warranty_years: stock.warranty_years ?? null,
    }))]);
    setSelected('');
    setSelectedBarcode('');
    setSelectedSerials([]);
    setError('');
  };
  const change = (key, field, value) => setItems(rows => rows.map(row => row.key === key ? { ...row, [field]: value } : row));
  const changeGroup = (group, field, value) => {
    const keys = new Set(group.records.map(row => row.key));
    setItems(rows => rows.map(row => keys.has(row.key) ? { ...row, [field]: value } : row));
  };

  const save = async event => {
    event.preventDefault();
    event.stopPropagation();
    setSaving(true);
    setError('');
    try {
      await jobsApi.editItems(job.job_id, { version, return_reason: returnsStock ? returnReason : null, items: items.map(row => ({
        usage_id: row.usage_id, barcode: row.barcode, quantity_used: Number(row.quantity_used),
        unit_selling_price: Number(row.unit_selling_price), serial_number: row.serial_number || null,
        warranty_years: row.warranty_years === null || row.warranty_years === '' ? null : Number(row.warranty_years),
      })) });
      // Close after a successful save so a refresh failure cannot resubmit stock changes.
      setOpen(false);
      try { await onSaved(); }
      catch { setError('Items were saved, but the page could not refresh. Reload to see the updated totals'); }
    } catch (err) {
      const detail = err.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Unable to save job items. Please refresh and try again');
    } finally {
      setSaving(false);
    }
  };

  const total = displayed.reduce((sum, row) => sum + Number(row.quantity_used || 0) * Number(row.unit_selling_price || 0), 0);
  return (
    <div className={invoice ? undefined : 'job-detail-panel job-items-section'}>
      <div className="job-items-heading">
        {!invoice && <h3 className="job-detail-section-title">Products Used</h3>}
        {canEdit && <button type="button" className="btn btn-secondary btn-sm" onClick={startEditing}>{invoice ? <MdAdd /> : <MdEdit />} {invoice ? 'Add / Edit Items' : 'Edit Items'}</button>}
      </div>
      {!open && error && <p role="alert" className="job-items-error">{error}</p>}
      {!invoice && <div className="table-wrapper">
        <table className="table">
          <thead><tr><th>Product</th><th>Serial Number</th><th>Quantity</th><th>Unit Price</th><th>Amount</th></tr></thead>
          <tbody>{productGroups.map((row, index) => <tr key={row._id || index}>
            <td>{row.item_name || row.barcode}{row.model_number && <small className="job-item-model">{row.model_number}</small>}</td>
            <td>{row.records.map(record => record.serial_number).filter(Boolean).join(', ') || '-'}</td><td>{row.quantity_used}</td><td>Rs {money(row.unit_selling_price)}</td>
            <td>Rs {money(row.quantity_used * row.unit_selling_price)}</td>
          </tr>)}{!job.inventory_used?.length && <tr><td colSpan={5}>No products recorded</td></tr>}</tbody>
        </table>
      </div>}
      {open && createPortal(<dialog ref={dialog} className="job-items-dialog" aria-labelledby="job-items-title"
        onCancel={event => { if (saving) event.preventDefault(); else setOpen(false); }}>
        <form onSubmit={save}>
          <div className="modal-header"><h3 id="job-items-title">Edit Job Items</h3>
            <button type="button" className="btn-icon" aria-label="Close item editor" disabled={saving} onClick={() => setOpen(false)}><MdClose /></button>
          </div>
          <div className="modal-body">
            {error && <p role="alert" className="job-items-error">{error}</p>}
            {loading ? <p role="status">Loading items...</p> : <fieldset disabled={saving || !version}>
              <div className="job-items-add">
                <label htmlFor="job-item-catalogue">Inventory product</label>
                <input id="job-item-catalogue" className="form-input" value={selected} autoComplete="off"
                  onChange={event => { setSelected(event.target.value); setSelectedBarcode(''); setSelectedSerials([]); }} placeholder="Search item name, model, barcode or serial number" />
                <button type="button" className="btn btn-secondary" onClick={add}><MdAdd /> Add Item</button>
              </div>
              {selected.trim() && !selectedBarcode && <ul className="job-product-results" aria-label="Inventory search results">
                {matches.map(stock => <li key={stock.barcode}><button type="button" onClick={() => { setSelectedBarcode(stock.barcode); setSelected(`${stock.item_name} (${stock.barcode})`); setSelectedSerials([]); setError(''); }}><strong>{stock.item_name}</strong><span>{stock.model_number || '-'} | {stock.barcode} | Stock: {stock.current_quantity} | Rs {money(stock.selling_price)}</span></button></li>)}
                {!matches.length && <li>No matching inventory products</li>}
              </ul>}
              {selectedStock && serialNumbers(selectedStock).length > 0 && <fieldset className="job-serial-picker"><legend>Serial Numbers - {selectedStock.item_name}</legend>
                {serialNumbers(selectedStock).map(serial => {
                  const used = items.some(row => row.barcode === selectedStock.barcode && row.serial_number?.trim().toLowerCase() === serial.toLowerCase());
                  return <label key={serial}><input type="checkbox" checked={selectedSerials.includes(serial)} disabled={used} onChange={event => { setSelectedSerials(values => event.target.checked ? [...values, serial] : values.filter(value => value !== serial)); setError(''); }} />{serial}{used && <small>Already selected</small>}</label>;
                })}
                <span>{selectedSerials.length} selected</span>
              </fieldset>}
              <div className="table-wrapper"><table className="table job-items-edit-table">
                <thead><tr><th>Product</th><th>Quantity</th><th>Unit Price (Rs)</th><th>Serial Number</th><th>Warranty</th><th>Amount (Rs)</th><th aria-label="Actions" /></tr></thead>
                <tbody>{editGroups.map((row, index) => <tr key={row.key}>
                  <td>{row.item_name || row.barcode}<small className="job-item-model">{row.model_number}</small></td>
                  <td><input aria-label={`Quantity for item ${index + 1}`} className="form-input" type="number" min="0.001" step="any" required readOnly={row.records.length > 1 || (!!row.serial_number && Number(row.quantity_used) === 1)} value={row.quantity_used} onChange={event => change(row.key, 'quantity_used', event.target.value)} /></td>
                  <td><input aria-label={`Price for item ${index + 1}`} className="form-input" type="number" min="0" step="0.01" required value={row.unit_selling_price} onChange={event => changeGroup(row, 'unit_selling_price', event.target.value)} /></td>
                  <td>{row.records.map((record, serialIndex) => <input key={record.key} aria-label={serialIndex === 0 ? `Serial number for item ${index + 1}` : `Serial number ${serialIndex + 1} for item ${index + 1}`} className="form-input" style={{ marginBottom: 6 }} list={`job-serial-options-${index}`} maxLength={256} value={record.serial_number || ''} onChange={event => change(record.key, 'serial_number', event.target.value)} />)}<datalist id={`job-serial-options-${index}`}>{serialNumbers(catalogue.find(stock => stock.barcode === row.barcode)).filter(serial => !items.some(other => other.barcode === row.barcode && other.serial_number === serial)).map(serial => <option key={serial} value={serial} />)}</datalist></td>
                  <td><select aria-label={`Warranty for item ${index + 1}`} className="form-select" value={row.warranty_years ?? ''} onChange={event => changeGroup(row, 'warranty_years', event.target.value)}>
                    <option value="">Not recorded</option><option value="0">No warranty</option>
                    {[1, 2, 3, 4, 5].map(year => <option key={year} value={year}>{year} year{year > 1 ? 's' : ''}</option>)}
                  </select></td>
                  <td>{money(row.quantity_used * row.unit_selling_price)}</td>
                  <td><button type="button" className="btn-icon" aria-label={`Remove item ${index + 1}`} title="Remove item" onClick={() => setItems(rows => rows.filter(item => !row.records.some(record => record.key === item.key)))}><MdDelete /></button></td>
                </tr>)}{!items.length && <tr><td colSpan={7}>No products recorded</td></tr>}</tbody>
              </table></div>
              <div className="job-items-total">Material Total: Rs {money(total)}</div>
              {returnsStock && <label>Reason for returning stock<input className="form-input" required maxLength={500} value={returnReason} onChange={event => setReturnReason(event.target.value)} /></label>}
            </fieldset>}
          </div>
          <div className="modal-footer"><button type="button" className="btn btn-secondary" disabled={saving} onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={loading || saving || !version}>{saving ? 'Saving...' : 'Save Items'}</button></div>
        </form>
      </dialog>, document.body)}
    </div>
  );
}
