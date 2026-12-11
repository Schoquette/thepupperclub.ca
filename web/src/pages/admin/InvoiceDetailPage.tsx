import React, { useState, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge, statusBadge } from '@/components/ui/Badge';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { PageLoader } from '@/components/ui/LoadingSpinner';
import { format } from 'date-fns';
import { Download, Send, Bell, CheckCircle, GripVertical, Pencil } from 'lucide-react';
import { todayPacific } from '@/lib/date';

// Safe formatter for date-only fields (due_date, service_date, billing_period_*).
// Slices to YYYY-MM-DD before parsing so timezone-qualified strings don't double-append.
const fmtDate = (s: string | null | undefined, pattern: string, fallback = '—'): string => {
  if (!s) return fallback;
  const d = new Date(String(s).slice(0, 10) + 'T00:00:00');
  return isNaN(d.getTime()) ? fallback : format(d, pattern);
};

type DiscountType = 'none' | 'percent' | 'fixed';

interface LineItem {
  _id: number;
  id?: number;
  description: string;
  quantity: number;
  unit_price: number;
  total?: number;
  gst_exempt?: boolean;
  service_date?: string;
  discount_type?: DiscountType;
  discount_value?: number;
}

/** Line total after discount (mirrors InvoiceLineItem::computeDiscountAmount server-side). */
function lineTotal(l: { quantity: number; unit_price: number; discount_type?: DiscountType; discount_value?: number }): number {
  const gross = (Number(l.quantity) || 0) * (Number(l.unit_price) || 0);
  const dv = Number(l.discount_value) || 0;
  const discount = l.discount_type === 'percent'
    ? gross * Math.min(Math.max(dv, 0), 100) / 100
    : l.discount_type === 'fixed'
      ? Math.min(Math.max(dv, 0), gross)
      : 0;
  return Math.round((gross - discount) * 100) / 100;
}

let _liCounter = 0;

const METHOD_LABELS: Record<string, string> = {
  credit_card: 'Credit Card',
  e_transfer: 'E-Transfer',
  cash: 'Cash',
};

export default function AdminInvoiceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [editing, setEditing] = useState(false);
  const [dueDate, setDueDate] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [billingMethod, setBillingMethod] = useState('');
  const [notes, setNotes] = useState('');
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const liDragIndex = useRef<number | null>(null);
  const liDragOverIndex = useRef<number | null>(null);
  const [liDragOverIdx, setLiDragOverIdx] = useState<number | null>(null);

  const handleLiDragStart = (i: number) => { liDragIndex.current = i; liDragOverIndex.current = i; };
  const handleLiDragOver = (e: React.DragEvent, i: number) => {
    e.preventDefault();
    liDragOverIndex.current = i;
    setLiDragOverIdx(i);
  };
  const handleLiDrop = (e: React.DragEvent, i: number) => {
    e.preventDefault();
    if (liDragIndex.current === null || liDragIndex.current === i) return;
    setLineItems(prev => {
      const next = [...prev];
      const [moved] = next.splice(liDragIndex.current!, 1);
      next.splice(i, 0, moved);
      return next;
    });
  };
  const handleLiDragEnd = () => { liDragIndex.current = null; liDragOverIndex.current = null; setLiDragOverIdx(null); };
  const [pdfLoading, setPdfLoading] = useState(false);
  const [applyCcSurcharge, setApplyCcSurcharge] = useState(false);
  const [ccSurchargeRate, setCcSurchargeRate] = useState(0.02);
  const [showDiscount, setShowDiscount] = useState(false);
  const [discountDesc, setDiscountDesc] = useState('Discount');
  const [discountAmount, setDiscountAmount] = useState('');

  // Message preview modal state
  const [messageModal, setMessageModal] = useState<'resend' | 'reminder' | null>(null);
  const [messageText, setMessageText] = useState('');

  // Mark Paid confirm modal state
  const [markPaidModal, setMarkPaidModal] = useState(false);
  const [notifyOnMarkPaid, setNotifyOnMarkPaid] = useState(true);
  const [markPaidDate, setMarkPaidDate] = useState(todayPacific());

  // Record Payment (partial payment) modal state
  const [paymentModal, setPaymentModal] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState(todayPacific());
  const [paymentMethod, setPaymentMethod] = useState('e_transfer');
  const [paymentNote, setPaymentNote] = useState('');
  const [notifyOnFullPayment, setNotifyOnFullPayment] = useState(true);

  // Inline paid-date edit (correcting an already-paid invoice)
  const [editingPaidDate, setEditingPaidDate] = useState(false);
  const [paidDateDraft, setPaidDateDraft] = useState('');

  // Success toast
  const [toast, setToast] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  const { data: invoice, isLoading } = useQuery({
    queryKey: ['admin-invoice', id],
    queryFn: () => api.get(`/admin/invoices/${id}`).then(r => r.data.data),
  });

  const { data: stripeProducts } = useQuery<any[]>({
    queryKey: ['stripe-products'],
    queryFn: () => api.get('/admin/stripe/products').then(r => r.data.data),
    staleTime: 5 * 60 * 1000,
    enabled: editing,
  });

  const startEditing = () => {
    if (!invoice) return;
    setDueDate(invoice.due_date ? invoice.due_date.substring(0, 10) : '');
    const dateSource = invoice.invoice_date ?? invoice.created_at;
    setInvoiceDate(dateSource ? dateSource.substring(0, 10) : '');
    setBillingMethod(invoice.billing_method || invoice.user?.client_profile?.billing_method || '');
    setNotes(invoice.notes ?? '');
    setApplyCcSurcharge(!!invoice.apply_cc_surcharge);
    setCcSurchargeRate(invoice.cc_surcharge_rate != null ? Number(invoice.cc_surcharge_rate) : 0.02);
    setLineItems((invoice.line_items ?? []).map((li: any) => ({
      _id: ++_liCounter,
      id: li.id,
      description: li.description,
      quantity: li.quantity,
      unit_price: Number(li.unit_price),
      gst_exempt: !!li.gst_exempt,
      discount_type: (li.discount_type ?? 'none') as DiscountType,
      discount_value: li.discount_value != null ? Number(li.discount_value) : 0,
      service_date: li.service_date ? li.service_date.substring(0, 10) : '',
    })));
    setEditing(true);
  };

  const buildDefaultMessage = (type: 'resend' | 'reminder') => {
    if (!invoice) return '';
    // After a partial payment, messages quote what's still owed.
    const owed = Number(invoice.amount_paid) > 0 ? invoice.balance_due : invoice.total;
    const total = `$${formatMoney(owed)}`;
    const period = invoice.billing_period_start && invoice.billing_period_end
      ? ` Service period: ${fmtDate(invoice.billing_period_start, 'MMMM d, yyyy')} - ${fmtDate(invoice.billing_period_end, 'MMMM d, yyyy')}.`
      : '';
    if (type === 'resend') {
      return `Invoice #${invoice.invoice_number} for ${total} is ready.${period}${invoice.due_date ? ` Payment is due by ${fmtDate(invoice.due_date, 'MMMM d, yyyy')}.` : ''}`;
    }
    return `Friendly reminder: your payment of ${total} (Invoice #${invoice.invoice_number}) is due${invoice.due_date ? ` on ${fmtDate(invoice.due_date, 'MMMM d, yyyy')}` : ' soon'}.${period} If you'd like to update your payment method, you can do so in your portal.`;
  };

  const openMessageModal = (type: 'resend' | 'reminder') => {
    setMessageText(buildDefaultMessage(type));
    setMessageModal(type);
  };

  // Error state for mutations
  const [mutError, setMutError] = useState('');

  const markPaid = useMutation({
    mutationFn: ({ notifyClient, paidAt }: { notifyClient: boolean; paidAt: string }) =>
      api.post(`/admin/invoices/${id}/mark-paid`, { notify_client: notifyClient, paid_at: paidAt }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setMarkPaidModal(false);
      showToast('Invoice marked as paid.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to mark as paid.'),
  });

  const recordPayment = useMutation({
    mutationFn: () => api.post(`/admin/invoices/${id}/payments`, {
      amount: Number(paymentAmount),
      paid_on: paymentDate,
      method: paymentMethod,
      note: paymentNote || null,
      notify_client: notifyOnFullPayment,
    }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      qc.invalidateQueries({ queryKey: ['admin-invoices'] });
      setPaymentModal(false);
      showToast(res.data?.data?.status === 'paid' ? 'Payment recorded. Invoice is now paid in full.' : 'Payment recorded.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to record payment.'),
  });

  const deletePayment = useMutation({
    mutationFn: (paymentId: number) => api.delete(`/admin/invoices/${id}/payments/${paymentId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      qc.invalidateQueries({ queryKey: ['admin-invoices'] });
      showToast('Payment removed.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to remove payment.'),
  });

  const updatePaidDate = useMutation({
    mutationFn: (paidAt: string) => api.patch(`/admin/invoices/${id}/paid-date`, { paid_at: paidAt }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setEditingPaidDate(false);
      showToast('Payment date updated.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to update payment date.'),
  });

  const sendInvoice = useMutation({
    mutationFn: () => api.post(`/admin/invoices/${id}/send`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      showToast('Invoice sent to client.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to send invoice.'),
  });

  const saveEdit = useMutation({
    mutationFn: () => api.patch(`/admin/invoices/${id}`, {
      due_date: dueDate || null,
      invoice_date: invoiceDate || null,
      billing_method: billingMethod || null,
      notes: notes || null,
      apply_cc_surcharge: applyCcSurcharge,
      cc_surcharge_rate: applyCcSurcharge ? ccSurchargeRate : null,
      line_items: lineItems,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setEditing(false);
      showToast('Changes saved.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to save changes.'),
  });

  const resendInvoice = useMutation({
    mutationFn: (message: string) => api.post(`/admin/invoices/${id}/resend`, { message }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setMessageModal(null);
      showToast('Invoice re-sent to client.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to re-send invoice.'),
  });

  const sendReminderMut = useMutation({
    mutationFn: (message: string) => api.post(`/admin/invoices/${id}/reminder`, { message }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setMessageModal(null);
      showToast('Payment reminder sent.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to send reminder.'),
  });

  const voidInvoice = useMutation({
    mutationFn: () => api.post(`/admin/invoices/${id}/void`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      showToast('Invoice voided.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to void invoice.'),
  });

  const approveInvoice = useMutation({
    mutationFn: () => api.post(`/admin/invoices/${id}/approve`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      showToast('Invoice approved. It will be sent automatically on the invoice date.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to approve invoice.'),
  });

  const applyDiscount = useMutation({
    mutationFn: () => api.post(`/admin/invoices/${id}/discount`, {
      description: discountDesc,
      amount: Number(discountAmount),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-invoice', id] });
      setShowDiscount(false);
      setDiscountDesc('Discount');
      setDiscountAmount('');
      showToast('Discount applied.');
    },
    onError: (e: any) => setMutError(e.response?.data?.message || 'Failed to apply discount.'),
  });

  const downloadPdf = async () => {
    setPdfLoading(true);
    try {
      const response = await api.get(`/admin/invoices/${id}/pdf`, { responseType: 'blob' });
      const blob = new Blob([response.data], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `invoice-${invoice?.invoice_number ?? id}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      alert('Failed to download PDF.');
    } finally {
      setPdfLoading(false);
    }
  };

  const addLineItem = () => setLineItems(prev => [...prev, { _id: ++_liCounter, description: '', quantity: 1, unit_price: 0, discount_type: 'none' as DiscountType, discount_value: 0 }]);
  const removeLineItem = (i: number) => setLineItems(prev => prev.filter((_, idx) => idx !== i));
  const updateLineItem = (i: number, field: keyof LineItem, value: string | number | boolean) => {
    setLineItems(prev => prev.map((item, idx) => idx === i ? { ...item, [field]: value } : item));
  };

  const editSubtotal = lineItems.reduce((sum, li) => sum + lineTotal(li), 0);
  const editTaxable  = lineItems.filter(li => !li.gst_exempt).reduce((sum, li) => sum + lineTotal(li), 0);
  const editGst      = Math.round(editTaxable * 0.05 * 100) / 100;

  if (isLoading) return <PageLoader />;
  if (!invoice) return <div className="text-center py-12 text-taupe">Invoice not found.</div>;

  const isVoid = invoice.status === 'void';
  const canEdit = ['draft', 'sent', 'approved'].includes(invoice.status);

  // Compute subtotal/GST with fallback for older invoices missing these values
  const displaySubtotal = Number(invoice.subtotal) || (invoice.line_items ?? []).reduce((s: number, li: any) => s + Number(li.total), 0);
  const displayGst = invoice.gst != null ? Number(invoice.gst) : Math.round(displaySubtotal * 0.05 * 100) / 100;

  const billingPeriodStr = invoice.billing_period_start && invoice.billing_period_end
    ? `${fmtDate(invoice.billing_period_start, 'MMMM d, yyyy')} - ${fmtDate(invoice.billing_period_end, 'MMMM d, yyyy')}`
    : null;

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      {/* Success toast */}
      {toast && (
        <div className="fixed top-4 right-4 z-50 flex items-center gap-2 bg-green-50 border border-green-200 text-green-800 px-4 py-3 rounded-xl shadow-lg text-sm font-medium animate-in fade-in slide-in-from-top-2">
          <CheckCircle className="w-4 h-4 text-green-600" />
          {toast}
        </div>
      )}

      {/* Mutation error */}
      {mutError && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2 text-sm text-red-700 flex items-center justify-between">
          <span>{mutError}</span>
          <button onClick={() => setMutError('')} className="text-red-400 hover:text-red-600 ml-3">&times;</button>
        </div>
      )}

      {/* Message preview modal (Re-Send / Reminder) */}
      <Modal
        open={!!messageModal}
        onClose={() => setMessageModal(null)}
        title={messageModal === 'resend' ? 'Re-Send Invoice' : 'Send Payment Reminder'}
      >
        <div className="space-y-4">
          <div>
            <div className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1">To</div>
            <div className="text-sm text-espresso font-medium">{invoice.user?.name} ({invoice.user?.email})</div>
          </div>
          <div>
            <div className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1">Invoice</div>
            <div className="text-sm text-espresso">{invoice.invoice_number} &middot; ${formatMoney(invoice.total)} CAD</div>
          </div>
          <div>
            <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Message</label>
            <textarea
              className="input w-full text-sm"
              rows={5}
              value={messageText}
              onChange={e => setMessageText(e.target.value)}
            />
            <p className="text-xs text-taupe mt-1">This message will be sent via chat and their preferred notification channels (app/email/SMS).</p>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-cream">
            <Button variant="outline" size="sm" onClick={() => setMessageModal(null)}>Cancel</Button>
            <Button
              size="sm"
              loading={messageModal === 'resend' ? resendInvoice.isPending : sendReminderMut.isPending}
              onClick={() => {
                if (messageModal === 'resend') {
                  resendInvoice.mutate(messageText);
                } else {
                  sendReminderMut.mutate(messageText);
                }
              }}
            >
              <Send className="w-3.5 h-3.5 mr-1" /> Send
            </Button>
          </div>
        </div>
      </Modal>

      {/* Record Payment (partial payment) modal */}
      <Modal open={paymentModal} onClose={() => setPaymentModal(false)} title="Record Payment">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            Balance due on {invoice.invoice_number}: <strong>${formatMoney(invoice.balance_due)}</strong>
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Amount ($)</label>
              <input type="number" step="0.01" min="0.01" max={invoice.balance_due} className="input"
                value={paymentAmount} onChange={e => setPaymentAmount(e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Date Received</label>
              <input type="date" className="input" value={paymentDate} onChange={e => setPaymentDate(e.target.value)} />
            </div>
          </div>
          <div>
            <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Method</label>
            <select className="input" value={paymentMethod} onChange={e => setPaymentMethod(e.target.value)}>
              <option value="e_transfer">E-Transfer</option>
              <option value="cash">Cash</option>
              <option value="cheque">Cheque</option>
              <option value="credit_card">Credit Card</option>
              <option value="other">Other</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Note (optional)</label>
            <input className="input" value={paymentNote} placeholder="e.g. first half via e-transfer"
              onChange={e => setPaymentNote(e.target.value)} />
          </div>
          {Number(paymentAmount) > 0 && Number(paymentAmount) >= Number(invoice.balance_due) - 0.004 && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={notifyOnFullPayment} onChange={e => setNotifyOnFullPayment(e.target.checked)} className="accent-espresso" />
              <span className="text-sm">This pays it off. Notify client (chat message + email receipt)</span>
            </label>
          )}
          {mutError && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{mutError}</p>}
          <div className="flex justify-end gap-2 pt-2 border-t border-cream">
            <Button variant="outline" size="sm" onClick={() => setPaymentModal(false)}>Cancel</Button>
            <Button
              size="sm"
              loading={recordPayment.isPending}
              disabled={!paymentDate || !(Number(paymentAmount) > 0) || Number(paymentAmount) > Number(invoice.balance_due) + 0.004}
              onClick={() => recordPayment.mutate()}
            >
              Record Payment
            </Button>
          </div>
        </div>
      </Modal>

      {/* Mark Paid confirm modal */}
      <Modal open={markPaidModal} onClose={() => setMarkPaidModal(false)} title="Mark Invoice as Paid">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            Mark {invoice.invoice_number} (${formatMoney(invoice.total)} CAD) as paid?
          </p>
          <div>
            <label className="text-xs font-semibold text-taupe uppercase tracking-wide mb-1 block">Date Paid</label>
            <input
              type="date"
              className="input"
              value={markPaidDate}
              onChange={e => setMarkPaidDate(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyOnMarkPaid}
              onChange={e => setNotifyOnMarkPaid(e.target.checked)}
              className="accent-espresso"
            />
            <span className="text-sm">Notify client (chat message + email receipt)</span>
          </label>
          <div className="flex justify-end gap-2 pt-2 border-t border-cream">
            <Button variant="outline" size="sm" onClick={() => setMarkPaidModal(false)}>Cancel</Button>
            <Button
              size="sm"
              loading={markPaid.isPending}
              disabled={!markPaidDate}
              onClick={() => markPaid.mutate({ notifyClient: notifyOnMarkPaid, paidAt: markPaidDate })}
            >
              Mark Paid
            </Button>
          </div>
        </div>
      </Modal>

      {/* Header bar — invoice number, badge, and action buttons all on one row */}
      <div className="flex items-center gap-3 flex-wrap">
        <button onClick={() => navigate(-1)} className="text-taupe hover:text-espresso text-lg">&larr;</button>
        <div>
          <div className="flex items-center gap-1.5 text-xs text-taupe mb-0.5">
            <a href="/admin/invoices" onClick={e => { e.preventDefault(); navigate('/admin/invoices'); }} className="hover:text-espresso hover:underline">Invoices</a>
            <span>/</span>
            <span className="text-espresso">{invoice.invoice_number}</span>
          </div>
          <div className="flex items-center gap-2">
            <h1 className="font-display text-xl text-espresso whitespace-nowrap">{invoice.invoice_number}</h1>
            <Badge variant={statusBadge(invoice.status)}>{invoice.status}</Badge>
          </div>
        </div>
        <div className="flex-1" />
        <div className="flex gap-2 flex-wrap">
          {canEdit && !editing && (
            <Button size="sm" variant="outline" onClick={startEditing}>Edit</Button>
          )}
          {invoice.status === 'draft' && !editing && (
            <>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => approveInvoice.mutate()}
                loading={approveInvoice.isPending}
              >
                Approve
              </Button>
              <Button
                size="sm"
                onClick={() => { if (confirm('Send this invoice to the client now?')) sendInvoice.mutate(); }}
                loading={sendInvoice.isPending}
              >
                <Send className="w-3.5 h-3.5 mr-1" /> Send Now
              </Button>
            </>
          )}
          {invoice.status === 'approved' && !editing && (
            <Button
              size="sm"
              onClick={() => { if (confirm('Send this invoice to the client now?')) sendInvoice.mutate(); }}
              loading={sendInvoice.isPending}
            >
              <Send className="w-3.5 h-3.5 mr-1" /> Send Now
            </Button>
          )}
          {['draft', 'approved', 'sent', 'overdue'].includes(invoice.status) && !editing && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setPaymentAmount(''); setPaymentDate(todayPacific()); setPaymentMethod('e_transfer');
                setPaymentNote(''); setNotifyOnFullPayment(true); setMutError(''); setPaymentModal(true);
              }}
            >
              Record Payment
            </Button>
          )}
          {['draft', 'approved', 'sent', 'overdue'].includes(invoice.status) && !editing && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => { setNotifyOnMarkPaid(true); setMarkPaidDate(todayPacific()); setMarkPaidModal(true); }}
              loading={markPaid.isPending}
            >
              Mark Paid
            </Button>
          )}
          {['sent', 'overdue'].includes(invoice.status) && (
            <>
              <Button size="sm" variant="outline" onClick={() => openMessageModal('resend')}>
                <Send className="w-3.5 h-3.5 mr-1" /> Re-Send
              </Button>
              <Button size="sm" variant="outline" onClick={() => openMessageModal('reminder')}>
                <Bell className="w-3.5 h-3.5 mr-1" /> Send Reminder
              </Button>
            </>
          )}
          {['draft', 'approved', 'sent', 'overdue'].includes(invoice.status) && (
            <Button
              size="sm"
              variant="outline"
              className="text-red-500 border-red-200 hover:bg-red-50"
              onClick={() => { if (confirm('Are you sure you want to void this invoice? This cannot be undone.')) voidInvoice.mutate(); }}
              loading={voidInvoice.isPending}
            >
              Void
            </Button>
          )}
          {!isVoid && (
            <Button size="sm" variant="outline" onClick={downloadPdf} loading={pdfLoading} disabled={pdfLoading}>
              <Download className="w-3.5 h-3.5 mr-1" /> {pdfLoading ? 'Downloading...' : 'PDF'}
            </Button>
          )}
        </div>
      </div>

      {/* Invoice card */}
      <Card className="relative overflow-hidden !p-0">
        {/* VOID watermark */}
        {isVoid && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
            <span
              className="text-[120px] font-black tracking-[0.2em] text-taupe/15 select-none"
              style={{ transform: 'rotate(-30deg)' }}
            >
              VOID
            </span>
          </div>
        )}

        {/* Branded header */}
        <div className="bg-cream px-8 py-5 flex items-center justify-between">
          <img src="/logo.png" alt="The Pupper Club" className="h-12" />
          <div className="text-right text-espresso/70 text-xs leading-relaxed">
            <div className="font-display text-sm text-espresso tracking-wide">INVOICE</div>
            <div>{invoice.invoice_number}</div>
            {editing ? (
              <Input
                label=""
                type="date"
                value={invoiceDate}
                onChange={e => setInvoiceDate(e.target.value)}
                className="text-right"
              />
            ) : (
              <div>{fmtDate(invoice.invoice_date ?? invoice.created_at, 'MMMM d, yyyy')}</div>
            )}
          </div>
        </div>

        {/* Gold accent line */}
        <div className="h-1 bg-gold" />

        <div className={`p-8 ${isVoid ? 'opacity-50' : ''}`}>
          {/* From / Bill To */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 sm:gap-8 mb-8">
            <div>
              <div className="text-[11px] font-semibold text-gold uppercase tracking-widest mb-2">From</div>
              <div className="text-sm text-espresso font-semibold">The Pupper Club</div>
              <div className="text-sm text-taupe">Sophie Choquette</div>
              <div className="text-sm text-taupe">Port Moody, BC</div>
              <div className="text-sm text-taupe">sophie@thepupperclub.ca</div>
            </div>
            <div>
              <div className="text-[11px] font-semibold text-gold uppercase tracking-widest mb-2">Bill To</div>
              <div className="text-sm text-espresso font-semibold">{invoice.user?.name}</div>
              <div className="text-sm text-taupe">{invoice.user?.email}</div>
              {invoice.user?.client_profile?.address && (
                <>
                  <div className="text-sm text-taupe">{invoice.user.client_profile.address}</div>
                  <div className="text-sm text-taupe">
                    {[invoice.user.client_profile.city, invoice.user.client_profile.province, invoice.user.client_profile.postal_code].filter(Boolean).join(', ')}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Due date & billing period */}
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 mb-6 pb-4 border-b border-cream">
            <div>
              {billingPeriodStr && (
                <div className="text-sm text-espresso">
                  <span className="text-taupe">Service period:</span> {billingPeriodStr}
                </div>
              )}
            </div>
            <div className="text-right">
              {editing ? (
                <div className="flex flex-col gap-2 items-end">
                  <Input
                    label="Due date"
                    type="date"
                    value={dueDate}
                    onChange={e => setDueDate(e.target.value)}
                  />
                  <div className="flex flex-col gap-1">
                    <label className="label text-right">Payment type</label>
                    <select
                      className="input text-sm"
                      value={billingMethod}
                      onChange={e => setBillingMethod(e.target.value)}
                    >
                      <option value="">— select —</option>
                      <option value="credit_card">Credit Card</option>
                      <option value="e_transfer">E-Transfer</option>
                      <option value="cash">Cash</option>
                    </select>
                  </div>
                </div>
              ) : (
                <>
                  {invoice.due_date && (
                    <div className="text-sm text-espresso">
                      <span className="text-taupe">Due:</span> {fmtDate(invoice.due_date, 'MMMM d, yyyy')}
                    </div>
                  )}
                  {invoice.paid_at && (
                    editingPaidDate ? (
                      <div className="flex items-center gap-1.5 mt-1">
                        <input
                          type="date"
                          className="border border-taupe/30 rounded px-2 py-0.5 text-sm"
                          value={paidDateDraft}
                          onChange={e => setPaidDateDraft(e.target.value)}
                        />
                        <button
                          className="text-xs text-gold hover:text-espresso font-medium"
                          onClick={() => paidDateDraft && updatePaidDate.mutate(paidDateDraft)}
                        >
                          Save
                        </button>
                        <button className="text-xs text-taupe hover:text-espresso" onClick={() => setEditingPaidDate(false)}>cancel</button>
                      </div>
                    ) : (
                      <button
                        className="text-green-600 text-sm font-semibold mt-1 inline-flex items-center gap-1 hover:text-espresso transition-colors"
                        onClick={() => { setPaidDateDraft(format(new Date(invoice.paid_at), 'yyyy-MM-dd')); setEditingPaidDate(true); }}
                      >
                        Paid {format(new Date(invoice.paid_at), 'MMMM d, yyyy')}
                        <Pencil className="w-3 h-3 text-taupe" />
                      </button>
                    )
                  )}
                </>
              )}
            </div>
          </div>

          {/* Line items */}
          {editing ? (
            <div className="space-y-3 mb-6">
              {/* Stripe quick-add */}
              {stripeProducts && stripeProducts.length > 0 && (
                <div className="mb-3">
                  <div className="text-xs font-semibold text-taupe uppercase tracking-wide mb-2">Quick add from Stripe</div>
                  <div className="flex flex-wrap gap-2">
                    {stripeProducts.map((product: any) =>
                      product.prices?.map((price: any) => (
                        <button
                          key={price.id}
                          type="button"
                          onClick={() => {
                            const label = price.nickname ? `${product.name} — ${price.nickname}` : product.name;
                            setLineItems(prev => [...prev, { _id: ++_liCounter, description: label, quantity: 1, unit_price: price.amount ?? 0, discount_type: 'none' as DiscountType, discount_value: 0 }]);
                          }}
                          className="inline-flex items-center gap-1.5 bg-cream hover:bg-gold/10 border border-taupe/30 hover:border-gold/50 text-espresso text-xs px-3 py-1.5 rounded-full transition-colors"
                        >
                          <span className="font-medium">{product.name}</span>
                          {price.amount !== null && (
                            <span className="text-gold font-semibold ml-0.5">
                              ${formatMoney(price.amount)}{price.interval ? `/${price.interval}` : ''}
                            </span>
                          )}
                        </button>
                      ))
                    )}
                  </div>
                  <div className="border-t border-cream mt-3" />
                </div>
              )}

              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-taupe uppercase tracking-wide">Line Items</div>
                {lineItems.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setLineItems(prev => [...prev].sort((a, b) => {
                      if (a.service_date !== b.service_date) {
                        if (!a.service_date) return 1;
                        if (!b.service_date) return -1;
                        return a.service_date < b.service_date ? -1 : 1;
                      }
                      return (b.unit_price || 0) - (a.unit_price || 0);
                    }))}
                    className="text-xs text-taupe hover:text-espresso hover:underline"
                  >
                    Sort by date
                  </button>
                )}
              </div>
              {lineItems.map((item, i) => (
                <div
                  key={item._id}
                  className={`space-y-1 rounded-lg transition-colors ${liDragOverIdx === i && liDragIndex.current !== i ? 'ring-2 ring-gold/50 bg-gold/5' : ''}`}
                  onDragOver={e => handleLiDragOver(e, i)}
                  onDrop={e => handleLiDrop(e, i)}
                >
                  <div className="grid grid-cols-[16px_1fr_50px_80px_110px_28px] sm:grid-cols-[16px_1fr_60px_90px_120px_28px] gap-2 items-center">
                    <span
                      draggable
                      onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); handleLiDragStart(i); }}
                      onDragEnd={handleLiDragEnd}
                      className="flex items-center cursor-grab active:cursor-grabbing"
                    >
                      <GripVertical className="w-4 h-4 text-taupe flex-shrink-0" />
                    </span>
                    <input
                      className="input text-sm"
                      placeholder="Description"
                      value={item.description}
                      onChange={e => updateLineItem(i, 'description', e.target.value)}
                    />
                    <input
                      className="input text-sm text-center"
                      type="number"
                      min="0.01"
                      step="0.01"
                      placeholder="Qty"
                      value={item.quantity}
                      onChange={e => updateLineItem(i, 'quantity', Number(e.target.value))}
                    />
                    <input
                      className="input text-sm text-right"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="Price"
                      value={item.unit_price}
                      onChange={e => updateLineItem(i, 'unit_price', Number(e.target.value))}
                    />
                    <input
                      className="input text-sm"
                      type="date"
                      value={item.service_date ?? ''}
                      onChange={e => updateLineItem(i, 'service_date', e.target.value)}
                    />
                    <button onClick={() => removeLineItem(i)} className="text-red-400 hover:text-red-600 text-lg leading-none">&times;</button>
                  </div>
                  <div className="flex items-center gap-3 flex-wrap pl-0.5">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!!item.gst_exempt}
                        onChange={e => updateLineItem(i, 'gst_exempt', e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-taupe text-gold focus:ring-gold"
                      />
                      <span className="text-xs text-taupe">Exclude GST</span>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <select
                        className="text-xs border border-taupe rounded px-1.5 py-1 text-espresso bg-white"
                        value={item.discount_type ?? 'none'}
                        onChange={e => updateLineItem(i, 'discount_type', e.target.value)}
                      >
                        <option value="none">No discount</option>
                        <option value="percent">% off</option>
                        <option value="fixed">$ off</option>
                      </select>
                      {item.discount_type && item.discount_type !== 'none' && (
                        <>
                          <input
                            type="number" step="0.01" min="0"
                            className="text-xs border border-taupe rounded px-1.5 py-1 w-16 text-espresso"
                            placeholder={item.discount_type === 'percent' ? '%' : '$'}
                            value={item.discount_value ?? 0}
                            onChange={e => updateLineItem(i, 'discount_value', Number(e.target.value))}
                          />
                          <span className="text-xs text-taupe">→ ${formatMoney(lineTotal(item))}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
              <button onClick={addLineItem} className="text-sm text-gold hover:text-espresso font-medium">+ Add line item</button>
              <div className="text-right text-sm font-semibold text-espresso mt-2">
                Subtotal: ${formatMoney(editSubtotal)} + GST ${formatMoney(editGst)} = ${formatMoney(editSubtotal + editGst)}
              </div>
              <label className="flex items-center gap-3 cursor-pointer pt-2">
                <input
                  type="checkbox"
                  checked={applyCcSurcharge}
                  onChange={e => setApplyCcSurcharge(e.target.checked)}
                  className="h-4 w-4 rounded border-taupe text-gold focus:ring-gold"
                />
                <span className="text-sm text-espresso font-medium">Apply credit card surcharge</span>
              </label>
              {applyCcSurcharge && (
                <div className="flex gap-2 ml-7">
                  {[{ value: 0.02, label: '2%' }, { value: 0.035, label: '3.5%' }].map(r => (
                    <button
                      key={r.value}
                      type="button"
                      onClick={() => setCcSurchargeRate(r.value)}
                      className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
                        ccSurchargeRate === r.value
                          ? 'bg-gold text-white border-gold'
                          : 'border-taupe text-taupe hover:border-gold/60'
                      }`}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                className="input w-full text-sm"
                rows={2}
                placeholder="Notes (optional)"
                value={notes}
                onChange={e => setNotes(e.target.value)}
              />
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
                <Button size="sm" loading={saveEdit.isPending} onClick={() => saveEdit.mutate()}>Save Changes</Button>
              </div>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto mb-6">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-cream text-espresso">
                    <th className="py-2.5 px-3 text-left text-xs font-semibold uppercase tracking-wider">Description</th>
                    <th className="py-2.5 px-3 text-left text-xs font-semibold uppercase tracking-wider">Date</th>
                    <th className="py-2.5 px-3 text-center text-xs font-semibold uppercase tracking-wider w-16">Qty</th>
                    <th className="py-2.5 px-3 text-right text-xs font-semibold uppercase tracking-wider w-24">Unit Price</th>
                    <th className="py-2.5 px-3 text-right text-xs font-semibold uppercase tracking-wider w-24">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {invoice.line_items?.map((item: any, idx: number) => (
                    <tr key={item.id} className={`border-b border-cream ${idx % 2 === 1 ? 'bg-cream/30' : ''}`}>
                      <td className="py-2.5 px-3 text-espresso">
                        {item.description}
                        {item.gst_exempt && <span className="ml-2 text-xs text-taupe border border-taupe/40 rounded px-1 py-0.5">No GST</span>}
                        {item.discount_type && item.discount_type !== 'none' && Number(item.discount_value) > 0 && (
                          <span className="ml-2 text-xs text-gold border border-gold/40 rounded px-1 py-0.5">
                            {item.discount_type === 'percent' ? `${Number(item.discount_value)}% off` : `$${formatMoney(item.discount_value)} off`}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-taupe">{fmtDate(item.service_date, 'MMM d, yyyy')}</td>
                      <td className="py-2.5 px-3 text-center text-taupe">{Number(item.quantity)}</td>
                      <td className="py-2.5 px-3 text-right text-taupe">${formatMoney(item.unit_price)}</td>
                      <td className="py-2.5 px-3 text-right font-medium text-espresso">${formatMoney(item.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>

              {/* Totals */}
              <div className="ml-auto w-full sm:w-72 space-y-2 text-sm">
                {[
                  { label: 'Subtotal', value: displaySubtotal },
                  displayGst > 0 && { label: 'GST (5%)', value: displayGst },
                  Number(invoice.credit_card_surcharge) > 0 && { label: `CC Surcharge (${Math.round(Number(invoice.cc_surcharge_rate ?? 0.02) * 1000) / 10}%)`, value: invoice.credit_card_surcharge },
                  Number(invoice.tip) > 0 && { label: 'Tip', value: invoice.tip },
                ].filter(Boolean).map((row: any) => (
                  <div key={row.label} className="flex justify-between py-0.5">
                    <span className="text-taupe">{row.label}</span>
                    <span className="text-espresso">${formatMoney(row.value)}</span>
                  </div>
                ))}
                <div className={`flex justify-between pt-3 mt-1 border-t-2 border-gold font-bold text-base ${isVoid ? 'line-through text-taupe' : 'text-espresso'}`}>
                  <span>Total (CAD)</span>
                  <span>${formatMoney(invoice.total)}</span>
                </div>
                {Number(invoice.amount_paid) > 0 && invoice.status !== 'paid' && (
                  <>
                    <div className="flex justify-between py-0.5">
                      <span className="text-taupe">Payments received</span>
                      <span className="text-espresso">−${formatMoney(invoice.amount_paid)}</span>
                    </div>
                    <div className="flex justify-between font-bold text-espresso">
                      <span>Balance due</span>
                      <span>${formatMoney(invoice.balance_due)}</span>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {/* Sections below the main content — outside the opacity wrapper */}
        {!editing && (
          <div className="px-8 pb-8">
            {/* Discount — only on editable invoices */}
            {canEdit && !isVoid && (
              <div className="mb-4">
                {showDiscount ? (
                  <div className="p-3 bg-cream/50 rounded-lg border border-cream space-y-3 sm:space-y-0 sm:flex sm:items-end sm:gap-2">
                    <div className="flex-1">
                      <label className="text-xs font-medium text-taupe">Description</label>
                      <input className="input text-sm w-full" value={discountDesc} onChange={e => setDiscountDesc(e.target.value)} />
                    </div>
                    <div className="sm:w-28">
                      <label className="text-xs font-medium text-taupe">Amount ($)</label>
                      <input className="input text-sm w-full" type="number" step="0.01" min="0.01" value={discountAmount} onChange={e => setDiscountAmount(e.target.value)} />
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => applyDiscount.mutate()} loading={applyDiscount.isPending} disabled={!discountAmount || Number(discountAmount) <= 0}>Apply</Button>
                      <Button size="sm" variant="outline" onClick={() => setShowDiscount(false)}>Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <button onClick={() => setShowDiscount(true)} className="text-sm text-gold hover:text-espresso font-medium">+ Apply Discount</button>
                )}
              </div>
            )}

            {/* Recorded payments */}
            {(invoice.payments?.length ?? 0) > 0 && (
              <div className="mb-4 p-4 bg-cream/50 rounded-lg border border-cream text-sm">
                <div className="text-xs font-semibold text-taupe uppercase tracking-wide mb-2">Payments received</div>
                <div className="space-y-1.5">
                  {invoice.payments.map((p: any) => (
                    <div key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-espresso">
                        {fmtDate(p.paid_on, 'MMM d, yyyy')}
                        {p.method && <span className="text-taupe"> · {({ e_transfer: 'E-Transfer', cash: 'Cash', cheque: 'Cheque', credit_card: 'Credit Card', other: 'Other' } as Record<string, string>)[p.method] ?? p.method}</span>}
                        {p.note && <span className="text-taupe"> · {p.note}</span>}
                      </span>
                      <span className="flex items-center gap-3">
                        <span className="font-medium text-espresso">${formatMoney(p.amount)}</span>
                        {invoice.status !== 'paid' && (
                          <button
                            className="text-xs text-red-500 hover:text-red-700"
                            onClick={() => { if (confirm('Remove this payment?')) deletePayment.mutate(p.id); }}
                          >
                            Remove
                          </button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Payment terms — fall back to client profile billing method */}
            {(() => {
              const method = invoice.billing_method || invoice.user?.client_profile?.billing_method;
              if (!method || isVoid) return null;
              return (
                <div className="p-4 bg-cream/50 rounded-lg border border-cream text-sm mb-4">
                  <div className="font-semibold text-espresso mb-1">
                    Payment Terms &mdash; {METHOD_LABELS[method] ?? method}
                  </div>
                  {method === 'credit_card' && (
                    <p className="text-taupe text-xs">Charged to card on file when the invoice is sent. A {Math.round(Number(invoice.cc_surcharge_rate ?? 0.02) * 1000) / 10}% credit card surcharge is applied.</p>
                  )}
                  {method === 'e_transfer' && (
                    <p className="text-taupe text-xs">Please send your e-Transfer to sophie@thepupperclub.ca before the due date.</p>
                  )}
{method === 'cash' && (
                    <p className="text-taupe text-xs">Cash or cheque can be left at the service address on the first visit of the service period.</p>
                  )}
                </div>
              );
            })()}

            {/* Billing period / Notes */}
            {!isVoid && (billingPeriodStr || invoice.notes) && (
              <div className="text-xs text-taupe italic border-t border-cream pt-3 space-y-1">
                {billingPeriodStr && <p>{billingPeriodStr}</p>}
                {invoice.notes && <p>{invoice.notes}</p>}
              </div>
            )}

            {/* Footer */}
            {!isVoid && (
              <div className="text-center text-xs text-taupe/60 mt-6 pt-4 border-t border-cream">
                Thank you for choosing The Pupper Club! &middot; sophie@thepupperclub.ca &middot; Port Moody, BC
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
