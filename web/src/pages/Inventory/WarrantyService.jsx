import { useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { inventoryApi } from '../../api';
import { formatDate, todayInIndia } from '../../utils/dateFormat';

const labels = { awaiting_dispatch: 'Awaiting Dispatch', sent: 'Sent to Supplier', under_service: 'Under Service', ready: 'Ready for Collection', received: 'Received / Awaiting Inspection', closed: 'Closed' };
const next = { awaiting_dispatch: ['sent'], sent: ['under_service', 'ready', 'received'], under_service: ['ready', 'received'], ready: ['received'], received: ['closed'] };
const message = error => typeof error.response?.data?.detail === 'string' ? error.response.data.detail : 'Unable to complete the warranty action. Reload and retry.';

export default function WarrantyService() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [skip, setSkip] = useState(0);
  const [lookup, setLookup] = useState(null);
  const [serial, setSerial] = useState('');
  const [source, setSource] = useState('');
  const [supplier, setSupplier] = useState('');
  const [selected, setSelected] = useState(null);
  const [stage, setStage] = useState('');
  const [outcome, setOutcome] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async operation => {
    setBusy(true);
    setError('');
    try { await operation(); } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };
  const load = offset => run(async () => {
    setRows((await inventoryApi.warrantyCases(offset)).data);
    setSkip(offset);
  });
  const candidates = lookup ? [
    ...lookup.stock.map(item => ({ ...item, label: `Quarantine · ${item.item_name} · ${item.barcode}` })),
    ...lookup.jobs.map(item => ({ ...item, label: `${item.job_id} · ${item.item_name} · ${item.barcode}` })),
  ] : [];
  const inspect = row => { setSelected(row); setStage(row.status); setOutcome(row.outcome || ''); };
  const search = event => {
    event.preventDefault();
    run(async () => {
      setLookup(null);
      setSource('');
      setSupplier('');
      const { data } = await inventoryApi.warrantyLookup(serial.trim());
      setLookup(data);
      const names = new Set([...data.receipts, ...data.stock].map(row => row.supplier).filter(Boolean));
      setSupplier(names.size === 1 ? [...names][0] : '');
    });
  };
  const create = event => {
    event.preventDefault();
    const item = candidates[Number(source)];
    if (!source || !item) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    run(async () => {
      const { data } = await inventoryApi.createWarrantyCase({
        ...fields, serial: serial.trim(), barcode: item.barcode, job_id: item.job_id || null, follow_up: fields.follow_up || null,
      });
      setRows(previous => [data, ...previous].slice(0, 50));
      setSkip(0);
      setSerial('');
      setLookup(null);
      inspect(data);
    });
  };
  const update = event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    run(async () => {
      const { data } = await inventoryApi.updateWarrantyCase(selected.case_id, {
        ...fields, revision: selected.revision, status: stage,
        follow_up: fields.follow_up || null, outcome: fields.outcome || null,
      });
      setRows(previous => previous.map(row => row.case_id === data.case_id ? data : row));
      inspect(data);
    });
  };

  return <>
    <button className="btn btn-secondary" type="button" onClick={() => { setOpen(true); load(0); }}><ShieldCheck size={17} /> Warranty Service</button>
    {open && <div className="modal-overlay"><section className="modal modal-lg stock-receipt-dialog" role="dialog" aria-modal="true" aria-label="Warranty service">
      <header className="modal-header"><h3>Warranty Service</h3><button type="button" className="btn-icon" aria-label="Close warranty service" disabled={busy} onClick={() => setOpen(false)}><X size={18} /></button></header>
      <div className="modal-body">
        {error && <p role="alert">{error}</p>}
        <form className="stock-actions" onSubmit={search}>
          <label>Serial number<input className="form-input" value={serial} onChange={event => { setSerial(event.target.value); setLookup(null); }} maxLength={256} required /></label>
          <button className="btn btn-secondary" disabled={busy}>Find Serial</button>
        </form>
        {lookup && !candidates.length && <p>No matching job item or quarantined stock.</p>}
        {candidates.length > 0 && <form className="form-grid stock-receipt-line" onSubmit={create}>
          <label>Warranty item<select className="form-select" value={source} onChange={event => setSource(event.target.value)} required>
            <option value="">Select item</option>{candidates.map((item, index) => <option key={index} value={index}>{item.label}</option>)}
          </select></label>
          <label>Supplier<input className="form-input" name="supplier" value={supplier} onChange={event => setSupplier(event.target.value)} maxLength={200} required /></label>
          <label>Reported fault<input className="form-input" name="fault" maxLength={1000} required /></label>
          <label>Next follow-up<input className="form-input" name="follow_up" type="date" /></label>
          <button className="btn btn-primary" disabled={busy}>Open Warranty Case</button>
        </form>}
        <h4>Cases</h4>
        {!rows.length && <p>No warranty cases on this page.</p>}
        <div className="table-wrapper"><table className="table"><thead><tr><th>Case / Serial</th><th>Status</th><th>Supplier</th><th>Follow-up</th></tr></thead>
          <tbody>{rows.map(row => <tr key={row.case_id}>
            <td><button type="button" className="btn btn-secondary" disabled={busy} onClick={() => inspect(row)}>{row.case_id}</button><div>{row.serial}</div></td>
            <td>{labels[row.status]}</td><td>{row.supplier}</td>
            <td>{formatDate(row.follow_up)}{row.follow_up && row.status !== 'closed' && row.follow_up < todayInIndia() && <strong> · Overdue</strong>}</td>
          </tr>)}</tbody>
        </table></div>
        <div className="stock-actions"><button type="button" className="btn btn-secondary" disabled={busy || !skip} onClick={() => load(skip - 50)}>Previous</button><button type="button" className="btn btn-secondary" disabled={busy || rows.length < 50} onClick={() => load(skip + 50)}>Next</button></div>
        {selected && <section className="stock-receipt-line">
          <h4>{selected.case_id} · {selected.item_name}</h4>
          <p>{[selected.serial, selected.customer_name, selected.branch_name, selected.job_id || 'Office quarantine', selected.invoice_number].filter(Boolean).join(' · ')}</p>
          <p>{selected.fault}{selected.warranty_years != null && ` · Warranty: ${selected.warranty_years} years`}</p>
          {selected.sent_date && <p>Sent {formatDate(selected.sent_date)}{['sent', 'under_service', 'ready'].includes(selected.status) && ` · ${Math.max(0, (Date.parse(todayInIndia()) - Date.parse(selected.sent_date)) / 86400000)} days with supplier`}</p>}
          {selected.status !== 'closed' && <form key={`${selected.case_id}:${selected.revision}`} className="form-grid" onSubmit={update}>
            <label>Stage<select className="form-select" value={stage} onChange={event => setStage(event.target.value)}>{[selected.status, ...(next[selected.status] || [])].map(value => <option key={value} value={value}>{labels[value]}</option>)}</select></label>
            <label>Supplier service reference<input className="form-input" name="reference" defaultValue={selected.reference} maxLength={150} /></label>
            <label>Courier tracking number<input className="form-input" name="tracking" defaultValue={selected.tracking} maxLength={150} /></label>
            <label>Next follow-up<input className="form-input" name="follow_up" type="date" defaultValue={selected.follow_up || ''} /></label>
            {['received', 'closed'].includes(stage) && <>
              <label>Outcome<select className="form-select" name="outcome" value={outcome} onChange={event => setOutcome(event.target.value)} required>
                <option value="">Select outcome</option>{['repaired', 'replaced', 'rejected', 'credited'].map(value => <option key={value}>{value}</option>)}
              </select></label>
              {outcome === 'replaced' && <label>Replacement serial<input className="form-input" name="replacement_serial" defaultValue={selected.replacement_serial} maxLength={256} required /></label>}
            </>}
            <label>{stage === 'closed' ? 'Inspection and final handover / credit' : 'Case note'}<textarea className="form-input" name="note" maxLength={1000} required={stage === 'closed'} /></label>
            <button className="btn btn-primary" disabled={busy}>Save Case Update</button>
          </form>}
          {selected.status === 'closed' && <p>{[selected.outcome, selected.replacement_serial, selected.reference, selected.tracking].filter(Boolean).join(' · ')}</p>}
          <h4>History</h4><ul>{selected.history.map((event, index) => <li key={index}>{formatDate(event.at)} · {labels[event.status]}{event.note && ` · ${event.note}`}</li>)}</ul>
        </section>}
      </div>
    </section></div>}
  </>;
}
