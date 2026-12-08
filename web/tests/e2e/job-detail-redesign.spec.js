import { test, expect } from '@playwright/test';

const job = { job_id: 'JOB-TEST', customer_name: 'Test Customer', customer_nickname: 'Office', customer_id: 'CUS-1', phone_number: '9000000000', location: 'Kannur', site_type: 'Office', work_type: 'installation', status: 'pending', priority: 'medium', complaint: 'Install cameras at the entrance', service_request_date: '2026-10-16', scheduled_date: '2026-10-17', assigned_staff_id: 'TECH-1', assigned_staff_name: 'Test Technician', additional_staff_names: ['Second Technician'], inventory_used: [{ _id: 'USE-1', barcode: 'CAM', item_name: 'Camera', quantity_used: 1, serial_number: 'SER-001', unit_selling_price: 500 }] };
async function setup(page, status = job.status) {
  await page.route('**/jobs/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/routed-travel')) return route.fulfill({ json: { legs: [
      { staff_id: 'TECH-1', from_label: 'Attendance check-in', status: 'routed', distance_meters: 12500, estimated_minutes: 20, elapsed_minutes: 30 },
      { staff_id: 'TECH-1', from_label: 'Previous job', status: 'missing_gps' },
    ] } });
    if (path.endsWith('/profitability')) return route.fulfill({ json: {
      incomplete: true, revenue: null, materials: 0, labour_total: 125, expenses: 0, travel_total: 90,
      food_total: 40, food_pending: 20, missing_materials: ['Camera'], profit: null, margin: null,
      labour: [{ staff_id: 'TECH-1', name: 'Test Technician', hours: 1.25, cost: 125,
        travel_km: 18, mileage_rate: 5, travel_cost: 90, food_cost: 40, food_pending: 20,
        visits: [{ start: '2026-10-16T09:00:00', end: '2026-10-16T10:15:00', minutes: 75 }] }],
    } });
    return route.fulfill({ json: path.endsWith('/amc') ? { contracts: [], benefits: null } : path.endsWith('/customer-history') ? { history: [] } : { ...job, status } });
  });
  await page.route('**/updates/**', route => route.fulfill({ json: [{ update_id: 'UP-1', staff_name: 'Test Technician', status: 'pending', visit_notes: 'Initial site check', update_time: '2026-10-16' }] }));
  await page.route('**/billing/**', route => route.fulfill({ json: [] }));
  await page.route('**/staff/', route => route.fulfill({ json: [{ staff_id: 'TECH-1', name: 'Test Technician', is_active: true }] }));
  await page.route('**/lookups/', route => route.fulfill({ json: { service_types: [{ value: 'installation', label: 'Installation' }] } }));
  await page.route('**/notifications/**', route => route.fulfill({ json: route.request().url().includes('count') ? { count: 0 } : [] }));
  await page.goto('/tests/fixtures/job-detail.html');
  await expect(page.getByRole('heading', { name: 'JOB-TEST', exact: true })).toBeVisible();
}

for (const width of [1440, 1024, 390, 320]) {
  test(`job detail fits ${width}px and retains ticket, serial, and history data`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await setup(page);
    await expect(page.locator('.job-detail-main-grid')).toContainText('Second Technician');
    await expect(page.locator('.job-scope-description')).toContainText('Install cameras at the entrance');
    await expect(page.locator('.job-items-section')).toContainText('SER-001');
    const profitability = page.getByRole('button', { name: 'Job Profitability', exact: true });
    await expect(page.getByRole('heading', { name: /Job Profitability/ })).toHaveCount(0);
    await profitability.click();
    await expect(profitability).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('heading', { name: /Job Profitability.*Cost Incomplete/ })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Visits by Test Technician' })).toContainText('1h 15m');
    await expect(page.getByRole('spinbutton', { name: 'Total travel (km)' })).toHaveValue('18');
    await page.getByRole('button', { name: 'Calculate Routed Distance' }).click();
    const travel = page.getByRole('table', { name: 'Routed travel estimates' });
    await expect(travel).toContainText('12.50 km / 20 min');
    await expect(travel).toContainText('Distance unavailable: missing GPS');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByRole('heading', { name: 'Ticket Details & Work Scope' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Ticket Details', exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`job-detail-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await expect(page.locator('#job-history')).toContainText('Initial site check');
    await page.getByRole('button', { name: 'Customer History', exact: true }).click();
    await expect(page.getByText('No previous service history for this customer')).toBeVisible();
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    await expect(page.getByText('No files uploaded')).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('edit, status update, and billing actions still open their forms', async ({ page }) => {
  await setup(page, 'complete');
  await page.getByRole('button', { name: 'Edit Job', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Edit Job', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Update Status', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Update Job Status' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Create Bill', exact: true }).click();
  const invoice = page.getByRole('dialog', { name: 'Create Invoice' });
  await expect(invoice.getByRole('heading', { name: 'Customer & invoice details' })).toBeVisible();
  await expect(invoice.getByRole('table', { name: 'Invoice line items' })).toContainText('Camera');
  await invoice.getByLabel('Service / other charges (Rs)').fill('125');
  await expect(invoice.getByRole('region', { name: 'Invoice summary' })).toContainText('Rs 625.00');
  await invoice.getByLabel(/Internal expense/).fill('50');
  await expect(invoice.getByRole('region', { name: 'Invoice summary' })).toContainText('Rs 625.00');
  const stock = { barcode: 'NVR', item_name: 'Recorder', selling_price: 900, current_quantity: 1 };
  await page.route('**/inventory/', route => route.fulfill({ json: [stock] }));
  await page.route('**/jobs/JOB-TEST/items', async route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON().items).toEqual(expect.arrayContaining([expect.objectContaining({ barcode: 'NVR', quantity_used: 1 })]));
      await page.route('**/jobs/JOB-TEST', request => request.fulfill({ json: { ...job, status: 'complete', inventory_used: [...job.inventory_used, { ...stock, quantity_used: 1, unit_selling_price: 900 }] } }));
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: { version: 'v1', items: job.inventory_used } });
  });
  await invoice.getByRole('button', { name: 'Add / Edit Items' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit Job Items' });
  await editor.getByPlaceholder(/Search item name/).fill('Recorder');
  await editor.getByRole('button', { name: /Recorder/ }).click();
  await editor.getByRole('button', { name: 'Add Item', exact: true }).click();
  await editor.getByRole('button', { name: 'Save Items' }).click();
  await expect(invoice.getByRole('table')).toContainText('Recorder');
  await expect(invoice.getByRole('region', { name: 'Invoice summary' })).toContainText('Rs 1,525.00');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Back to Jobs' }).click();
  await expect(page).toHaveURL(/\/jobs$/);
});

test('saved job invoice records partial and full payments', async ({ page }) => {
  await setup(page, 'complete');
  let bill = { billing_id: 'BILL-1', job_id: job.job_id, invoice_amount: 500, material_amount: 500, expense: 0, collected_amount: 0 };
  await page.route('**/billing/', route => route.fulfill({ json: bill }));
  await page.route('**/billing/BILL-1/payments', route => {
    const payment = route.request().postDataJSON();
    expect(payment.payment_mode).toBe('cash');
    expect(payment.payment_received_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    bill = { ...bill, collected_amount: bill.collected_amount + payment.amount, payment_mode: payment.payment_mode, payment_received_date: payment.payment_received_date };
    return route.fulfill({ json: bill });
  });
  await page.getByRole('button', { name: 'Create Bill', exact: true }).click();
  await page.getByRole('button', { name: 'Save invoice', exact: true }).click();
  const payment = page.getByRole('form', { name: 'Record payment' });
  await expect(page.getByText('Unpaid', { exact: true }).first()).toBeVisible();
  await payment.getByLabel('Payment received (Rs)').fill('200');
  await payment.getByLabel('Payment received date').fill('2026-01-01');
  await payment.getByRole('button', { name: 'Record Payment' }).click();
  await expect(page.getByText('Partially Paid', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'View Bill', exact: true }).click();
  const lockedInvoice = page.getByRole('dialog', { name: 'View Invoice' });
  await expect(lockedInvoice.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await expect(lockedInvoice.getByRole('button', { name: 'Add / Edit Items' })).toHaveCount(0);
  await lockedInvoice.getByRole('button', { name: 'Close bill editor' }).click();
  await expect(page.getByText(/Last recorded receipt date: 01-Jan-2026/)).toBeVisible();
  await expect(payment.getByLabel('Payment received (Rs)')).toHaveAttribute('max', '300');
  await payment.getByLabel('Payment received (Rs)').fill('300');
  await payment.getByRole('button', { name: 'Record Payment' }).click();
  await expect(page.getByText('Fully Paid', { exact: true }).first()).toBeVisible();
  await expect(payment).toHaveCount(0);
});
