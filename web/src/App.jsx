import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import Home from './pages/Home';
import { AuthProvider } from './context/AuthContext';
import { useAuth } from './context/useAuth';
import './index.css';

// Pages
import Login from './pages/Login';
import Setup from './pages/Setup';
import Layout from './components/Layout/Layout';
import PublicComplaintPage from './pages/PublicComplaintPage';
import PublicTrackPage from './pages/PublicTrackPage';
import CustomerFeedback from './pages/CustomerFeedback';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const JobList = lazy(() => import('./pages/Jobs/JobList'));
const JobDetail = lazy(() => import('./pages/Jobs/JobDetail'));
const JobCreate = lazy(() => import('./pages/Jobs/JobCreate'));
const CustomerList = lazy(() => import('./pages/Customers/CustomerList'));
const CustomerDetail = lazy(() => import('./pages/Customers/CustomerDetail'));
const AttendanceReport = lazy(() => import('./pages/Attendance/AttendanceReport'));
const BillingList = lazy(() => import('./pages/Billing/BillingList'));
const Quotations = lazy(() => import('./pages/Quotations/Quotations'));
const UserManagement = lazy(() => import('./pages/Users/UserManagement'));
const LookupManager = lazy(() => import('./pages/Settings/LookupManager'));
const StaffList = lazy(() => import('./pages/Staff/StaffList'));
const StaffFormPage = lazy(() => import('./pages/Staff/StaffFormPage'));
const LearningLog = lazy(() => import('./pages/Staff/LearningLog'));
const InventoryDashboard = lazy(() => import('./pages/Inventory/InventoryDashboard'));
const Reports = lazy(() => import('./pages/Reports/Reports'));
const Tasks = lazy(() => import('./pages/Tasks/Tasks'));

function AppRoutes() {
  const { user, loading, isSetup } = useAuth();
  const { pathname } = useLocation();

  if (pathname === '/') return <Home />;

  if (loading) {
    return (
      <div className="loading-center" style={{ minHeight: '100vh' }}>
        <div className="spinner" />
        <span>Loading...</span>
      </div>
    );
  }

  if (!isSetup) return <Routes><Route path="*" element={<Setup />} /></Routes>;

  return (
    <Routes>
      <Route path="/complaint" element={<PublicComplaintPage />} />
      <Route path="/track" element={<PublicTrackPage />} />
      <Route path="/track/:job_id" element={<PublicTrackPage />} />
      <Route path="/feedback/:jobId" element={<CustomerFeedback />} />
      {user && <Route path="/login" element={<Navigate to={user.role === 'sales' ? '/tasks' : '/dashboard'} replace />} />}
      {!user ? (
        <>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<Login />} />
        </>
      ) : user.role === 'sales' ? (
        <Route path="/" element={<Layout />}>
          <Route index element={<Navigate to="/tasks" replace />} />
          <Route path="tasks" element={<Tasks />} />
          <Route path="*" element={<Navigate to="/tasks" replace />} />
        </Route>
      ) : (
        <>
          <Route path="/" element={<Layout />}>
            <Route path="dashboard" element={<Dashboard />} />
            <Route path="jobs" element={<JobList />} />
            <Route path="jobs/create" element={<JobCreate />} />
            <Route path="jobs/:jobId" element={<JobDetail />} />
            <Route path="customers" element={<CustomerList />} />
            <Route path="customers/:customerId" element={<CustomerDetail />} />
            <Route path="attendance" element={<AttendanceReport />} />
            <Route path="billing" element={<BillingList />} />
            <Route path="quotations" element={<Quotations />} />
            <Route path="inventory" element={<InventoryDashboard />} />
            <Route path="reports" element={<Reports />} />
            <Route path="staff" element={<StaffList />} />
            <Route path="staff/new" element={<StaffFormPage />} />
            <Route path="staff/:staffId" element={<StaffFormPage />} />
            <Route path="learning-log" element={<LearningLog />} />
            <Route path="tasks" element={<Tasks />} />
            <Route path="users" element={<UserManagement />} />
            <Route path="settings" element={<LookupManager />} />
          </Route>
          <Route path="*" element={<Navigate to="/" />} />
        </>
      )}
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Suspense fallback={<div className="loading-center" role="status">Loading...</div>}>
          <AppRoutes />
        </Suspense>
      </AuthProvider>
    </BrowserRouter>
  );
}
