import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { LayoutDashboard, Layers, History, ChartNoAxesCombined, Tag, Plus, Download, Upload, Printer, Search, RefreshCw, Pencil, Trash2, Copy, X, Package, TriangleAlert, Wallet, ChevronLeft, ChevronRight } from 'lucide-react';
import { inventoryApi, staffApi, customersApi } from '../../api';
import { AuthContext } from '../../context/auth-context';
import { formatDateTime } from '../../utils/dateFormat';
import InventoryTable from './InventoryTable';
import StockReceipts from './StockReceipts';
import StockControl from './StockControl';
import WarrantyService from './WarrantyService';
import { money, serialsOf, lowStock, downloadCsv, printRows } from './inventoryTools';
import './InventoryDashboard.css';

const EMPTY = { item_name: '', model_number: '', category: 'General', brand: '', unit_type: 'Pcs', purchase_price: 0, selling_price: 0, tax_percentage: 18, opening_quantity: 0, minimum_stock_level: 5, warranty: '', connectivity: '', ingress_protection: '', night_vision: '', storage_location: '', supplier: '', remarks: '' };
const MOVEMENT = { barcode: '', type: 'STOCK_IN', quantity: '', staff_id: '', customer_details: '', amount_paid: '', remarks: '', serial_numbers: [] };
const CSV_FIELDS = ['item_name', 'model_number', 'serial_numbers', 'unit_type', 'category', 'brand', 'purchase_price', 'selling_price', 'tax_percentage', 'opening_quantity', 'minimum_stock_level', 'warranty', 'connectivity', 'ingress_protection', 'night_vision', 'storage_location', 'supplier', 'remarks'];
const errorMessage = (error, fallback) => {
  const detail = error.response?.data?.detail;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) return detail.map(issue => {
    const field = issue.loc?.slice(1).join(' ').replaceAll('_', ' ');
    return [field, issue.msg].filter(Boolean).join(': ');
  }).filter(Boolean).join('; ') || fallback;
  return fallback;
};
const staffName = person => person?.name || person?.full_name || person?.staff_id || '-';

export default function InventoryDashboard() {
  const auth = useContext(AuthContext);
  const canManage = auth?.user?.role === 'admin';
  const canFinance = ['admin', 'manager'].includes(auth?.user?.role);
  const [tab, setTab] = useState('dashboard');
  const [items, setItems] = useState([]);
  const [valuation, setValuation] = useState(null);
  const [transactions, setTransactions] = useState([]);
  const [report, setReport] = useState([]);
  const [staff, setStaff] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [health, setHealth] = useState('all');
  const [person, setPerson] = useState('');
  const [month, setMonth] = useState('');
  const [direction, setDirection] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [catalogPage, setCatalogPage] = useState({ key: '', page: 1 });
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [serialText, setSerialText] = useState('');
  const [target, setTarget] = useState(null);
  const [orderQty, setOrderQty] = useState(1);
  const [movement, setMovement] = useState(MOVEMENT);
  const dialog = useRef(null);
  const upload = useRef(null);
  const requestId = useRef(0);
  const itemSelection = useRef(0);
  const invalidate = useCallback(() => { requestId.current++; }, []);
  const load = useCallback(async () => {
    const id = ++requestId.current; setLoading(true); setError('');
    try {
      const response = await inventoryApi.list();
      if (id !== requestId.current) return;
      setItems(Array.isArray(response.data) ? response.data : []);
      if (tab === 'dashboard' && canFinance) {
        const value = await inventoryApi.valuation().catch(() => null);
        if (id === requestId.current) setValuation(typeof value?.data?.verified_value === 'number' ? value.data : null);
      }
      if (tab === 'log' && canManage) {
        const [tx, people, clients] = await Promise.all([inventoryApi.transactions(1000), staffApi.list(), customersApi.list({ limit: 1000 })]);
        if (id !== requestId.current) return;
        setTransactions(tx.data || []); setStaff(people.data || []); setCustomers(Array.isArray(clients.data) ? clients.data : clients.data?.customers || []);
      }
      if (['summary', 'sold'].includes(tab) && canFinance) {
        const result = await (tab === 'summary' ? inventoryApi.stockSummary() : inventoryApi.soldDetails());
        if (id === requestId.current) setReport(Array.isArray(result.data) ? result.data : []);
      }
    } catch (err) { if (id === requestId.current) setError(errorMessage(err, 'Unable to load inventory. Please retry.')); }
    finally { if (id === requestId.current) setLoading(false); }
  }, [tab, canManage, canFinance]);
  useEffect(() => { load(); return invalidate; }, [load, invalidate]);
  useEffect(() => { if (modal) dialog.current?.showModal(); }, [modal]);
  const changeTab = value => { setTab(value); setSearch(''); setCategory(''); setHealth('all'); setPerson(''); setMonth(''); setDirection(''); setNotice(''); };
  const matches = values => values.join(' ').toLowerCase().includes(search.toLowerCase().trim());
  const filteredItems = items.filter(item => (!category || item.category === category) && (health === 'all' || (health === 'low' ? lowStock(item) : !lowStock(item))) && matches([item.item_name, item.model_number, item.barcode, ...serialsOf(item), item.brand])).sort((a, b) => String(a.model_number).localeCompare(String(b.model_number)));
  const filterKey = JSON.stringify([tab, search, category, health, person, month, direction]);
  const catalogPages = Math.max(1, Math.ceil(filteredItems.length / 10));
  const page = Math.min(catalogPage.key === filterKey ? catalogPage.page : 1, catalogPages);
  const catalogItems = filteredItems.slice((page - 1) * 10, page * 10);
  const selected = catalogItems.find(item => item.barcode === selectedId) || catalogItems[0];
  const moveItem = items.find(item => item.barcode === movement.barcode);
  const modelGroups = Object.values(items.reduce((all, item) => {
    const model = item.model_number || item.barcode;
    if (!all[model]) all[model] = { ...item, current_quantity: 0, minimum_stock_level: 0, opening_quantity: 0 };
    all[model].current_quantity += Number(item.current_quantity || 0); all[model].opening_quantity += Number(item.opening_quantity || 0); all[model].minimum_stock_level = Math.max(all[model].minimum_stock_level, Number(item.minimum_stock_level || 0)); return all;
  }, Object.create(null)));
  const alerts = modelGroups.filter(item => lowStock(item) && (!category || item.category === category) && matches([item.model_number, item.item_name]));
  const sellingValue = items.reduce((sum, item) => sum + Number(item.current_quantity || 0) * Number(item.selling_price || 0), 0);
  const sourceRows = tab === 'log' ? transactions : report;
  const itemIndex = useMemo(() => {
    const barcode = new Map();
    const model = new Map();
    items.forEach((item, index) => {
      if (!barcode.has(item.barcode)) barcode.set(item.barcode, index);
      if (!model.has(item.model_number)) model.set(item.model_number, index);
    });
    return { barcode, model };
  }, [items]);
  const visibleReport = sourceRows.filter(row => {
    const item = items[Math.min(itemIndex.barcode.get(row.barcode) ?? Infinity, itemIndex.model.get(row.model_number) ?? Infinity)];
    const rowLow = row.low_stock === 'YES';
    return (!month || String(row.transaction_datetime || '').startsWith(month)) && (!person || (row.linked_technician_id || row.staff_id) === person) && (!direction || (direction === 'out' ? Number(row.quantity_changed) < 0 : Number(row.quantity_changed) >= 0)) && (!category || item?.category === category) && (tab !== 'summary' || health === 'all' || (health === 'low' ? rowLow : !rowLow)) && matches([row.model_number, row.item_name, row.barcode, row.customer_details, row.staff_name, row.serial_number, ...(row.serial_numbers || []), item?.item_name, item?.model_number]);
  });
  const transactionStaff = row => row.staff_name || staffName(staff.find(item => item.staff_id === (row.linked_technician_id || row.staff_id)));
  const saleAmount = row => row.sale_amount == null ? null : Number(row.sale_amount);
  const profit = row => saleAmount(row) == null || row.purchase_price == null ? null : saleAmount(row) - Math.abs(Number(row.quantity_changed || 0)) * Number(row.purchase_price);
  const showPrint = (title, fields, rows) => { if (!printRows(title, fields, rows)) setNotice('Allow pop-ups to print this report.'); };
  const openItem = (type, item = null) => { itemSelection.current++; setTarget(item); setForm(item ? { ...EMPTY, ...item } : EMPTY); setSerialText(item ? serialsOf(item).join('\n') : ''); setNotice(''); setModal(type); };
  const changeItemField = async (field, value) => {
    setForm(previous => ({ ...previous, [field]: value }));
    if (field !== 'item_name' || modal !== 'create') return;
    const selection = ++itemSelection.current;
    const matches = items.filter(item => item.item_name.toLowerCase() === value.trim().toLowerCase());
    if (matches.length !== 1) {
      setNotice(matches.length > 1 ? 'Multiple items share this name. Enter the correct model and price manually.' : '');
      return;
    }
    const item = matches[0];
    setNotice('');
    setForm(previous => ({ ...previous, model_number: item.model_number || '', brand: item.brand || '', purchase_price: item.purchase_price ?? 0 }));
    try {
      const { data } = await inventoryApi.priceHistory(item.barcode);
      if (selection !== itemSelection.current) return;
      const price = data.purchase?.[0]?.price ?? data.current_purchase_price ?? item.purchase_price ?? 0;
      setForm(previous => previous.purchase_price === (item.purchase_price ?? 0) ? { ...previous, purchase_price: price } : previous);
    } catch {
      if (selection === itemSelection.current) setNotice('Latest purchase history unavailable. Using the catalog purchase price.');
    }
  };
  const reorder = item => { setTarget(item); setOrderQty(Math.max(1, Number(item.minimum_stock_level || 0) - Number(item.current_quantity || 0))); setModal('reorder'); setNotice(''); };
  const close = () => { if (!busy) { itemSelection.current++; setModal(null); } };
  const saveItem = async event => {
    event.preventDefault(); if (busy) return;
    const serials = serialText.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (new Set(serials.map(serial => serial.toLowerCase())).size !== serials.length) { setNotice('Serial numbers must be unique.'); return; }
    if (modal === 'create' && serials.length && serials.length !== Number(form.opening_quantity)) { setNotice('Opening quantity must match the number of serials.'); return; }
    if (modal === 'edit' && serialsOf(target).some(value => !serials.includes(value)) && !window.confirm('Remove recorded serial numbers? Existing job and transaction history will not be changed.')) return;
    setBusy(true); setNotice('');
    try {
      const payload = { ...form, item_name: form.item_name.trim(), model_number: form.model_number.trim(), serial_numbers: serials, serial_number: serials.join(', ') };
      if (modal === 'edit') { delete payload.opening_quantity; delete payload.current_quantity; delete payload.barcode; delete payload._id; }
      await (modal === 'create' ? inventoryApi.create(payload) : inventoryApi.update(target.barcode, payload));
      setModal(null); setNotice('Item saved.'); await load();
    } catch (err) {
      const uncertain = !err.response || err.response.status >= 500;
      setNotice(errorMessage(err, uncertain
        ? 'Could not confirm the save. Your entries are kept. Check Items Master before retrying.'
        : 'Unable to save item. Your entries have been kept.'));
    }
    finally { setBusy(false); }
  };
  const deactivate = async () => {
    if (busy) return; setBusy(true);
    try { await inventoryApi.deactivate(target.barcode); setModal(null); setNotice('Item deactivated. Historical records retained.'); await load(); }
    catch (err) { setNotice(errorMessage(err, 'Unable to deactivate item.')); }
    finally { setBusy(false); }
  };
  const submitMovement = async event => {
    event.preventDefault(); if (busy || !moveItem) return;
    const quantity = Number(movement.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || (movement.type === 'STOCK_OUT' && quantity > Number(moveItem.current_quantity))) { setNotice('Enter a positive quantity within available stock.'); return; }
    const serials = movement.type === 'STOCK_IN' ? (movement.new_serials || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean) : movement.serial_numbers;
    if ((serials.length || serialsOf(moveItem).length) && serials.length !== quantity) { setNotice('Serial count must equal quantity.'); return; }
    if (!window.confirm(`Record ${quantity} ${moveItem.unit_type} ${movement.type === 'STOCK_OUT' ? 'OUT' : 'IN'} for ${moveItem.item_name}?`)) return;
    setBusy(true); setNotice('');
    try {
      await inventoryApi.adjust(moveItem.barcode, { quantity_changed: movement.type === 'STOCK_OUT' ? -quantity : quantity, transaction_type: movement.type, linked_technician_id: movement.staff_id || null, customer_details: movement.customer_details, amount_paid: Number(movement.amount_paid || 0), remarks: movement.remarks, serial_numbers: serials });
      setMovement(MOVEMENT); setNotice('Stock movement recorded.'); await load();
    } catch (err) { setNotice(errorMessage(err, 'Unable to record stock movement. Refresh stock before retrying.')); }
    finally { setBusy(false); }
  };
  const importFile = async event => {
    const file = event.target.files?.[0]; event.target.value = ''; if (!file || busy) return;
    if (file.size > 2 * 1024 * 1024) { setNotice('Import a CSV file smaller than 2 MB.'); return; }
    if (!window.confirm(`Import inventory from ${file.name}? This creates items and opening stock entries.`)) return;
    setBusy(true); setNotice('');
    try { const { data } = await inventoryApi.importCsv(file); setNotice(`Imported ${data.success} items.${data.errors?.length ? ` ${data.errors.length} rows were rejected: ${data.errors.map(row => `row ${row.index + 2}: ${row.error}`).join('; ')}` : ''}`); await load(); }
    catch (err) { setNotice(errorMessage(err, 'Import failed. Refresh inventory before retrying to avoid duplicate items.')); }
    finally { setBusy(false); }
  };
  const itemColumns = [ { label: 'Model Number', field: 'model_number' }, { label: 'Item Name', render: row => <><strong>{row.item_name}</strong><small>{row.category || 'General'}</small></> }, { label: 'Current Stock', render: row => `${row.current_quantity} ${row.unit_type || ''}` }, { label: 'Safety Level', field: 'minimum_stock_level' }, { label: 'Deficit', render: row => Math.max(0, Number(row.minimum_stock_level || 0) - Number(row.current_quantity || 0)) }, { label: 'Status', render: row => <span className={`stock-badge ${Number(row.current_quantity) <= 0 ? 'is-critical' : 'is-warning'}`}>{Number(row.current_quantity) <= 0 ? 'Out of Stock' : 'Low Stock'}</span> }, { label: 'Replenishment', render: row => <button className="btn btn-secondary" onClick={() => reorder(row)}>Prepare Reorder</button> } ];
  const reportColumns = tab === 'summary' ? [ { label: 'Model Number', field: 'model_number' }, { label: 'Item Name', field: 'item_name' }, { label: 'Initial Qty', field: 'initial_quantity' }, { label: 'Net Movement', field: 'total_transactions' }, { label: 'Current Stock', field: 'current_stock' }, { label: 'Low Stock', render: row => <span className={`stock-badge ${row.low_stock === 'YES' ? 'is-critical' : ''}`}>{row.low_stock}</span> }, { label: 'Action', render: row => <button className="btn btn-secondary" onClick={() => reorder({ ...row, current_quantity: row.current_stock })}>Prepare Reorder</button> } ] : tab === 'sold' ? [
    { label: 'Date & Time', render: row => formatDateTime(row.transaction_datetime) }, { label: 'Customer / Party', field: 'customer_details' }, { label: 'Staff', render: transactionStaff }, { label: 'Sold Unit Price', render: row => row.sold_price == null && row.selling_price == null ? 'Unknown' : money(row.sold_price ?? row.selling_price) }, { label: 'Sale Amount', render: row => saleAmount(row) == null ? 'Unknown' : money(saleAmount(row)) }, { label: 'Gross Margin', render: row => <span className={profit(row) < 0 ? 'stock-negative' : 'stock-positive'}>{profit(row) == null ? 'Unknown' : money(profit(row))}<small>{profit(row) != null && saleAmount(row) ? `${(profit(row) / saleAmount(row) * 100).toFixed(1)}%` : '-'}</small></span> }, { label: 'Item / Quantity', render: row => <>{row.item_name || row.barcode}<small>{row.barcode} x {Math.abs(Number(row.quantity_changed || 0))}</small>{row.linked_job_id && <Link to={`/jobs/${encodeURIComponent(row.linked_job_id)}`}>{row.linked_job_id}</Link>}</> } ] : [
    { label: 'Date & Time', render: row => formatDateTime(row.transaction_datetime) }, { label: 'Model / Item', render: row => { const item = items.find(item => item.barcode === row.barcode); return <>{item?.model_number || row.barcode}<small>{item?.item_name}</small></>; } }, { label: 'Serial Numbers', render: row => serialsOf(row).join(', ') || 'Not recorded' }, { label: 'In / Out', render: row => <span className={`stock-badge ${Number(row.quantity_changed) < 0 ? 'is-warning' : ''}`}>{Number(row.quantity_changed) < 0 ? 'OUT' : 'IN'}</span> }, { label: 'Quantity', field: 'quantity_changed' }, { label: 'Staff', render: transactionStaff }, { label: 'Balance Stock', field: 'balance_after_transaction' }, { label: 'Customer / Party', field: 'customer_details' }, { label: 'Amount Paid', render: row => money(row.amount_paid) }, { label: 'Reference', render: row => row.linked_job_id ? <Link to={`/jobs/${encodeURIComponent(row.linked_job_id)}`}>{row.linked_job_id}</Link> : row.remarks || '-' } ];
  const reportData = () => tab === 'summary' ? visibleReport.map(row => [row.model_number, row.item_name, row.initial_quantity, row.total_transactions, row.current_stock, row.low_stock]) : tab === 'sold' ? visibleReport.map(row => [row.transaction_datetime, row.customer_details, transactionStaff(row), row.sold_price ?? row.selling_price, saleAmount(row), profit(row), `${row.item_name || row.barcode} x ${Math.abs(Number(row.quantity_changed || 0))}`]) : visibleReport.map(row => [row.transaction_datetime, items.find(item => item.barcode === row.barcode)?.model_number || row.barcode, serialsOf(row).join('|'), Number(row.quantity_changed) < 0 ? 'OUT' : 'IN', row.quantity_changed, transactionStaff(row), row.balance_after_transaction, row.customer_details, row.amount_paid, row.linked_job_id || row.remarks]);
  const reportHeaders = reportColumns.filter(column => column.label !== 'Action').map(column => column.label);
  const exportMaster = () => { const fields = canFinance ? CSV_FIELDS : CSV_FIELDS.filter(field => !['purchase_price'].includes(field)); downloadCsv('inventory-master.csv', fields, filteredItems.map(item => fields.map(field => field === 'serial_numbers' ? serialsOf(item).join('|') : item[field]))); };

  return <div className="stock-console"><header className="stock-heading"><div><small>STOCK & INVENTORY</small><h1>{({ dashboard: 'Inventory Dashboard', master: 'Items Master', log: 'Inventory Movements', summary: 'Stock Summary', sold: 'Item Sold Details' })[tab]}</h1></div><div><button className="btn-icon" aria-label="Refresh inventory" title="Refresh inventory" disabled={busy || loading} onClick={load}><RefreshCw size={18} /></button>{canManage && <><StockReceipts items={items} onReceived={load} /><StockControl items={items} onSaved={load} /><WarrantyService /></>}{canManage && <button className="btn btn-primary" disabled={busy || loading || !!error} onClick={() => openItem('create')}><Plus size={17} />Create New Item</button>}</div></header><nav className="stock-tabs" aria-label="Inventory views">{[['dashboard', 'Dashboard', <LayoutDashboard size={17} />], ['master', 'Items Master', <Layers size={17} />], ...(canManage ? [['log', 'Transactions Log', <History size={17} />]] : []), ...(canFinance ? [['summary', 'Stock Summary', <ChartNoAxesCombined size={17} />], ['sold', 'Item Sold Details', <Tag size={17} />]] : [])].map(([value, label, icon]) => <button key={value} aria-current={tab === value ? 'page' : undefined} onClick={() => changeTab(value)} disabled={busy}>{icon}{label}</button>)}</nav>
    {notice && !modal && <p role="status" className="stock-notice">{notice}</p>}{error && <div role="alert" className="stock-error">{error}<button className="btn btn-secondary" onClick={load}>Retry inventory</button></div>}
    {loading ? <div className="loading-center" role="status">Loading inventory...</div> : !error && <>
      {items.length >= 1000 && <p>Showing up to 1,000 catalog items.</p>}
      {tab === 'dashboard' && <><div className="stock-metrics">{[...(canFinance ? [['Verified Stock Value', valuation ? money(valuation.verified_value) : 'Unavailable', <Wallet size={22} />], ['Selling Stock Value', money(sellingValue), <Tag size={22} />]] : []), ['Low Stock Models', modelGroups.filter(lowStock).length, <TriangleAlert size={22} />], ['Total Quantity', items.reduce((sum, item) => sum + Number(item.current_quantity || 0), 0), <Package size={22} />]].map(([label, value, icon]) => <div key={label}><span>{label}</span><strong>{value}</strong>{icon}</div>)}</div>{canFinance && valuation?.unverified_items > 0 && <p>{valuation.unverified_items} inventory items have stock without verified cost.</p>}<div className="stock-section-title"><div><h2>Low Stock Replenishment Alerts</h2><span>{alerts.length} priority models</span></div><button className="btn btn-secondary" onClick={() => downloadCsv('low-stock-alerts.csv', ['Model', 'Item', 'Current Stock', 'Safety Level', 'Deficit'], alerts.map(row => [row.model_number, row.item_name, row.current_quantity, row.minimum_stock_level, Math.max(0, row.minimum_stock_level - row.current_quantity)]))}><Download size={16} />Export Alert Report</button></div></>}
      <div className="stock-filters"><label className="stock-search"><Search size={17} /><input aria-label="Search inventory" placeholder={['log', 'sold'].includes(tab) ? 'Search model, serial, customer or item' : 'Search item, model, barcode or serial'} value={search} onChange={event => setSearch(event.target.value)} /></label><select className="form-select" aria-label="Inventory category" value={category} onChange={event => setCategory(event.target.value)}><option value="">All Categories</option>{[...new Set(items.map(item => item.category).filter(Boolean))].sort().map(value => <option key={value}>{value}</option>)}</select>{['master', 'summary'].includes(tab) && <select className="form-select" aria-label="Stock health" value={health} onChange={event => setHealth(event.target.value)}><option value="all">All Items</option><option value="low">Low Stock Alert</option><option value="healthy">In Stock / Above Minimum</option></select>}{['log', 'sold'].includes(tab) && <><input className="form-input" aria-label="Inventory report month" type="month" value={month} onChange={event => setMonth(event.target.value)} /><select className="form-select" aria-label="Inventory report staff" value={person} onChange={event => setPerson(event.target.value)}><option value="">All Staff</option>{[...new Map(sourceRows.map(row => [row.linked_technician_id || row.staff_id, transactionStaff(row)])).entries()].filter(([id]) => id).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></>}{tab === 'log' && <select className="form-select" aria-label="Movement direction" value={direction} onChange={event => setDirection(event.target.value)}><option value="">All Movements</option><option value="in">Stock In</option><option value="out">Stock Out</option></select>}<button className="btn btn-secondary" onClick={() => { setSearch(''); setCategory(''); setHealth('all'); setMonth(''); setPerson(''); setDirection(''); }}>Clear Filters</button></div>
      {tab === 'dashboard' && <InventoryTable title="Low stock alerts" rows={alerts} columns={itemColumns} resetKey={filterKey} />}
      {tab === 'master' && <><div className="stock-actions"><span>{filteredItems.length} active catalog items</span><button className="btn btn-secondary" onClick={exportMaster}><Download size={16} />Export Catalog</button>{canManage && <><input ref={upload} type="file" accept=".csv,text/csv" hidden onChange={importFile} /><button className="btn btn-secondary" disabled={busy} onClick={() => upload.current?.click()}><Upload size={16} />Bulk Upload CSV</button><button className="btn btn-secondary" onClick={() => downloadCsv('inventory-template.csv', CSV_FIELDS, [['Sample Camera', 'MODEL-123', 'SN1|SN2', 'Pcs', 'Cameras', '', 1000, 1500, 18, 2, 1, '', '', '', '', '', '', '']])}>Download CSV Template</button></>}</div><div className="stock-catalog"><section className="stock-item-list" aria-label="Catalog items">{catalogItems.map(item => <button key={item.barcode} className={selected?.barcode === item.barcode ? 'is-selected' : ''} onClick={() => setSelectedId(item.barcode)}><span>{item.category || 'General'}</span><strong>{item.item_name}</strong><small>{item.model_number} | {item.barcode}</small><span className={`stock-badge ${lowStock(item) ? 'is-warning' : ''}`}>{item.current_quantity} {item.unit_type}</span></button>)}{!catalogItems.length && <p>No matching items</p>}<div className="stock-catalog-pages"><button className="btn-icon" aria-label="Previous catalog page" disabled={page === 1} onClick={() => setCatalogPage({ key: filterKey, page: page - 1 })}><ChevronLeft size={16} /></button><label>Page<select aria-label="Catalog page" value={page} onChange={event => setCatalogPage({ key: filterKey, page: Number(event.target.value) })}>{Array.from({ length: catalogPages }, (_, i) => <option key={i + 1}>{i + 1}</option>)}</select>of {catalogPages}</label><button className="btn-icon" aria-label="Next catalog page" disabled={page === catalogPages} onClick={() => setCatalogPage({ key: filterKey, page: page + 1 })}><ChevronRight size={16} /></button></div></section>{selected && <section className="stock-item-detail" aria-label="Catalog item details"><header><div><small>{selected.category} | SKU: {selected.barcode}</small><h2>{selected.item_name}</h2><p>Model: {selected.model_number}</p></div><div><button className="btn btn-secondary" onClick={() => showPrint(`Specification - ${selected.barcode}`, ['Field', 'Value'], [['Item', selected.item_name], ['Model', selected.model_number], ['Recorded Serials', serialsOf(selected).join(', ')], ['Warranty', selected.warranty], ['Connectivity', selected.connectivity], ['Ingress Protection', selected.ingress_protection], ['Night Vision', selected.night_vision], ['Storage Location', selected.storage_location], ['Supplier', selected.supplier], ['Remarks', selected.remarks]])}><Printer size={16} />Print Spec Sheet</button>{canManage && <button className="btn btn-secondary" onClick={() => openItem('edit', selected)}><Pencil size={16} />Edit Item</button>}</div></header><div className="stock-detail-metrics">{[...(canFinance ? [['Purchase Price', money(selected.purchase_price)], ['Selling Price', money(selected.selling_price)], ['Unit Gross Margin', money(Number(selected.selling_price) - Number(selected.purchase_price))], ['Tax Value', money(Number(selected.selling_price) * Number(selected.tax_percentage || 0) / 100)]] : [['Selling Price', selected.selling_price == null ? 'Restricted' : money(selected.selling_price)]]), ['Current Quantity', `${selected.current_quantity} ${selected.unit_type}`]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div><section className="stock-serials"><div className="stock-section-title"><h3>Recorded Serial Numbers ({serialsOf(selected).length})</h3></div>{serialsOf(selected).length ? serialsOf(selected).map(serial => <div key={serial}><code>{serial}</code><button className="btn-icon" aria-label={`Copy serial ${serial}`} title="Copy serial number" onClick={async () => { try { await navigator.clipboard.writeText(serial); setNotice('Serial copied.'); } catch { setNotice('Clipboard unavailable. Select and copy the serial text.'); } }}><Copy size={14} /></button></div>) : <p>No serial numbers recorded</p>}</section><dl className="stock-specifications">{[['Warranty', selected.warranty], ['Connectivity', selected.connectivity], ['Ingress Protection', selected.ingress_protection], ['Night Vision', selected.night_vision], ['Storage Location', selected.storage_location], ['Supplier', selected.supplier], ['Created', formatDateTime(selected.created_at)], ['Remarks', selected.remarks]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Not recorded'}</dd></div>)}</dl>{canManage && <div className="stock-actions"><button className="btn btn-secondary" onClick={() => { changeTab('log'); setSearch(selected.barcode); }}><History size={16} />Movement History</button><button className="btn btn-secondary" onClick={() => openItem('deactivate', selected)}><Trash2 size={16} />Deactivate Item</button></div>}</section>}</div></>}
      {tab === 'log' && <section className="stock-movement"><h2>Log New Transaction</h2><form onSubmit={submitMovement}><fieldset disabled={busy}><div className="stock-form-grid"><label>Item<select className="form-select" required value={movement.barcode} onChange={event => setMovement({ ...movement, barcode: event.target.value, serial_numbers: [], new_serials: '' })}><option value="">Select Item / Model / Barcode</option>{items.map(item => <option key={item.barcode} value={item.barcode}>{item.item_name} | {item.model_number} | {item.barcode}</option>)}</select></label><label>Movement Type<select className="form-select" value={movement.type} onChange={event => setMovement({ ...movement, type: event.target.value, serial_numbers: [], new_serials: '' })}><option value="STOCK_IN">Stock In</option><option value="STOCK_OUT">Stock Out</option></select></label><label>Quantity<input className="form-input" type="number" min="0.001" step="any" required value={movement.quantity} onChange={event => setMovement({ ...movement, quantity: event.target.value })} /></label><label>Staff Attended<select className="form-select" value={movement.staff_id} onChange={event => setMovement({ ...movement, staff_id: event.target.value })}><option value="">Not recorded</option>{staff.map(item => <option key={item.staff_id} value={item.staff_id}>{staffName(item)}</option>)}</select></label><label>Customer / Party<input className="form-input" list="stock-customers" value={movement.customer_details} onChange={event => setMovement({ ...movement, customer_details: event.target.value })} /><datalist id="stock-customers">{customers.map(item => <option key={item.customer_id} value={`${item.customer_name} | ${item.phone_number || ''} | ${item.location || ''}`} />)}</datalist></label><label>Amount Paid / Collected<input className="form-input" type="number" min="0" step="0.01" value={movement.amount_paid} onChange={event => setMovement({ ...movement, amount_paid: event.target.value })} /></label><label>Remarks<input className="form-input" maxLength={2000} value={movement.remarks} onChange={event => setMovement({ ...movement, remarks: event.target.value })} /></label></div>{moveItem && <><p>Current stock: <strong>{moveItem.current_quantity} {moveItem.unit_type}</strong> | After entry: {Number(moveItem.current_quantity) + (movement.type === 'STOCK_OUT' ? -1 : 1) * Number(movement.quantity || 0)}</p><div className="stock-serial-picker">{movement.type === 'STOCK_IN' ? <label>Incoming serial numbers<textarea className="form-input" value={movement.new_serials || ''} onChange={event => setMovement({ ...movement, new_serials: event.target.value })} placeholder="One serial number per line" /></label> : <><h3>Serial Numbers</h3>{serialsOf(moveItem).map(serial => <label key={serial}><input type="checkbox" checked={movement.serial_numbers.includes(serial)} onChange={() => setMovement({ ...movement, serial_numbers: movement.serial_numbers.includes(serial) ? movement.serial_numbers.filter(value => value !== serial) : [...movement.serial_numbers, serial] })} />{serial}</label>)}{!serialsOf(moveItem).length && <p>No serials recorded for this item.</p>}</>}</div></>}<div className="stock-actions"><button type="button" className="btn btn-secondary" onClick={() => setMovement(MOVEMENT)}>Clear Entry</button><button className="btn btn-primary" disabled={busy || !moveItem}>{busy ? 'Saving...' : 'Submit Entry'}</button></div></fieldset></form></section>}
      {tab === 'sold' && <div className="stock-metrics">{[['Known Sale Amount', money(visibleReport.reduce((sum, row) => sum + saleAmount(row), 0))], ['Known Gross Margin', money(visibleReport.reduce((sum, row) => sum + profit(row), 0))], ['Customers / Parties', new Set(visibleReport.map(row => row.customer_details).filter(Boolean)).size], ['Items Dispatched', visibleReport.reduce((sum, row) => sum + Math.abs(Number(row.quantity_changed || 0)), 0)]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>}
      {['log', 'summary', 'sold'].includes(tab) && <><div className="stock-actions"><span>{visibleReport.length} records in view{sourceRows.length >= 1000 && tab !== 'summary' ? ' (latest 1,000 loaded)' : ''}</span><button className="btn btn-secondary" onClick={() => downloadCsv(`inventory-${tab}.csv`, reportHeaders, reportData())}><Download size={16} />Export CSV</button><button className="btn btn-secondary" onClick={() => showPrint('Inventory Report', reportHeaders, reportData())}><Printer size={16} />Print</button>{tab === 'sold' && canManage && <button className="btn btn-primary" onClick={() => { changeTab('log'); setMovement({ ...MOVEMENT, type: 'STOCK_OUT' }); }}><Plus size={16} />Direct Issue Stock</button>}</div><InventoryTable title={tab === 'log' ? 'Transactions' : tab === 'summary' ? 'Stock summary' : 'Sold details'} rows={visibleReport} columns={reportColumns} resetKey={filterKey} /></>}
    </>}
    {modal && <dialog ref={dialog} className="stock-dialog" aria-label="Inventory action" onCancel={event => { if (busy) event.preventDefault(); else close(); }}><header><h2>{({ create: 'Create New Item', edit: 'Edit Item', deactivate: 'Deactivate Item', reorder: 'Prepare Reorder Request' })[modal]}</h2><button className="btn-icon" aria-label="Close inventory action" disabled={busy} onClick={close}><X size={18} /></button></header>{notice && <p role="status" className="stock-notice">{notice}</p>}{['create', 'edit'].includes(modal) ? <form onSubmit={saveItem}><fieldset disabled={busy}><div className="stock-form-grid">{[['Item Name', 'item_name'], ['Model Number', 'model_number'], ['Category', 'category'], ['Brand', 'brand'], ['Unit Type', 'unit_type'], ['Warranty', 'warranty'], ['Connectivity', 'connectivity'], ['Ingress Protection', 'ingress_protection'], ['Night Vision', 'night_vision'], ['Storage Location', 'storage_location'], ['Supplier', 'supplier']].map(([label, field]) => <label key={field}>{label}<input className="form-input" list={modal === 'create' && field === 'item_name' ? 'existing-inventory-items' : undefined} autoComplete={field === 'item_name' ? 'off' : undefined} required={['item_name', 'model_number', 'unit_type'].includes(field)} value={form[field] || ''} onChange={event => changeItemField(field, event.target.value)} /></label>)}{[['Purchase Price', 'purchase_price'], ['Selling Price', 'selling_price'], ['Tax %', 'tax_percentage'], ...(modal === 'create' ? [['Opening Quantity', 'opening_quantity']] : []), ['Minimum Stock Level', 'minimum_stock_level']].map(([label, field]) => <label key={field}>{label}<input className="form-input" required type="number" min="0" max={field === 'tax_percentage' ? 100 : undefined} step="any" value={form[field]} onChange={event => setForm({ ...form, [field]: event.target.value === '' ? '' : Number(event.target.value) })} /></label>)}</div>{modal === 'create' && <datalist id="existing-inventory-items">{items.map(item => <option key={item.barcode} value={item.item_name} label={`${item.model_number} | Stock: ${item.current_quantity} ${item.unit_type || ''}`} />)}</datalist>}<label>Serial numbers (one per line)<textarea className="form-textarea" rows={5} readOnly={modal === 'edit'} value={serialText} onChange={event => setSerialText(event.target.value)} /></label><label>Remarks<textarea className="form-textarea" rows={2} value={form.remarks || ''} onChange={event => setForm({ ...form, remarks: event.target.value })} /></label><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving...' : 'Save Item'}</button></fieldset></form> : modal === 'deactivate' ? <><p>Deactivate <strong>{target.item_name}</strong>? This hides the item from the active catalog but retains its historical records.</p><button className="btn btn-primary" disabled={busy} onClick={deactivate}>Confirm Deactivate</button></> : <><p><strong>{target.item_name}</strong> | {target.model_number}</p><p>Current: {target.current_quantity} | Safety level: {target.minimum_stock_level}</p><label>Requested Quantity<input className="form-input" type="number" min="0.001" step="any" value={orderQty} onChange={event => setOrderQty(event.target.value)} /></label><p>Supplier: {target.supplier || 'Not recorded'}</p><div className="stock-actions"><button className="btn btn-secondary" disabled={!Number.isFinite(Number(orderQty)) || Number(orderQty) <= 0} onClick={() => downloadCsv('reorder-request.csv', ['Model', 'Item', 'Requested Quantity', 'Supplier', 'Status'], [[target.model_number, target.item_name, orderQty, target.supplier || '', 'Draft request - not ordered']])}>Download Request</button><button className="btn btn-primary" disabled={!Number.isFinite(Number(orderQty)) || Number(orderQty) <= 0} onClick={() => showPrint('Reorder Request - Draft Only', ['Model', 'Item', 'Requested Quantity', 'Supplier'], [[target.model_number, target.item_name, orderQty, target.supplier || 'Not recorded']])}><Printer size={16} />Print Request</button></div></>}</dialog>}
  </div>;
}
