import { useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import api from '@/lib/api';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { formatMoney } from '@/lib/money';
import { format } from 'date-fns';

type Period = 'month' | 'year';
type Basis = 'cash' | 'accrual';

/** "$1,234.56", or "($1,234.56)" for negatives, accounting-style. */
const money = (n: number) => (n < 0 ? `($${formatMoney(Math.abs(n))})` : `$${formatMoney(n)}`);

function Row({ label, value, bold, indent, negative }: { label: string; value: number; bold?: boolean; indent?: boolean; negative?: boolean }) {
  return (
    <div className={`flex justify-between py-1 text-sm ${bold ? 'font-semibold border-t border-espresso/40 mt-1 pt-2' : 'border-b border-cream'}`}>
      <span className={indent ? 'pl-3' : ''}>{label}</span>
      <span className={negative ?? value < 0 ? 'text-red-600' : ''}>{money(value)}</span>
    </div>
  );
}

export function FinancialStatementModal({ open, onClose, initialMonth }: { open: boolean; onClose: () => void; initialMonth?: string }) {
  const now = new Date();
  const [period, setPeriod] = useState<Period>('month');
  const [month, setMonth] = useState(initialMonth || format(now, 'yyyy-MM'));
  const [year, setYear] = useState(String(now.getFullYear()));
  const [basis, setBasis] = useState<Basis>('cash');
  const [downloading, setDownloading] = useState<'pdf' | 'csv' | null>(null);
  const [error, setError] = useState('');

  const params = { period, basis, ...(period === 'month' ? { month } : { year }) };
  const valid = period === 'month' ? /^\d{4}-\d{2}$/.test(month) : /^\d{4}$/.test(year);

  const { data: s, isFetching } = useQuery({
    queryKey: ['financial-statement', params],
    queryFn: () => api.get('/admin/accounting/statement', { params }).then(r => r.data.data),
    enabled: open && valid,
    placeholderData: keepPreviousData,
  });

  const download = async (fmt: 'pdf' | 'csv') => {
    setDownloading(fmt); setError('');
    try {
      const response = await api.get('/admin/accounting/statement', { params: { ...params, format: fmt }, responseType: 'blob' });
      const url = window.URL.createObjectURL(response.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `financial_statement_${period === 'month' ? month : year}.${fmt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch {
      setError('Download failed. Please try again.');
    } finally {
      setDownloading(null);
    }
  };

  const years = Array.from({ length: 6 }, (_, i) => String(now.getFullYear() - i));
  const selectCls = 'text-sm border border-taupe/50 rounded-lg px-3 py-2 bg-white text-espresso focus:ring-1 focus:ring-gold';

  return (
    <Modal open={open} onClose={onClose} title="Financial Statement" size="lg">
      <div className="space-y-5">
        <div className="flex flex-wrap items-end gap-3">
          <div className="inline-flex rounded-lg border border-taupe/50 overflow-hidden">
            {(['month', 'year'] as Period[]).map(p => (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                className={`px-4 py-2 text-sm ${period === p ? 'bg-espresso text-white' : 'bg-white text-espresso hover:bg-cream'}`}
              >
                {p === 'month' ? 'Monthly' : 'Yearly'}
              </button>
            ))}
          </div>
          {period === 'month' ? (
            <input type="month" value={month} onChange={e => setMonth(e.target.value)} className={selectCls} />
          ) : (
            <select value={year} onChange={e => setYear(e.target.value)} className={selectCls}>
              {years.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          )}
          <select value={basis} onChange={e => setBasis(e.target.value as Basis)} className={selectCls}>
            <option value="cash">Cash basis (payments received)</option>
            <option value="accrual">Accrual basis (invoiced)</option>
          </select>
        </div>

        {!s ? (
          <p className="text-sm text-taupe">{isFetching ? 'Loading…' : 'Choose a period.'}</p>
        ) : (
          <div className={`space-y-4 text-espresso transition-opacity ${isFetching ? 'opacity-60' : ''}`}>
            <div className="grid grid-cols-3 gap-2">
              {[
                ['Income', s.income.total],
                ['Expenses', s.expenses.total],
                ['Net income', s.net_income],
              ].map(([label, v]) => (
                <div key={label as string} className="bg-cream rounded-lg px-3 py-2">
                  <div className="text-[11px] uppercase tracking-wide text-taupe">{label}</div>
                  <div className={`text-lg font-bold ${(v as number) < 0 ? 'text-red-600' : ''}`}>{money(v as number)}</div>
                </div>
              ))}
            </div>

            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-gold mb-1">Income</div>
              <Row label="Service revenue" value={s.income.services} indent />
              {s.income.surcharge !== 0 && <Row label="Credit card surcharges" value={s.income.surcharge} indent />}
              {s.income.tips !== 0 && <Row label="Tips" value={s.income.tips} indent />}
              <Row label="Total income" value={s.income.total} bold />
            </div>

            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-gold mb-1">Expenses <span className="normal-case text-taupe font-normal">(excluding GST)</span></div>
              {Object.entries(s.expenses.by_category as Record<string, number>).map(([cat, amt]) => (
                <Row key={cat} label={cat} value={amt} indent />
              ))}
              {Object.keys(s.expenses.by_category).length === 0 && <p className="text-sm text-taupe pl-3 py-1">No expenses logged</p>}
              <Row label="Total expenses" value={s.expenses.total} bold />
            </div>

            <div className="flex justify-between border-y-2 border-espresso py-2 font-bold">
              <span>Net income</span>
              <span className={s.net_income < 0 ? 'text-red-600' : ''}>{money(s.net_income)}</span>
            </div>

            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-gold mb-1">GST</div>
              <Row label="GST collected on invoices" value={s.gst.collected} indent />
              <Row label="Less: GST paid on expenses" value={-s.gst.paid} indent negative={false} />
              <Row label={s.gst.net < 0 ? 'Net GST refund' : 'Net GST owing'} value={Math.abs(s.gst.net)} bold />
            </div>

            {s.monthly?.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase text-taupe">
                      <th className="py-1">Month</th><th className="py-1 text-right">Income</th><th className="py-1 text-right">Expenses</th><th className="py-1 text-right">Net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.monthly.map((r: any) => (
                      <tr key={r.month} className="border-b border-cream">
                        <td className="py-1">{r.month}</td>
                        <td className="py-1 text-right">{money(r.income)}</td>
                        <td className="py-1 text-right">{money(r.expenses)}</td>
                        <td className={`py-1 text-right ${r.net < 0 ? 'text-red-600' : ''}`}>{money(r.net)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {s.undated_expenses > 0 && (
              <p className="text-xs text-taupe bg-cream rounded-lg px-3 py-2">
                {s.undated_expenses} logged expense{s.undated_expenses === 1 ? ' has' : 's have'} no date, so {s.undated_expenses === 1 ? "it isn't" : "they aren't"} in any statement. Add a date from the expense list to include {s.undated_expenses === 1 ? 'it' : 'them'}.
              </p>
            )}
            <p className="text-xs text-taupe">
              {basis === 'cash'
                ? 'Income is counted when payment was received, including partial payments. '
                : 'Income is counted on the invoice date for sent, overdue and paid invoices. '}
              GST is shown separately, not as income or expense. The CSV lists every transaction, and so does the monthly PDF.
            </p>
          </div>
        )}

        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button variant="outline" disabled={!valid} loading={downloading === 'csv'} onClick={() => download('csv')}>Download CSV</Button>
          <Button disabled={!valid} loading={downloading === 'pdf'} onClick={() => download('pdf')}>Download PDF</Button>
        </div>
      </div>
    </Modal>
  );
}
