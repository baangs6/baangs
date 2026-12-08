import { useState } from 'react';
import { customersApi } from '../../api';

export default function CustomerBranches({ customer, editable, onAdded }) {
  const branches = customer.branches || [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async event => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setBusy(true);
    setError('');
    try {
      const { data } = await customersApi.addBranch(customer.customer_id, Object.fromEntries(new FormData(form)));
      onAdded(data);
      form.reset();
    } catch (err) {
      setError(typeof err.response?.data?.detail === 'string' ? err.response.data.detail : 'Unable to add branch.');
    } finally { setBusy(false); }
  };
  return <section className="job-detail-panel">
    <h3>Service Branches</h3>
    {branches.length ? <ul>{branches.map(branch => <li key={branch.branch_id}><strong>{branch.name}</strong> · {branch.location}{branch.map_location && <> · {branch.map_location}</>}</li>)}</ul> : <p>No service branches recorded.</p>}
    {editable && <form className="form-grid" onSubmit={save}>
      <label>Branch name<input name="name" className="form-input" required maxLength={100} /></label>
      <label>Service address<input name="location" className="form-input" required maxLength={500} /></label>
      <label>Google Maps link<input name="map_location" className="form-input" maxLength={1000} /></label>
      <button className="btn btn-secondary" disabled={busy}>Add Branch</button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
