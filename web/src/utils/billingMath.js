export function calculateBillingProfit(billing = {}) {
  const invoice = Number(billing.invoice_amount || 0);
  const expense = Number(billing.expense || 0);
  const material = Number(billing.material_amount || 0);
  const profit = invoice - expense - material;
  const percentage = invoice > 0 ? (profit / invoice) * 100 : 0;
  return { profit, percentage };
}
export function paymentStatus(bill) {
  if (!bill) return 'Not Billed';
  const invoice = Number(bill.invoice_amount || 0);
  const paid = Number(bill.collected_amount || 0);
  if (invoice <= 0) return paid > 0 ? 'Unbilled Collection' : 'No Payment Due';
  if (paid >= invoice) return 'Fully Paid';
  return paid > 0 ? 'Partially Paid' : 'Unpaid';
}
