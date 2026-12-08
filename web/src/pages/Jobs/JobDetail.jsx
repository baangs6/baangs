import { useCallback, useEffect, useState, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { jobsApi, updatesApi, billingApi, customersApi, staffApi, lookupsApi } from '../../api';
import { formatDate, todayInIndia } from '../../utils/dateFormat';
import { createInvoicePdf } from '../../utils/invoicePdf';
import { calculateBillingProfit, paymentStatus } from '../../utils/billingMath';
import { useAuth } from '../../context/useAuth';
import AmcPanel from '../../components/AmcPanel';
import JobItemsEditor from '../../components/JobItemsEditor';
import JobProfitability from '../../components/JobProfitability';
import { MdArrowBack, MdEdit, MdAttachMoney, MdVerified, MdClose, MdExpandMore, MdPerson, MdLocationOn, MdEngineering, MdSchedule, MdStar } from 'react-icons/md';
import { FaWhatsapp } from 'react-icons/fa';
import { MdDownload } from 'react-icons/md';
import './JobDetail.css';

// ── Multi-select technician picker ──────────────────────────────────────────
function TechnicianPicker({ staff, primaryId, additionalIds, onChangePrimary, onChangeAdditional }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const activeStaff = staff.filter(s => s.is_active);

  const toggleAdditional = (id) => {
    if (id === primaryId) return;
    if (additionalIds.includes(id)) {
      onChangeAdditional(additionalIds.filter(x => x !== id));
    } else {
      onChangeAdditional([...additionalIds, id]);
    }
  };

  const getLabel = (id) => {
    const s = activeStaff.find(x => x.staff_id === id);
    return s ? `${s.name} (${s.skill || 'General'})` : id;
  };

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <div style={{ marginBottom: 8 }}>
        <label className="form-label" style={{ marginBottom: 4 }}>Primary Technician *</label>
        <select
          className="form-select"
          value={primaryId}
          onChange={e => {
            const newPrimary = e.target.value;
            onChangePrimary(newPrimary);
            onChangeAdditional(additionalIds.filter(x => x !== newPrimary));
          }}
          required
        >
          <option value="">Select Technician</option>
          {activeStaff.map(s => (
            <option key={s.staff_id} value={s.staff_id}>
              {s.name} ({s.skill || 'General'})
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="form-label" style={{ marginBottom: 4 }}>
          Additional Technicians
          {additionalIds.length > 0 && (
            <span style={{ marginLeft: 8, background: '#2563eb', color: '#fff', borderRadius: 10, padding: '1px 8px', fontSize: '0.75rem' }}>
              +{additionalIds.length}
            </span>
          )}
        </label>

        {additionalIds.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            {additionalIds.map(id => (
              <span key={id} style={{
                display: 'inline-flex', alignItems: 'center', gap: 4,
                background: 'rgba(37,99,235,0.1)', border: '1px solid rgba(37,99,235,0.3)',
                borderRadius: 20, padding: '3px 10px', fontSize: '0.8rem', color: '#1d4ed8'
              }}>
                {getLabel(id)}
                <MdClose
                  style={{ cursor: 'pointer', fontSize: '0.9rem' }}
                  onClick={() => onChangeAdditional(additionalIds.filter(x => x !== id))}
                />
              </span>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          style={{
            width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: 8,
            background: 'var(--color-surface)', cursor: 'pointer', fontSize: '0.875rem',
            color: 'var(--color-text-muted)'
          }}
        >
          <span>{additionalIds.length === 0 ? 'Add more technicians...' : `${additionalIds.length} additional selected`}</span>
          <MdExpandMore style={{ transition: 'transform 0.2s', transform: open ? 'rotate(180deg)' : 'none' }} />
        </button>

        {open && (
          <div style={{
            position: 'absolute', zIndex: 200, left: 0, right: 0,
            background: 'var(--color-surface)', border: '1px solid var(--color-border)',
            borderRadius: 10, boxShadow: '0 8px 30px rgba(0,0,0,0.12)',
            maxHeight: 220, overflowY: 'auto', marginTop: 4
          }}>
            {activeStaff.filter(s => s.staff_id !== primaryId).map(s => {
              const checked = additionalIds.includes(s.staff_id);
              return (
                <label key={s.staff_id} style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  padding: '10px 14px', cursor: 'pointer',
                  background: checked ? 'rgba(37,99,235,0.06)' : 'transparent',
                  borderBottom: '1px solid var(--color-border)',
                  transition: 'background 0.15s'
                }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleAdditional(s.staff_id)}
                    style={{ accentColor: '#2563eb', width: 16, height: 16 }}
                  />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>{s.name}</div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{s.skill || 'General'}</div>
                  </div>
                </label>
              );
            })}
            {activeStaff.filter(s => s.staff_id !== primaryId).length === 0 && (
              <div style={{ padding: 14, color: 'var(--color-text-muted)', fontSize: '0.875rem' }}>No other active technicians</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const STATUS_LABELS = {
  pending: 'Pending',
  in_progress: 'In Progress',
  complete: 'Complete',
  cancelled: 'Cancelled',
};

const EMPTY_VERIFY_FORM = {
  serial_or_barcode: '',
  item_name: '',
  model_number: '',
  purchase_price: '',
  selling_price: '',
  quantity: '',
};

export default function JobDetail() {
  const { user } = useAuth();
  const { jobId } = useParams();
  const navigate = useNavigate();
  const { state: navigationState } = useLocation();

  const [job, setJob] = useState(null);
  const [updates, setUpdates] = useState([]);
  const [billing, setBilling] = useState(null);
  const [customerHistory, setCustomerHistory] = useState([]);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [showBillingModal, setShowBillingModal] = useState(false);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentMessage, setPaymentMessage] = useState(null);
  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [verifyTarget, setVerifyTarget] = useState(null);
  const [staff, setStaff] = useState([]);
  const [lookups, setLookups] = useState({});
  const [editForm, setEditForm] = useState({});
  const [activeTab, setActiveTab] = useState('details');

  const [updateForm, setUpdateForm] = useState({
    status: 'in_progress',
    visit_notes: '',
    issues_faced: '',
  });
  const [billingForm, setBillingForm] = useState({
    service_amount: 0,
    expense: 0,
  });
  const [verifyForm, setVerifyForm] = useState(EMPTY_VERIFY_FORM);
  const [saving, setSaving] = useState(false);
  const [sharingFeedback, setSharingFeedback] = useState(false);

  const shareFeedback = async () => {
    const shareWindow = window.open('', '_blank');
    setSharingFeedback(true);
    try {
      const { data } = await jobsApi.feedbackLink(jobId);
      const link = `https://baangs.site/feedback/${encodeURIComponent(jobId)}?token=${encodeURIComponent(data.token)}`;
      const phone = String(job.phone_number || '').replace(/\D/g, '');
      const recipient = phone.length === 10 ? `91${phone}` : phone;
      const message = `Hello ${job.customer_name || ''}, thank you for choosing BAANGS. Please rate the service for job ${jobId}: ${link}`;
      const whatsappUrl = `https://wa.me/${recipient}?text=${encodeURIComponent(message)}`;
      if (shareWindow) {
        shareWindow.opener = null;
        shareWindow.location.href = whatsappUrl;
      } else {
        window.location.href = whatsappUrl;
      }
    } catch (err) {
      shareWindow?.close();
      alert(err.response?.status === 404
        ? 'Customer feedback is not available on the server yet. Please try again after the backend deploys.'
        : (err.response?.data?.detail || 'Unable to create the feedback link.'));
    } finally {
      setSharingFeedback(false);
    }
  };

  const load = useCallback(async () => {
    const [jobRes, updatesRes] = await Promise.all([
      jobsApi.get(jobId),
      updatesApi.getJobUpdates(jobId),
    ]);
    setJob(jobRes.data);
    setUpdates(updatesRes.data);
    try {
      const historyRes = await jobsApi.customerHistory(jobId);
      setCustomerHistory(historyRes.data?.history || []);
    } catch (error) {
      console.warn('Customer history endpoint unavailable; using compatibility data', error);
      try {
        const [customerJobsRes, billingRes] = await Promise.all([
          customersApi.getJobs(jobRes.data.customer_id),
          billingApi.list(),
        ]);
        const customerJobs = customerJobsRes.data || [];
        const billingRecords = billingRes.data || [];
        const fallbackHistory = await Promise.all(customerJobs.map(async (customerJob) => {
          const [detailResult, updatesResult] = await Promise.allSettled([
            jobsApi.get(customerJob.job_id),
            updatesApi.getJobUpdates(customerJob.job_id),
          ]);
          const detail = detailResult.status === 'fulfilled' ? detailResult.value.data : customerJob;
          const jobUpdates = updatesResult.status === 'fulfilled' ? updatesResult.value.data : [];
          const invoice = billingRecords.find((record) => record.job_id === customerJob.job_id) || null;
          const staffAttended = [
            detail.assigned_staff_name,
            ...(detail.additional_staff_names || []),
            ...jobUpdates.map((update) => update.staff_name),
          ].filter((name, index, names) => name && names.indexOf(name) === index);

          return {
            job_id: customerJob.job_id,
            date: customerJob.service_request_date || detail.service_request_date || detail.scheduled_date,
            work_type: detail.work_type || customerJob.work_type,
            complaint: detail.complaint,
            status: detail.status || customerJob.status,
            staff_attended: staffAttended,
            service_updates: jobUpdates
              .filter((update) => update.visit_notes || update.issues_faced)
              .map((update) => ({
                update_time: update.update_time,
                staff_name: update.staff_name,
                visit_notes: update.visit_notes,
                issues_faced: update.issues_faced,
                status: update.status,
              })),
            products_used: detail.inventory_used || jobUpdates.flatMap((update) => update.inventory_used || []),
            invoice,
          };
        }));
        setCustomerHistory(fallbackHistory);
      } catch (fallbackError) {
        console.error('Unable to load customer history compatibility data', fallbackError);
        setCustomerHistory([]);
      }
    }
    const latestUpdate = updatesRes.data?.[0];
    setUpdateForm({
      status: latestUpdate?.status || jobRes.data.status || 'pending',
      visit_notes: latestUpdate?.visit_notes || '',
      issues_faced: '',
    });

    try {
      const bRes = await billingApi.list({ job_id: jobId });
      const found = bRes.data.find((b) => b.job_id === jobId);
      setBilling(found || null);
    } catch {
      setBilling(null);
    }
  }, [jobId]);

  useEffect(() => {
    load().catch(console.error);
    staffApi.list().then(r => setStaff(r.data)).catch(console.error);
    lookupsApi.all().then(r => setLookups(r.data)).catch(console.error);
  }, [load]);

  const submitUpdate = async () => {
    setSaving(true);
    try {
      await updatesApi.create({ job_id: jobId, ...updateForm });
      await load();
      setShowUpdateModal(false);
    } catch (error) {
      alert(error.response?.data?.detail || 'Failed to save update');
    } finally {
      setSaving(false);
    }
  };

  const submitBilling = async () => {
    setSaving(true);
    try {
      const payload = {
        job_id: jobId,
        service_amount: Number(billingForm.service_amount || 0),
        expense: Number(billingForm.expense || 0),
        material_amount: billing ? billMaterials : 0,
        invoice_amount: billing ? billSubtotal : 0,
      };
      const res = billing ? await billingApi.update(billing.billing_id, payload) : await billingApi.create(payload);
      setBilling(res.data);
      setShowBillingModal(false);
    } catch (error) {
      alert(error.response?.data?.detail || 'Failed to create billing');
    } finally {
      setSaving(false);
    }
  };

  const recordJobPayment = async (event) => {
    event.preventDefault();
    if (!billing || paymentBusy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setPaymentBusy(true);
    setPaymentMessage(null);
    try {
      const { data } = await billingApi.recordPayment(billing.billing_id, {
        amount: Number(fields.get('amount')),
        payment_mode: fields.get('mode'),
        payment_id: fields.get('reference')?.trim() || null,
        payment_received_date: fields.get('receivedDate'),
      });
      setBilling(data);
      form.reset();
      setPaymentMessage({ text: 'Payment recorded.' });
    } catch (error) {
      const detail = error.response?.data?.detail;
      setPaymentMessage({ error: true, text: typeof detail === 'string' ? detail : 'Unable to confirm payment. Refresh the job and check the collected amount before retrying.' });
    } finally {
      setPaymentBusy(false);
    }
  };

  const getInvoiceFile = async () => {
    try {
      const response = await billingApi.invoicePdf(jobId);
      return new File([response.data], `${jobId}-invoice.pdf`, { type: 'application/pdf' });
    } catch (error) {
      console.warn('Server PDF unavailable; generating invoice in browser', error);
      const blob = createInvoicePdf(job, billing);
      return new File([blob], `${jobId}-invoice.pdf`, { type: 'application/pdf' });
    }
  };

  const downloadInvoice = async () => {
    try {
      const file = await getInvoiceFile();
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.name;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      alert(error.response?.data?.detail || 'Unable to generate invoice PDF');
    }
  };

  const shareInvoiceWhatsApp = async () => {
    try {
      const file = await getInvoiceFile();
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          title: `Invoice ${jobId}`,
          text: `BAANGS invoice for ${job.customer_name}`,
          files: [file],
        });
        return;
      }
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.name;
      link.click();
      URL.revokeObjectURL(url);
      const phone = String(job.phone_number || '').replace(/\D/g, '');
      const message = encodeURIComponent(`Hello ${job.customer_name}, your BAANGS invoice ${jobId} has been prepared. Please find the downloaded PDF attached.`);
      window.open(`https://wa.me/${phone.length === 10 ? `91${phone}` : phone}?text=${message}`, '_blank', 'noopener,noreferrer');
    } catch (error) {
      if (error?.name !== 'AbortError') alert(error.response?.data?.detail || 'Unable to share invoice');
    }
  };

  const openVerifyModal = (updateId, item) => {
    setVerifyTarget({ updateId, manualItemId: item.manual_item_id });
    setVerifyForm({
      serial_or_barcode: item.serial_number || item.barcode || '',
      item_name: item.item_name || '',
      model_number: item.model_number || '',
      purchase_price: '',
      selling_price: '',
      quantity: item.quantity_used || '',
      warranty_years: item.warranty_years ?? '',
    });
    setShowVerifyModal(true);
  };

  const submitManualVerify = async () => {
    if (!verifyTarget) return;
    setSaving(true);
    try {
      await updatesApi.verifyManualInventory(
        verifyTarget.updateId,
        verifyTarget.manualItemId,
        {
          ...verifyForm,
          barcode: verifyForm.serial_or_barcode,
          serial_number: verifyForm.serial_or_barcode,
          quantity_used: Number(verifyForm.quantity) || 0,
          purchase_price: Number(verifyForm.purchase_price) || 0,
          selling_price: Number(verifyForm.selling_price) || 0,
          opening_quantity: Number(verifyForm.quantity) || 0,
          warranty_years: verifyForm.warranty_years === '' ? null : Number(verifyForm.warranty_years),
        }
      );
      await load();
      setShowVerifyModal(false);
      setVerifyTarget(null);
      setVerifyForm(EMPTY_VERIFY_FORM);
    } catch (error) {
      alert(error.response?.data?.detail || 'Failed to verify manual inventory');
    } finally {
      setSaving(false);
    }
  };

  const openEditModal = () => {
    setEditForm({
      location: job.location || '',
      map_location: job.map_location || '',
      site_type: job.site_type || '',
      work_type: job.work_type,
      priority: job.priority,
      assigned_staff_id: job.assigned_staff_id || '',
      additional_staff_ids: job.additional_staff_ids || [],
      scheduled_date: job.scheduled_date || '',
      preferred_time: job.preferred_time || '',
      complaint: job.complaint || ''
    });
    setShowEditModal(true);
  };

  const submitEdit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await jobsApi.update(jobId, editForm);
      await load();
      setShowEditModal(false);
    } catch (err) {
      alert(err.response?.data?.detail || 'Failed to update job');
    } finally {
      setSaving(false);
    }
  };

  if (!job) return <div className="loading-center"><div className="spinner" /></div>;

  const historyTotals = updates.reduce((total, update) => ({
    visits: total.visits + 1,
    expense: total.expense + Number(update.expense || 0),
    collected: total.collected + Number(update.collected_amount || 0),
    items: total.items + (update.inventory_used?.length || 0) + (update.manual_inventory_items?.length || 0),
  }), { visits: 0, expense: 0, collected: 0, items: 0 });
  const billingProfit = calculateBillingProfit(billing || {});
  const billLocked = Boolean(billing?.report_sent_at || Number(billing?.collected_amount || 0) > 0);
  const billBalance = Math.max(0, Math.round((Number(billing?.invoice_amount || 0) - Number(billing?.collected_amount || 0)) * 100) / 100);
  const billItems = job.inventory_used || [];
  const billMaterials = billItems.reduce((sum, item) => sum + Number(item.quantity_used || 0) * Number(item.unit_selling_price || 0), 0);
  const billSubtotal = billMaterials + Number(billingForm.service_amount || 0);
  const billMoney = (value) => `Rs ${Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div className="animate-fade job-detail-page">
      <button className="btn btn-secondary btn-sm" onClick={() => navigate({ pathname: '/jobs', search: navigationState?.jobsSearch || '' }, { replace: true })} style={{ marginBottom: 16 }}>
        <MdArrowBack /> Back to Jobs
      </button>

      <div className="job-ticket-detail-shell">
        <div className="job-detail-tabs">
          <button type="button" aria-pressed={activeTab === 'details'} className={`job-detail-tab ${activeTab === 'details' ? 'active' : ''}`} onClick={() => setActiveTab('details')}>Ticket Details</button>
          {user?.role === 'admin' && <button type="button" aria-pressed={activeTab === 'profitability'} className={`job-detail-tab ${activeTab === 'profitability' ? 'active' : ''}`} onClick={() => setActiveTab('profitability')}>Job Profitability</button>}
          <button type="button" aria-pressed={activeTab === 'history'} className={`job-detail-tab ${activeTab === 'history' ? 'active' : ''}`} onClick={() => setActiveTab('history')}>History</button>
          <button type="button" aria-pressed={activeTab === 'customer-history'} className={`job-detail-tab ${activeTab === 'customer-history' ? 'active' : ''}`} onClick={() => setActiveTab('customer-history')}>Customer History</button>
          <button type="button" aria-pressed={activeTab === 'files'} className={`job-detail-tab ${activeTab === 'files' ? 'active' : ''}`} onClick={() => setActiveTab('files')}>Files</button>
        </div>

        <div id="ticket-details" className="job-detail-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 4 }}>
              <h2>{job.job_id}</h2>
              <span className={`badge badge-${job.status}`}>{STATUS_LABELS[job.status] || job.status}</span>
              <span className={`badge badge-${job.priority}`}>{job.priority} Priority</span>
            </div>
            <p className="job-detail-customer">{job.customer_name}{job.branch_name ? ` · ${job.branch_name}` : ''}</p>
            {job.customer_nickname && <p style={{ margin: '0 0 6px', color: 'var(--color-text-secondary)', fontSize: 14 }}>Nickname: {job.customer_nickname}</p>}
            <p className="job-detail-summary">{job.work_type}</p>
          </div>
          <div className="job-detail-created">Ticket Created on {formatDateTime(job.service_request_date)}</div>
        </div>

        <div className="job-detail-status-strip">
          <span>Ticket Created by {job.created_by_name || 'Admin'}</span>
        </div>

        <div className="job-detail-actions">
          <button className="btn btn-secondary" onClick={openEditModal}>
            <MdEdit /> Edit Job
          </button>
          <button className="btn btn-secondary" onClick={() => setShowUpdateModal(true)}>
            <MdEdit /> Update Status
          </button>
          {user?.role === 'admin' && (billing || job.status === 'complete') && (
            <button className="btn btn-success" onClick={() => {
              const totalExpense = updates.reduce((acc, u) => acc + (u.expense || 0), 0);
              setBillingForm(prev => ({ ...prev, expense: billing?.expense ?? totalExpense, service_amount: Number(billing?.service_amount || 0) + Number(billing?.amc_service_waiver || 0) }));
              setShowBillingModal(true);
            }}>
              <MdAttachMoney /> {billLocked ? 'View Bill' : billing ? 'View / Edit Bill' : 'Create Bill'}
            </button>
          )}
        </div>
      </div>

      {activeTab === 'details' && (
      <>
      <div className="job-detail-main-grid">
        <div className="job-detail-panel">
          <h3 className="job-detail-section-title">Ticket Details & Work Scope</h3>
          <div className="detail-grid">
            <div className="detail-item"><span className="detail-label"><MdPerson /> Assigned To</span><span className="detail-value">{job.assigned_staff_name || 'Unassigned'}</span></div>
            <div className="detail-item"><span className="detail-label"><MdLocationOn /> Address</span><span className="detail-value">{job.location || '-'}</span></div>
            <div className="detail-item"><span className="detail-label"><MdLocationOn /> Map Location</span><span className="detail-value">{getMapHref(job.map_location, job.location) ? <a href={getMapHref(job.map_location, job.location)} target="_blank" rel="noreferrer" style={{color: 'var(--color-primary)', textDecoration: 'underline'}}>View Map</a> : '-'}</span></div>
            <div className="detail-item"><span className="detail-label"><MdEngineering /> Site Type</span><span className="detail-value">{job.site_type || '-'}</span></div>
            <div className="detail-item"><span className="detail-label"><MdEngineering /> Work Type</span><span className="detail-value">{job.work_type}</span></div>
            <div className="detail-item"><span className="detail-label"><MdSchedule /> Scheduled on</span><span className="detail-value">{formatDate(job.scheduled_date)}</span></div>
            {job.additional_staff_names?.length > 0 && <div className="detail-item"><span className="detail-label">Additional Techs</span><span className="detail-value">{job.additional_staff_names.join(', ')}</span></div>}
            <div className="detail-item"><span className="detail-label">Requested</span><span className="detail-value">{formatDate(job.service_request_date)}</span></div>
          </div>
          <div className="job-scope-description"><span className="detail-label">Description</span><p>{job.complaint || '-'}</p></div>
        </div>

        <div className="job-detail-panel">
          <h3 className="job-detail-section-title">Contacts</h3>
          <div className="job-detail-contact-card">
            <div>
              <strong>{job.customer_name}</strong>
              <span>{job.phone_number}</span>
              <span>{job.location || '-'}</span>
            </div>
            <a className="job-detail-call" href={`tel:${job.phone_number}`}>Call</a>
          </div>
          <h3 className="job-detail-section-title" style={{ marginTop: 20 }}>Work Tracking & GPS</h3>
          <div className="detail-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <div className="detail-item"><span className="detail-label">Started At</span><span className="detail-value">{formatDateTime(job.work_started_at)}</span></div>
            <div className="detail-item"><span className="detail-label">Start Location</span><span className="detail-value">{formatLocation(job.work_start_location)}</span></div>
            <div className="detail-item"><span className="detail-label">Ended At</span><span className="detail-value">{formatDateTime(job.work_ended_at)}</span></div>
            <div className="detail-item"><span className="detail-label">End Location</span><span className="detail-value">{formatLocation(job.work_end_location)}</span></div>
            <div className="detail-item"><span className="detail-label">Time Spent</span><span className="detail-value" style={{fontWeight: 600, color: 'var(--color-success)'}}>{formatDuration(job.work_started_at, job.work_ended_at)}</span></div>
            <div className="detail-item"><span className="detail-label">Technician</span><span className="detail-value">{job.work_started_by || job.work_ended_by || '-'}</span></div>
          </div>
        </div>
        <div className="job-maintenance-panel"><AmcPanel key={jobId} job={job} /></div>
      </div>


      <JobItemsEditor job={job} onSaved={load} locked={billLocked} />

      {billing && (
        <div className="job-detail-panel" style={{ marginBottom: 16, borderColor: 'rgba(16,185,129,0.3)' }}>
          <h3 className="job-detail-section-title" style={{ color: 'var(--color-success)' }}>Billing</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
            {[
              ['Invoice', `Rs ${billing.invoice_amount}`],
              ['Expense', `Rs ${billing.expense}`],
              ['Material', `Rs ${billing.material_amount}`],
              ['Profit', `Rs ${billingProfit.profit.toFixed(2)} (${billingProfit.percentage.toFixed(1)}%)`],
            ].map(([label, value]) => (
              <div key={label} className="detail-item" style={{ textAlign: 'center', padding: 12, background: 'var(--color-surface-2)', borderRadius: 8 }}>
                <div className="detail-label">{label}</div>
                <div style={{ fontSize: '1.1rem', fontWeight: 700 }}>{value}</div>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 8, fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
            {!!billing.amc_benefits && <p>AMC service waived: Rs {billing.amc_service_waiver || 0} | Replacement discount: Rs {billing.amc_product_discount || 0}</p>}
            <strong>{paymentStatus(billing)}</strong> | Due: {billMoney(billBalance)} | {billing.report_sent_at ? 'Bill Sent' : 'Not Marked Sent'}<br />
            Payment: {billing.payment_mode} {billing.payment_id ? `| ${billing.payment_id}` : ''} | Collected: Rs {billing.collected_amount || 0}
            {billing.payment_received_date && <> | Last recorded receipt date: {formatDate(billing.payment_received_date)}</>}
          </div>
          {user?.role === 'admin' && billBalance > 0 && (
            <form className="job-invoice-payment" aria-label="Record payment" key={billing.billing_id} onSubmit={recordJobPayment}>
              <label>Payment received (Rs)<input className="form-input" name="amount" type="number" min="0.01" max={billBalance} step="0.01" required /></label>
              <label>Payment received date<input className="form-input" name="receivedDate" type="date" defaultValue={todayInIndia()} max={todayInIndia()} required /></label>
              <label>Payment mode<select className="form-select" name="mode">{['cash', 'upi', 'bank_transfer', 'cheque', 'card', 'other'].map(mode => <option key={mode} value={mode}>{mode.replace('_', ' ')}</option>)}</select></label>
              <label>Reference (optional)<input className="form-input" name="reference" maxLength={200} /></label>
              <button type="submit" className="btn btn-primary" disabled={paymentBusy}>{paymentBusy ? 'Recording...' : 'Record Payment'}</button>
            </form>
          )}
          {paymentMessage && <p role={paymentMessage.error ? 'alert' : 'status'}>{paymentMessage.text}</p>}
          <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary" onClick={downloadInvoice}><MdDownload /> Download PDF</button>
            <button type="button" className="btn btn-success" onClick={shareInvoiceWhatsApp}><FaWhatsapp /> Send on WhatsApp</button>
            {user?.role === 'admin' && !billing.report_sent_at && <button type="button" className="btn btn-secondary" onClick={async () => {
              if (!window.confirm('Confirm that the customer has received this bill?')) return;
              try {
                await billingApi.markSent(billing.billing_id);
                await load();
              } catch { alert('Unable to confirm the bill was marked sent. Refresh before retrying.'); }
            }}>Mark Bill Sent</button>}
          </div>
        </div>
      )}
      {job.status === 'complete' && <div className="job-detail-panel" style={{ marginBottom: 16 }}>
        <h3 className="job-detail-section-title">Customer Feedback</h3>
        {job.customer_rating != null ? <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 18, fontWeight: 700 }}><MdStar style={{ color: '#d99b19' }} /> {job.customer_rating}/5</div>
          {job.customer_feedback && <p style={{ marginTop: 10 }}>{job.customer_feedback}</p>}
          {job.customer_feedback_at && <small>{formatDate(job.customer_feedback_at)}</small>}
        </> : <>
          <p style={{ margin: '0 0 14px' }}>Share a rating link with the customer after service or installation.</p>
          <button type="button" className="btn btn-success" onClick={shareFeedback} disabled={sharingFeedback}><FaWhatsapp /> {sharingFeedback ? 'Preparing link...' : 'Request feedback on WhatsApp'}</button>
        </>}
      </div>}
      </>
      )}

      {activeTab === 'profitability' && user?.role === 'admin' && <JobProfitability key={jobId} job={job} bill={billing} />}

      {activeTab === 'history' && (
      <div id="job-history" className="job-detail-panel">
        <h3 className="job-detail-section-title">Call History</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 10, marginBottom: 18 }}>
          {[
            ['Total Visits', historyTotals.visits],
            ['Time Spent', formatDuration(job.work_started_at, job.work_ended_at)],
            ['Items Changed', historyTotals.items],
            ['Collected', `Rs ${historyTotals.collected.toFixed(2)}`],
            ['Bill', paymentStatus(billing)],
          ].map(([label, value]) => (
            <div key={label} className="detail-item" style={{ padding: 10, background: 'var(--color-surface-2)', borderRadius: 8 }}>
              <span className="detail-label">{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </div>
        {updates.length === 0 ? (
          <div className="empty-state" style={{ padding: 24 }}><p>No updates yet</p></div>
        ) : (
          <div className="job-detail-timeline">
            {updates.map((update) => (
              <div key={update.update_id} className="job-detail-timeline-item">
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ fontWeight: 600, fontSize: '0.875rem' }}>{update.staff_name}</span>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <span className={`badge badge-${update.status}`}>{STATUS_LABELS[update.status] || update.status}</span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{formatDateTime(update.update_time)}</span>
                  </div>
                </div>

                {update.work_event ? (
                  <p style={{ fontSize: '0.82rem', color: 'var(--color-text-secondary)', marginBottom: 3 }}>
                    Event: {update.work_event}
                    {update.location ? ` | Location: ${formatLocation(update.location)}` : ''}
                  </p>
                ) : null}
                {update.visit_notes ? <p style={{ fontSize: '0.85rem', color: 'var(--color-text-secondary)' }}><strong>Visit notes:</strong> {update.visit_notes}</p> : null}
                {update.issues_faced ? <p style={{ fontSize: '0.85rem', color: 'var(--color-danger)', marginTop: 4 }}><strong>Doubts / issues:</strong> {update.issues_faced}</p> : null}
                {Number(update.expense || 0) > 0 ? (
                  <p style={{ fontSize: '0.75rem', color: 'var(--color-amber)', marginTop: 4 }}>Expense: Rs {update.expense}</p>
                ) : null}
                {Number(update.collected_amount || 0) > 0 ? (
                  <p style={{ fontSize: '0.75rem', color: 'var(--color-success)', marginTop: 2 }}>Collected: Rs {update.collected_amount}</p>
                ) : null}

                {update.inventory_used?.length > 0 && (
                  <div style={{ marginTop: 8, borderLeft: '2px solid var(--color-success)', paddingLeft: 8 }}>
                    <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', marginBottom: 4 }}>Hardware Used</div>
                    {update.inventory_used.map((item) => (
                      <div key={`${update.update_id}-${item.barcode}`} style={{ fontSize: '0.82rem', color: 'var(--color-text)' }}>
                        {item.quantity_used} x {item.item_name || item.barcode}
                        {item.model_number ? ` | Model: ${item.model_number}` : ''}
                        {item.serial_number ? ` | Serial: ${item.serial_number}` : ''}
                      </div>
                    ))}
                  </div>
                )}

                {update.manual_inventory_items?.length > 0 && (
                  <div style={{ marginTop: 8, borderLeft: '2px solid var(--color-warning)', paddingLeft: 8 }}>
                    <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', marginBottom: 4 }}>Manual Inventory (Admin Verification)</div>
                    {update.manual_inventory_items.map((item) => (
                      <div key={item.manual_item_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                        <div style={{ fontSize: '0.82rem', color: 'var(--color-text)' }}>
                          {item.quantity_used} x {item.item_name} ({item.verification_status || 'pending'})
                        </div>
                        {item.verification_status !== 'verified' ? (
                          <button className="btn btn-sm btn-success" onClick={() => openVerifyModal(update.update_id, item)}>
                            <MdVerified /> Verify
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {activeTab === 'files' && (
      <div id="job-files" className="job-detail-panel" style={{ marginTop: 16 }}>
        <h3 className="job-detail-section-title">Files</h3>
        {job.photo_url ? (
          <a href={job.photo_url} target="_blank" rel="noreferrer" style={{ color: 'var(--color-primary)', textDecoration: 'underline' }}>View job photo</a>
        ) : (
          <div className="empty-state" style={{ padding: 24 }}><p>No files uploaded</p></div>
        )}
      </div>
      )}

      {activeTab === 'customer-history' && (
        <div className="job-detail-panel" style={{ marginTop: 16 }}>
          <h3 className="job-detail-section-title">Customer Service History</h3>
          {customerHistory.length === 0 ? (
            <div className="empty-state" style={{ padding: 24 }}><p>No previous service history for this customer</p></div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              {customerHistory.map((entry) => (
                <div key={entry.job_id} style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: 14, background: 'var(--color-surface-2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
                    <button type="button" className="link-button" onClick={() => navigate(`/jobs/${entry.job_id}`, { state: navigationState })} style={{ fontWeight: 700 }}>{entry.job_id}</button>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span className={`badge badge-${entry.status}`}>{STATUS_LABELS[entry.status] || entry.status}</span>
                      <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>{formatDateTime(entry.date)}</span>
                    </div>
                  </div>
                  <div className="detail-grid" style={{ marginBottom: 10 }}>
                    <div className="detail-item"><span className="detail-label">Service</span><span className="detail-value">{entry.work_type || '-'}</span></div>
                    {entry.branch_name && <div className="detail-item"><span className="detail-label">Branch</span><span className="detail-value">{entry.branch_name}</span></div>}
                    <div className="detail-item"><span className="detail-label">Staff Attended</span><span className="detail-value">{entry.staff_attended?.join(', ') || '-'}</span></div>
                    <div className="detail-item"><span className="detail-label">Invoice</span><span className="detail-value">{entry.invoice ? `Rs ${Number(entry.invoice.invoice_amount || 0).toFixed(2)}` : 'Not billed'}</span></div>
                    <div className="detail-item"><span className="detail-label">Collected</span><span className="detail-value">{entry.invoice ? `Rs ${Number(entry.invoice.collected_amount || 0).toFixed(2)}` : '-'}</span></div>
                  </div>
                  {entry.complaint ? <p style={{ fontSize: '0.85rem', marginBottom: 8 }}><strong>Complaint:</strong> {entry.complaint}</p> : null}
                  {entry.service_updates?.map((update, index) => (
                    <p key={`${entry.job_id}-update-${index}`} style={{ fontSize: '0.85rem', color: 'var(--color-text-secondary)', marginBottom: 5 }}>
                      <strong>{update.staff_name || 'Technician'}:</strong> {update.visit_notes || update.issues_faced}
                    </p>
                  ))}
                  {entry.products_used?.length > 0 && (
                    <div style={{ marginTop: 10 }}>
                      <div className="detail-label" style={{ marginBottom: 5 }}>Products Used</div>
                      {entry.products_used.map((product, index) => (
                        <div key={`${entry.job_id}-product-${index}`} style={{ fontSize: '0.82rem', marginBottom: 3 }}>
                          {product.quantity_used} x {product.item_name}
                          {product.model_number ? ` | Model: ${product.model_number}` : ''}
                          {product.serial_number ? ` | Serial: ${product.serial_number}` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                  {entry.invoice && (
                    <div style={{ marginTop: 10, fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                      Invoice ID: {entry.invoice.billing_id} | Payment: {entry.invoice.payment_mode || '-'} {entry.invoice.payment_id ? `| Ref: ${entry.invoice.payment_id}` : ''}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showUpdateModal && (
        <div className="modal-overlay" onClick={() => setShowUpdateModal(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">Update Job Status</h3>
              <button className="btn-icon" onClick={() => setShowUpdateModal(false)}>x</button>
            </div>
            <div className="modal-body">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div className="form-group">
                  <label className="form-label">Status</label>
                  <select className="form-select" value={updateForm.status} onChange={(event) => setUpdateForm((prev) => ({ ...prev, status: event.target.value }))}>
                    <option value="pending">Pending</option>
                    <option value="in_progress">In Progress</option>
                    <option value="complete">Complete</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </div>
                <div className="form-group">
                  <label className="form-label">Visit Notes</label>
                  <textarea className="form-textarea" rows={6} placeholder="Describe all work completed during this visit" value={updateForm.visit_notes} onChange={(event) => setUpdateForm((prev) => ({ ...prev, visit_notes: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Doubts / Issues Faced</label>
                  <textarea className="form-textarea" rows={4} placeholder="Record pending doubts, blockers, or site issues" value={updateForm.issues_faced} onChange={(event) => setUpdateForm((prev) => ({ ...prev, issues_faced: event.target.value }))} />
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowUpdateModal(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={submitUpdate} disabled={saving}>
                {saving ? 'Saving...' : 'Save Update'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showBillingModal && (
        <div className="modal-overlay" onClick={() => setShowBillingModal(false)}>
          <form className="modal job-invoice-editor" role="dialog" aria-modal="true" aria-labelledby="job-bill-title" onClick={(event) => event.stopPropagation()} onSubmit={(event) => { event.preventDefault(); if (!saving && !billLocked) submitBilling(); }}>
            <div className="modal-header">
              <h3 className="modal-title" id="job-bill-title">{billLocked ? 'View Invoice' : billing ? 'Edit Invoice' : 'Create Invoice'}</h3>
              <button type="button" className="btn-icon" aria-label="Close bill editor" onClick={() => setShowBillingModal(false)}>x</button>
            </div>
            <div className="modal-body">
              <section className="job-invoice-step">
                <small>STEP 01</small>
                <h4>Customer &amp; invoice details</h4>
                <div className="detail-grid">
                  <div className="detail-item"><span className="detail-label">Bill To</span><strong>{job.customer_name}</strong><span>{job.phone_number}</span><span>{job.location}</span></div>
                  <div className="detail-item"><span className="detail-label">Job Reference</span><strong>{jobId}</strong><span>{job.work_type}</span></div>
                  <div className="detail-item"><span className="detail-label">Invoice Reference</span><strong>{billing?.billing_id || 'Assigned on save'}</strong>{billing && <span>{formatDate(billing.complete_date)}</span>}</div>
                </div>
              </section>
              <section className="job-invoice-step">
                <small>STEP 02</small>
                <h4>Invoice items <span className="job-invoice-count">{billItems.length}</span></h4>
                <JobItemsEditor job={job} onSaved={load} invoice locked={billLocked} />
                <div className="table-wrapper">
                <table className="table" aria-label="Invoice line items">
                  <thead><tr><th>Item / Service</th><th>Qty</th><th>Unit Price</th><th>Amount</th></tr></thead>
                  <tbody>
                    {billItems.map((item, index) => (
                      <tr key={`${item.barcode || item.item_name}-${index}`}>
                        <td>{item.item_name || item.barcode}{item.model_number && <><br /><small>{item.model_number}</small></>}</td>
                        <td>{item.quantity_used}</td>
                        <td>{billMoney(item.unit_selling_price || 0)}</td>
                        <td>{billMoney(Number(item.quantity_used || 0) * Number(item.unit_selling_price || 0))}</td>
                      </tr>
                    ))}
                    {!billItems.length && <tr><td colSpan={4}>No products recorded for this job.</td></tr>}
                  </tbody>
                </table>
                </div>
              </section>
              <div className="job-invoice-review">
                <section className="job-invoice-step">
                  <small>STEP 03</small>
                  <h4>Charges &amp; internal expense</h4>
                  <div className="form-group">
                    <label className="form-label" htmlFor="job-bill-service">Service / other charges (Rs)</label>
                    <input id="job-bill-service" className="form-input" type="number" min="0" step="0.01" readOnly={billLocked} value={billingForm.service_amount} onChange={(event) => setBillingForm((prev) => ({ ...prev, service_amount: event.target.value }))} />
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="job-bill-expense">Internal expense (Rs, not on customer bill)</label>
                    <input id="job-bill-expense" className="form-input" type="number" min="0" step="0.01" readOnly={billLocked} value={billingForm.expense} onChange={(event) => setBillingForm((prev) => ({ ...prev, expense: event.target.value }))} />
                  </div>
                </section>
                <section className="job-invoice-step job-invoice-summary" aria-labelledby="job-invoice-summary-title">
                  <h4 id="job-invoice-summary-title">Invoice summary</h4>
                  <dl>
                    <div><dt>Products subtotal</dt><dd>{billMoney(billMaterials)}</dd></div>
                    <div><dt>Service / other charges</dt><dd>{billMoney(billingForm.service_amount || 0)}</dd></div>
                    <div><dt>Total before AMC</dt><dd>{billMoney(billSubtotal)}</dd></div>
                    {billing && <div><dt>Saved invoice total</dt><dd>{billMoney(billing.invoice_amount)}</dd></div>}
                    {billing && <div><dt>Amount collected</dt><dd>{billMoney(billing.collected_amount || 0)}</dd></div>}
                    {billing && <div><dt>Saved balance due</dt><dd>{billMoney(billBalance)}</dd></div>}
                    <div><dt>Payment status</dt><dd>{paymentStatus(billing)}</dd></div>
                  </dl>
                </section>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={() => setShowBillingModal(false)}>Cancel</button>
              {!billLocked && <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? 'Saving...' : billing ? 'Save changes' : 'Save invoice'}
              </button>}
            </div>
          </form>
        </div>
      )}

      {showVerifyModal && (
        <div className="modal-overlay" onClick={() => setShowVerifyModal(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">Verify Manual Inventory</h3>
              <button className="btn-icon" onClick={() => setShowVerifyModal(false)}>x</button>
            </div>
            <div className="modal-body">
              <div className="form-grid">
                <div className="form-group">
                  <label className="form-label">Item Name</label>
                  <input className="form-input" value={verifyForm.item_name} onChange={(event) => setVerifyForm((prev) => ({ ...prev, item_name: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Serial / Barcode</label>
                  <input className="form-input" value={verifyForm.serial_or_barcode} onChange={(event) => setVerifyForm((prev) => ({ ...prev, serial_or_barcode: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Quantity</label>
                  <input className="form-input" type="number" value={verifyForm.quantity} onChange={(event) => setVerifyForm((prev) => ({ ...prev, quantity: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Model Number</label>
                  <input className="form-input" value={verifyForm.model_number} onChange={(event) => setVerifyForm((prev) => ({ ...prev, model_number: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Purchase Price</label>
                  <input className="form-input" type="number" value={verifyForm.purchase_price} onChange={(event) => setVerifyForm((prev) => ({ ...prev, purchase_price: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Selling Price</label>
                  <input className="form-input" type="number" value={verifyForm.selling_price} onChange={(event) => setVerifyForm((prev) => ({ ...prev, selling_price: event.target.value }))} />
                </div>
                <div className="form-group">
                  <label className="form-label">Warranty Period</label>
                  <select className="form-select" value={verifyForm.warranty_years ?? ''} onChange={(event) => setVerifyForm((prev) => ({ ...prev, warranty_years: event.target.value }))}>
                    <option value="">Not recorded</option>
                    <option value="0">No warranty</option>
                    {[1, 2, 3, 4, 5].map(years => <option key={years} value={years}>{years} {years === 1 ? 'year' : 'years'}</option>)}
                  </select>
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowVerifyModal(false)}>Cancel</button>
              <button className="btn btn-success" onClick={submitManualVerify} disabled={saving}>
                {saving ? 'Saving...' : 'Verify and Complete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showEditModal && (
        <div className="modal-overlay" onClick={() => setShowEditModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">Edit Job</h3>
              <button className="btn-icon" onClick={() => setShowEditModal(false)}>x</button>
            </div>
            <form onSubmit={submitEdit}>
              <div className="modal-body">
                <div className="form-grid">
                  <div className="form-group">
                    <label className="form-label">Work Type *</label>
                    <select className="form-select" value={editForm.work_type} onChange={e => setEditForm(f => ({ ...f, work_type: e.target.value }))} required>
                      <option value="">Select work type</option>
                      {(lookups.service_types || []).map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </div>
                  <div className="form-group form-full">
                    <TechnicianPicker
                      staff={staff}
                      primaryId={editForm.assigned_staff_id || ''}
                      additionalIds={editForm.additional_staff_ids || []}
                      onChangePrimary={v => setEditForm(f => ({ ...f, assigned_staff_id: v }))}
                      onChangeAdditional={v => setEditForm(f => ({ ...f, additional_staff_ids: v }))}
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Location / Address</label>
                    <input className="form-input" value={editForm.location || ''} onChange={e => setEditForm(f => ({ ...f, location: e.target.value }))} />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Map Location</label>
                    <input className="form-input" value={editForm.map_location || ''} onChange={e => setEditForm(f => ({ ...f, map_location: e.target.value }))} placeholder="Google Maps URL or coordinates" />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Site Type</label>
                    <select className="form-select" value={editForm.site_type || ''} onChange={e => setEditForm(f => ({ ...f, site_type: e.target.value }))}>
                      <option value="">Select site type</option>
                      <option value="Home">Home</option>
                      <option value="Office">Office</option>
                      <option value="Shop">Shop</option>
                      <option value="Land">Land</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label">Priority</label>
                    <select className="form-select" value={editForm.priority} onChange={e => setEditForm(f => ({ ...f, priority: e.target.value }))}>
                      {(lookups.priority_levels || []).map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label">Scheduled Date</label>
                    <input className="form-input" type="date" value={editForm.scheduled_date} onChange={e => setEditForm(f => ({ ...f, scheduled_date: e.target.value }))} />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Preferred Time</label>
                    <input className="form-input" type="time" value={editForm.preferred_time} onChange={e => setEditForm(f => ({ ...f, preferred_time: e.target.value }))} />
                  </div>
                  <div className="form-group form-full">
                    <label className="form-label">Complaint / Description</label>
                    <textarea className="form-textarea" value={editForm.complaint} onChange={e => setEditForm(f => ({ ...f, complaint: e.target.value }))} rows={3} />
                  </div>
                </div>
              </div>
              <div className="modal-footer">
                <button className="btn btn-secondary" type="button" onClick={() => setShowEditModal(false)}>Cancel</button>
                <button className="btn btn-primary" type="submit" disabled={saving}>
                  {saving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function formatDateTime(value) {
  if (!value) return '-';
  const date = formatDate(value);
  const time = String(value).match(/[T\s](\d{2}):(\d{2})/);
  return time ? `${date} ${time[1]}:${time[2]}` : date;
}

function formatLocation(location) {
  if (!location || typeof location.latitude !== 'number' || typeof location.longitude !== 'number') {
    return '-';
  }
  const lat = Number(location.latitude).toFixed(5);
  const lon = Number(location.longitude).toFixed(5);
  const acc = location.accuracy ? ` (+-${Math.round(location.accuracy)}m)` : '';
  return `${lat}, ${lon}${acc}`;
}

function getMapHref(mapLocation, location) {
  const value = (mapLocation || '').trim();
  if (value) {
    if (/^https?:\/\//i.test(value)) return value;
    const coordinates = value.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (coordinates) return `https://maps.google.com/?q=${coordinates[1]},${coordinates[2]}`;
    return `https://maps.google.com/?q=${encodeURIComponent(value)}`;
  }

  const address = (location || '').trim();
  return address ? `https://maps.google.com/?q=${encodeURIComponent(address)}` : '';
}

function formatDuration(startStr, endStr) {
  if (!startStr || !endStr) return '-';
  const start = new Date(startStr);
  const end = new Date(endStr);
  const diffMs = end - start;
  if (diffMs < 0) return '-';
  const diffMins = Math.floor(diffMs / 60000);
  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  if (hours > 0) return `${hours} hr ${mins} min`;
  return `${mins} min`;
}
