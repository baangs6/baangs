import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';

const api = axios.create({
  baseURL: API_BASE,
  timeout: 30000,
});

// Attach JWT token to every request
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Handle 401 globally
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && error.config?.url !== '/auth/login') {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      window.location.replace('/login');
    }
    return Promise.reject(error);
  }
);

// Auth
export const quotationsApi = {
  followup: (id, data) => api.put(`/quotations/${id}/customer-followup`, data),
  customerHistory: id => api.get(`/quotations/customer/${id}/history`),
  moveToCustomer: id => api.post(`/quotations/${id}/move-to-customer`),
  list: () => api.get('/quotations/'),
  create: data => api.post('/quotations/', data),
  update: (id, data, revision) => api.put(`/quotations/${id}`, data, { params: { revision } }),
  pdf: id => api.get(`/quotations/${id}/quotation.pdf`, { responseType: 'blob' }),
  share: id => api.post(`/quotations/${id}/share-link`),
};

export const authApi = {
  setupStatus: () => api.get('/auth/setup-status'),
  setup: (data) => api.post('/auth/setup', data),
  login: (data) => api.post('/auth/login', data),
  logout: () => api.post('/auth/logout'),
  me: () => api.get('/auth/me'),
};

// Users
export const usersApi = {
  auditLogs: () => api.get('/users/audit-logs'),
  revokeSessions: id => api.post(`/users/${id}/revoke-sessions`),
  list: () => api.get('/users/'),
  create: (data) => api.post('/users/', data),
  update: (id, data) => api.put(`/users/${id}`, data),
  deactivate: (id) => api.patch(`/users/${id}/deactivate`),
  activate: (id) => api.patch(`/users/${id}/activate`),
  resetPassword: (id, newPassword) => api.put(`/users/${id}/reset-password`, { new_password: newPassword }),
  delete: (id) => api.delete(`/users/${id}`),
};

// Staff
export const staffApi = {
  list: () => api.get('/staff/'),
  get: (id) => api.get(`/staff/${id}`),
  create: (data) => api.post('/staff/', data),
  update: (id, data) => api.put(`/staff/${id}`, data),
  payrollSummary: (month) => api.get('/staff/payroll/summary', { params: { month } }),
  uploadPhoto: (id, file) => {
    const form = new FormData();
    form.append('file', file);
    return api.post(`/staff/${id}/photo`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  delete: (id) => api.delete(`/staff/${id}`),
};

// Customers
export const amcApi = {
  list: id => api.get(`/customers/${id}/amc`),
  create: (id, data) => api.post(`/customers/${id}/amc`, data),
  cancel: (id, contract) => api.patch(`/customers/${id}/amc/${contract}/cancel`),
  job: id => api.get(`/jobs/${id}/amc`),
  link: (id, data) => api.put(`/jobs/${id}/amc`, data),
};
export const customersApi = {
  addBranch: (id, data) => api.post(`/customers/${encodeURIComponent(id)}/branches`, data),
  list: (params) => api.get('/customers/', { params }),
  listAll: async (params = {}) => {
    const customers = [];
    const limit = 200;
    for (let skip = 0; ; skip += limit) {
      const response = await api.get('/customers/', { params: { ...params, skip, limit } });
      const page = response.data || [];
      customers.push(...page);
      if (page.length < limit) return { data: customers };
    }
  },
  get: (id) => api.get(`/customers/${id}`),
  getJobs: (id) => api.get(`/customers/${id}/jobs`),
  getWarranty: (id) => api.get(`/customers/${id}/warranty`),
  update: (id, data) => api.put(`/customers/${id}`, data),
  create: (data) => api.post('/customers/', data),
  delete: (id) => api.delete(`/customers/${id}`),
};

// Jobs
export const jobsApi = {
  routedTravel: jobId => api.post(`/jobs/${encodeURIComponent(jobId)}/routed-travel`),
  profitability: jobId => api.get(`/jobs/${encodeURIComponent(jobId)}/profitability`),
  saveLabour: (jobId, staffId, data) => api.put(`/jobs/${encodeURIComponent(jobId)}/labour/${encodeURIComponent(staffId)}`, data),
  items: (id) => api.get(`/jobs/${id}/items`),
  editItems: (id, data) => api.put(`/jobs/${id}/items`, data),
  list: (params) => api.get('/jobs/', { params }),
  get: (id) => api.get(`/jobs/${id}`),
  customerHistory: (id) => api.get(`/jobs/${id}/customer-history`),
  create: (data) => api.post('/jobs/', data),
  update: (id, data) => api.put(`/jobs/${id}`, data),
  acceptRequest: (id, data) => api.patch(`/jobs/${id}/accept`, data),
  rejectRequest: (id, data) => api.patch(`/jobs/${id}/reject`, data),
  delete: (id) => api.delete(`/jobs/${id}`),
  feedbackLink: (id) => api.post(`/jobs/${id}/feedback-link`),
  uploadPhoto: (id, file) => {
    const form = new FormData();
    form.append('file', file);
    return api.post(`/jobs/${id}/photo`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
};

// Updates
export const updatesApi = {
  getJobUpdates: (jobId) => api.get(`/updates/job/${jobId}`),
  create: (data) => api.post('/updates/', data),
  learningLog: (params) => api.get('/updates/learning-log', { params }),
  createLearning: (data) => api.post('/updates/learning-log', data),
  reviewDoubt: (updateId, data) => api.patch(`/updates/${updateId}/doubt-review`, data),
  verifyManualInventory: (updateId, manualItemId, data) =>
    api.patch(`/updates/${updateId}/manual-inventory/${manualItemId}/verify`, data),
};

// Billing
export const billingApi = {
  recordPayment: (id, data) => api.post(`/billing/${encodeURIComponent(id)}/payments`, data),
  markSent: id => api.post(`/billing/${encodeURIComponent(id)}/mark-sent`),
  list: (params) => api.get('/billing/', { params }),
  get: (id) => api.get(`/billing/${id}`),
  create: (data) => api.post('/billing/', data),
  update: (id, data) => api.put(`/billing/${id}`, data),
  monthlySummary: () => api.get('/billing/summary/monthly'),
  invoicePdf: (jobId) => api.get(`/billing/job/${jobId}/invoice.pdf`, { responseType: 'blob' }),
};

// Attendance
export const attendanceApi = {
  list: (params) => api.get('/attendance/', { params }),
  today: (staffId) => api.get(`/attendance/today/${staffId}`),
  checkIn: (data) => api.post('/attendance/checkin', data),
  checkOut: (data) => api.post('/attendance/checkout', data),
  uploadCheckinPhoto: (id, file) => {
    const form = new FormData();
    form.append('file', file);
    return api.post(`/attendance/checkin/photo?attendance_id=${id}`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  allowances: (params) => api.get('/attendance/allowances', { params }),
  payAllowances: (data) => api.patch('/attendance/allowances/pay', data),
  deleteAllowance: (id) => api.delete(`/attendance/allowances/${id}`),
};

// Lookups
export const lookupsApi = {
  all: () => api.get('/lookups/'),
  get: (type) => api.get(`/lookups/${type}`),
  add: (type, item) => api.post(`/lookups/${type}`, item),
  toggle: (type, value, isActive) => api.put(`/lookups/${type}/${value}`, { is_active: isActive }),
};

// Dashboard
export const dashboardApi = {
  summary: (params) => api.get('/dashboard/summary', { params }),
  jobsByStatus: (params) => api.get('/dashboard/jobs-by-status', { params }),
  jobsByPriority: (params) => api.get('/dashboard/jobs-by-priority', { params }),
  jobsByType: () => api.get('/dashboard/jobs-by-type'),
  technicianPerformance: (params) => api.get('/dashboard/technician-performance', { params }),
  monthlyRevenue: (params) => api.get('/dashboard/monthly-revenue', { params }),
  attendanceSummary: (params) => api.get('/dashboard/attendance-summary', { params }),
  fieldStaffStatus: () => api.get('/dashboard/field-staff-status'),
  technicianPerformanceReport: (params) => api.get('/dashboard/technician-performance-report', { params }),
  technicianPerformanceDeepDive: (params) => api.get('/dashboard/technician-performance-deep-dive', { params }),
  serviceQualityReport: (params) => api.get('/dashboard/service-quality-report', { params }),
};

// Export
export const exportApi = {
  jobsCsv: () => api.get('/export/jobs.csv', { responseType: 'blob' }),
  customersCsv: () => api.get('/export/customers.csv', { responseType: 'blob' }),
  billingCsv: () => api.get('/export/billing.csv', { responseType: 'blob' }),
  attendanceCsv: () => api.get('/export/attendance.csv', { responseType: 'blob' }),
  allJson: () => api.get('/export/all.json', { responseType: 'blob' }),
};

// Inventory
export const inventoryApi = {
  warrantyCases: skip => api.get('/inventory/warranty-service/', { params: { skip } }),
  warrantyLookup: serial => api.get('/inventory/warranty-service/lookup', { params: { serial } }),
  createWarrantyCase: data => api.post('/inventory/warranty-service/', data),
  updateWarrantyCase: (id, data) => api.patch(`/inventory/warranty-service/${encodeURIComponent(id)}`, data),
  extractReceiptPdf: file => {
    const data = new FormData();
    data.append('file', file);
    return api.post('/inventory/receipts/extract-pdf', data);
  },
  valuation: () => api.get('/inventory/valuation'),
  stockControl: barcode => api.get(`/inventory/${encodeURIComponent(barcode)}/stock-control`),
  countStock: (barcode, data) => api.post(`/inventory/${encodeURIComponent(barcode)}/reconcile`, data),
  quarantineStock: (barcode, data) => api.post(`/inventory/${encodeURIComponent(barcode)}/quarantine`, data),
  releaseStock: (barcode, id, data) => api.post(`/inventory/${encodeURIComponent(barcode)}/quarantine/${encodeURIComponent(id)}/release`, data),
  receipts: () => api.get('/inventory/receipts/'),
  receiveStock: data => api.post('/inventory/receipts/', data),
  returnToSupplier: (id, data) => api.post(`/inventory/receipts/${encodeURIComponent(id)}/returns`, data),
  priceHistory: barcode => api.get(`/inventory/${encodeURIComponent(barcode)}/price-history`),
  list: params => api.get('/inventory/', { params }),
  get: (barcode) => api.get(`/inventory/${encodeURIComponent(barcode)}`),
  summary: () => api.get('/inventory/summary'),
  transactions: (limit=100) => api.get('/inventory/transactions', { params: { limit } }),
  create: (data) => api.post('/inventory/', data),
  update: (barcode, data) => api.put(`/inventory/${encodeURIComponent(barcode)}`, data),
  adjust: (barcode, data) => api.post(`/inventory/${encodeURIComponent(barcode)}/adjust`, data),
  bulkUpload: (items) => api.post('/inventory/bulk', items),
  importCsv: file => { const data = new FormData(); data.append('file', file); return api.post('/inventory/import-csv', data); },
  deactivate: (barcode) => api.delete(`/inventory/${encodeURIComponent(barcode)}`),
  stockSummary: () => api.get('/inventory/reports/stock-summary'),
  soldDetails: () => api.get('/inventory/reports/sold-details'),
};

export const notificationsApi = {
  list: (limit = 30, skip = 0) => api.get('/notifications/', { params: { limit, skip } }),
  unreadCount: () => api.get('/notifications/unread-count'),
  markRead: (id) => api.patch(`/notifications/${encodeURIComponent(id)}/read`),
  markUnread: id => api.patch(`/notifications/${encodeURIComponent(id)}/unread`),
  markAllRead: () => api.patch('/notifications/read-all'),
  clearSelected: ids => api.post('/notifications/clear-selected', { notification_ids: ids }),
  clear: () => api.delete('/notifications/clear'),
};

export const leavesApi = {
  list: (params) => api.get('/leaves/', { params }),
  decide: (leaveId, decision, note='') => api.patch(`/leaves/${leaveId}/decision`, { decision, note }),
};

export const tasksApi = {
  assignees: () => api.get('/tasks/assignees'),
  list: (params) => api.get('/tasks/', { params }),
  create: (data) => api.post('/tasks/', data),
  update: (id, data) => api.put(`/tasks/${id}`, data),
  addSubtask: (id, data) => api.post(`/tasks/${id}/subtasks`, data),
  updateSubtask: (taskId, subtaskId, data) => api.patch(`/tasks/${taskId}/subtasks/${subtaskId}`, data),
  addComment: (id, data) => api.post(`/tasks/${id}/comments`, data),
};

export const publicApi = {
  registerComplaint: (data) => api.post('/public/complaints', data),
  uploadPhoto: (file) => {
    const form = new FormData();
    form.append('file', file);
    return api.post('/public/complaints/photo', form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  track: (jobId, phoneNumber) => api.get(`/public/track/${encodeURIComponent(jobId)}`, { params: { phone_number: phoneNumber } }),
  feedback: (jobId, token) => api.get(`/public/feedback/${encodeURIComponent(jobId)}`, { params: { token } }),
  submitFeedback: (jobId, data) => api.post(`/public/feedback/${encodeURIComponent(jobId)}`, data),
};

export default api;
