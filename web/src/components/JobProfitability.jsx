import { useEffect, useState } from 'react';
import { jobsApi } from '../api';
import { formatDateTime } from '../utils/dateFormat';

const money = value => value == null ? '-' : `Rs ${Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function JobProfitability({ job, bill }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [routes, setRoutes] = useState(null);
  const [routesBusy, setRoutesBusy] = useState(false);
  const [routesError, setRoutesError] = useState('');

  const calculateRoutes = async () => {
    if (routesBusy) return;
    setRoutesBusy(true);
    setRoutesError('');
    setRoutes(null);
    try {
      const { data } = await jobsApi.routedTravel(job.job_id);
      setRoutes(data.legs);
    } catch (error) {
      const detail = error.response?.data?.detail;
      setRoutesError(typeof detail === 'string' ? detail : 'Unable to calculate routed distance.');
    } finally {
      setRoutesBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    setResult(null);
    setError('');
    jobsApi.profitability(job.job_id).then(({ data }) => {
      if (active) setResult(data);
    }).catch(() => {
      if (active) setError('Unable to load job profitability.');
    });
    return () => { active = false; };
  }, [job, bill, revision]);

  const save = async (event, staffId) => {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const fixed = fields.get('fixedCost');
    const optionalNumber = name => fields.get(name) === '' ? null : Number(fields.get(name));
    setBusy(true);
    setError('');
    try {
      await jobsApi.saveLabour(job.job_id, staffId, {
        hours: Number(fields.get('hours')), fixed_cost: fixed === '' ? null : Number(fixed),
        travel_km: optionalNumber('travelKm'), mileage_rate: optionalNumber('mileageRate'),
      });
      setRevision(value => value + 1);
    } catch {
      setError('Unable to save labour cost. Refresh the job and try again.');
    } finally {
      setBusy(false);
    }
  };

  const status = result?.incomplete ? 'Cost Incomplete'
    : result?.revenue == null ? 'Not Billed'
      : result.profit > 0 ? 'Profitable' : result.profit < 0 ? 'Loss' : 'Break-even';

  return <section className="job-detail-panel">
    <h3 className="job-detail-section-title">Job Profitability {result && <span className="badge">{status}</span>}</h3>
    {error && <p role="alert">{error}</p>}
    {!result && !error && <p>Loading job costs...</p>}
    {result && <>
      <dl className="detail-grid">
        {[
          ['Invoice revenue', result.revenue], ['Known material costs', result.materials],
          ['Known labour costs', result.labour_total], ['Other job expenses', result.expenses],
          ['Known travel costs', result.travel_total], ['Food share paid', result.food_total],
          ['Food share pending', result.food_pending],
          ['Job profit', result.profit],
        ].map(([label, value]) => <div className="detail-item" key={label}><dt>{label}</dt><dd>{money(value)}</dd></div>)}
        <div className="detail-item"><dt>Margin</dt><dd>{result.margin == null ? '-' : `${result.margin}%`}</dd></div>
      </dl>
      {result.missing_materials.length > 0 && <p>Missing purchase costs: {result.missing_materials.join(', ')}</p>}
      <section className="job-invoice-step" style={{ marginTop: 16 }}>
        <h4>Routed Travel Estimates</h4>
        <button type="button" className="btn btn-secondary" onClick={calculateRoutes} disabled={routesBusy}>
          {routesBusy ? 'Calculating...' : 'Calculate Routed Distance'}
        </button>
        {routesError && <p role="alert">{routesError}</p>}
        {routes?.length === 0 && <p>No recorded job starts.</p>}
        {routes?.length > 0 && <div className="table-wrapper"><table className="table" aria-label="Routed travel estimates">
          <thead><tr><th>Technician</th><th>From</th><th>Job Start</th><th>Elapsed Gap</th><th>Routed Distance / Drive Estimate</th></tr></thead>
          <tbody>{routes.map((leg, index) => <tr key={index}>
            <td>{result.labour.find(row => row.staff_id === leg.staff_id)?.name || leg.staff_id}</td>
            <td>{leg.from_label}</td><td>{formatDateTime(leg.arrived_at)}</td>
            <td>{leg.elapsed_minutes == null ? '-' : `${leg.elapsed_minutes} min`}</td>
            <td>{leg.status === 'routed' ? <>{(leg.distance_meters / 1000).toFixed(2)} km / {leg.estimated_minutes} min<br /><small style={{ whiteSpace: 'nowrap' }} translate="no">Google Maps</small></>
              : leg.status === 'missing_gps' ? 'Distance unavailable: missing GPS' : 'Route unavailable'}</td>
          </tr>)}</tbody>
        </table></div>}
      </section>
      {!result.labour.length && <p>No technician assigned.</p>}
      {result.labour.map(row => {
        const visits = row.visits || [];
        const suggestedHours = visits.length && visits.every(visit => visit.minutes != null)
          ? Number((visits.reduce((sum, visit) => sum + visit.minutes, 0) / 60).toFixed(4)) : '';
        return <section key={row.staff_id} className="job-invoice-step" style={{ marginTop: 16 }}>
          <h4>{row.name}</h4>
          <dl className="detail-grid">
            {[
              ['Labour cost', money(row.cost)], ['Travel recorded', row.travel_km == null ? 'Not recorded' : `${row.travel_km} km`],
              ['Travel cost', money(row.travel_cost)], ['Food share paid', money(row.food_cost)], ['Food share pending', money(row.food_pending)],
            ].map(([label, value]) => <div className="detail-item" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          {visits.length ? <div className="table-wrapper"><table className="table" aria-label={`Visits by ${row.name}`}>
            <thead><tr><th>Started</th><th>Ended</th><th>On-site time</th></tr></thead>
            <tbody>{visits.map((visit, index) => <tr key={index}><td>{formatDateTime(visit.start)}</td><td>{formatDateTime(visit.end)}</td><td>{visit.minutes == null ? 'Incomplete' : `${Math.floor(visit.minutes / 60)}h ${visit.minutes % 60}m`}</td></tr>)}</tbody>
          </table></div> : <p>No recorded visit times.</p>}
          <form className="job-invoice-payment" aria-label={`Costs for ${row.name}`} onSubmit={event => save(event, row.staff_id)}>
            <label>Confirmed job hours<input className="form-input" name="hours" type="number" min="0" max="1000" step="any" defaultValue={row.hours ?? suggestedHours} required /></label>
            <label>Fixed labour cost (Rs)<input className="form-input" name="fixedCost" type="number" min="0" max="10000000" step="0.01" defaultValue={row.fixed_cost ?? ''} /></label>
            <label>Total travel (km)<input className="form-input" name="travelKm" type="number" min="0" max="10000" step="any" defaultValue={row.travel_km ?? ''} /></label>
            <label>Mileage rate (Rs/km)<input className="form-input" name="mileageRate" type="number" min="0" max="10000" step="0.01" defaultValue={row.mileage_rate ?? ''} /></label>
            <button className="btn btn-secondary" disabled={busy}>Save Costs</button>
          </form>
        </section>;
      })}
    </>}
  </section>;
}
