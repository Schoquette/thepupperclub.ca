<?php

namespace App\Services;

use App\Models\Expense;
use App\Models\Invoice;
use App\Models\InvoicePayment;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Schema;

/**
 * Income statement (profit & loss) for a month or a year, built from
 * invoices/payments logged in the platform and the expense log.
 *
 * Basis:
 *  - cash    (default): income counts when money is received -- each recorded
 *            partial payment on its paid_on date, plus whatever remained when
 *            the invoice was marked paid, on paid_at. Matches the dashboard's
 *            "collected" figure.
 *  - accrual: income counts on the invoice date for every sent/overdue/paid
 *            invoice, whether or not it has been paid yet.
 *
 * GST is kept out of income and expenses (it's collected for / reclaimable
 * from the CRA, not revenue or cost) and summarised separately. Each payment
 * is split across subtotal / surcharge / tip / GST in proportion to the
 * invoice's own breakdown, so partial payments are attributed correctly.
 */
class FinancialStatementService
{
    public function build(string $period, string $value, string $basis = 'cash'): array
    {
        if ($period === 'year') {
            $start = Carbon::create((int) $value, 1, 1)->startOfDay();
            $end = $start->copy()->endOfYear();
            $label = (string) $start->year;
        } else {
            $start = Carbon::parse($value . '-01')->startOfMonth();
            $end = $start->copy()->endOfMonth();
            $label = $start->format('F Y');
        }

        $incomeEvents = $basis === 'accrual'
            ? $this->accrualIncome($start, $end)
            : $this->cashIncome($start, $end);
        $expenses = $this->expenses($start, $end);

        $income = [
            'services'  => $this->sum($incomeEvents, 'services'),
            'surcharge' => $this->sum($incomeEvents, 'surcharge'),
            'tips'      => $this->sum($incomeEvents, 'tip'),
        ];
        $income['total'] = round(array_sum($income), 2);

        $byCategory = [];
        foreach ($expenses as $e) {
            $byCategory[$e['category']] = ($byCategory[$e['category']] ?? 0) + $e['amount'];
        }
        arsort($byCategory);
        $byCategory = array_map(fn ($v) => round($v, 2), $byCategory);
        $totalExpenses = round(array_sum($byCategory), 2);

        $gstCollected = $this->sum($incomeEvents, 'gst');
        $gstPaid = $this->sum($expenses, 'gst');

        $monthly = [];
        if ($period === 'year') {
            for ($m = 1; $m <= 12; $m++) {
                $key = sprintf('%d-%02d', $start->year, $m);
                $in = round(collect($incomeEvents)->filter(fn ($e) => str_starts_with($e['date'], $key))
                    ->sum(fn ($e) => $e['services'] + $e['surcharge'] + $e['tip']), 2);
                $out = round(collect($expenses)->filter(fn ($e) => str_starts_with($e['date'], $key))->sum('amount'), 2);
                $monthly[] = [
                    'month'    => Carbon::create($start->year, $m, 1)->format('M'),
                    'income'   => $in,
                    'expenses' => $out,
                    'net'      => round($in - $out, 2),
                ];
            }
        }

        // Expenses with no date can't be placed in any period -- surface the
        // count so the statement doesn't silently under-report.
        $undated = Schema::hasTable('expenses') ? Expense::whereNull('expense_date')->count() : 0;

        return [
            'period'         => $period,
            'label'          => $label,
            'basis'          => $basis,
            'start'          => $start->toDateString(),
            'end'            => $end->toDateString(),
            'income'         => $income,
            'expenses'       => ['by_category' => $byCategory, 'total' => $totalExpenses],
            'net_income'     => round($income['total'] - $totalExpenses, 2),
            'gst'            => [
                'collected' => $gstCollected,
                'paid'      => $gstPaid,
                'net'       => round($gstCollected - $gstPaid, 2),
            ],
            'monthly'        => $monthly,
            'income_detail'  => array_values($incomeEvents),
            'expense_detail' => array_values($expenses),
            'undated_expenses' => $undated,
        ];
    }

    private function sum(array $rows, string $key): float
    {
        return round(array_sum(array_column($rows, $key)), 2);
    }

    /** Splits an amount received against an invoice into its components. */
    private function split(Invoice $inv, float $amount, string $date, string $note): array
    {
        $total = (float) $inv->total;
        $ratio = $total > 0 ? $amount / $total : 0;
        $gst = round((float) $inv->gst * $ratio, 2);
        $surcharge = round((float) ($inv->credit_card_surcharge ?? 0) * $ratio, 2);
        $tip = round((float) ($inv->tip ?? 0) * $ratio, 2);

        return [
            'date'      => $date,
            'invoice'   => $inv->invoice_number,
            'client'    => $inv->user?->name ?? '—',
            'note'      => $note,
            'amount'    => round($amount, 2),
            // Services takes the rounding remainder so the parts sum exactly.
            'services'  => round($amount - $gst - $surcharge - $tip, 2),
            'surcharge' => $surcharge,
            'tip'       => $tip,
            'gst'       => $gst,
        ];
    }

    private function cashIncome(Carbon $start, Carbon $end): array
    {
        $events = [];
        $hasPayments = Schema::hasTable('invoice_payments');

        if ($hasPayments) {
            $payments = InvoicePayment::with('invoice.user')
                ->whereBetween('paid_on', [$start->toDateString(), $end->toDateString()])
                ->get();
            foreach ($payments as $p) {
                if (!$p->invoice || $p->invoice->status === 'void') {
                    continue;
                }
                $events[] = $this->split($p->invoice, (float) $p->amount, $p->paid_on->toDateString(), 'Partial payment');
            }
        }

        // Invoices marked paid in the period: count whatever wasn't already
        // covered by recorded payments (the whole invoice, usually).
        $paid = Invoice::with('user')
            ->where('status', 'paid')
            ->whereBetween('paid_at', [$start, $end])
            ->when($hasPayments, fn ($q) => $q->withSum('payments as payments_sum', 'amount'))
            ->get();
        foreach ($paid as $inv) {
            $remaining = round((float) $inv->total - (float) ($inv->payments_sum ?? 0), 2);
            if ($remaining > 0.004) {
                $events[] = $this->split($inv, $remaining, $inv->paid_at->toDateString(), ($inv->payments_sum ?? 0) > 0 ? 'Final payment' : 'Paid');
            }
        }

        usort($events, fn ($a, $b) => [$a['date'], $a['invoice']] <=> [$b['date'], $b['invoice']]);

        return $events;
    }

    private function accrualIncome(Carbon $start, Carbon $end): array
    {
        $invoices = Invoice::with('user')
            ->whereIn('status', ['sent', 'overdue', 'paid'])
            ->whereRaw('DATE(COALESCE(invoice_date, created_at)) BETWEEN ? AND ?', [$start->toDateString(), $end->toDateString()])
            ->get();

        $events = $invoices->map(fn (Invoice $inv) => $this->split(
            $inv,
            (float) $inv->total,
            Carbon::parse($inv->invoice_date ?? $inv->created_at)->toDateString(),
            ucfirst($inv->status)
        ))->all();

        usort($events, fn ($a, $b) => [$a['date'], $a['invoice']] <=> [$b['date'], $b['invoice']]);

        return $events;
    }

    /**
     * Expense cost excludes GST (claimed back as an input tax credit); PST,
     * tips and transaction fees are real costs and stay in.
     */
    private function expenses(Carbon $start, Carbon $end): array
    {
        if (!Schema::hasTable('expenses')) {
            return [];
        }
        return Expense::whereBetween('expense_date', [$start->toDateString(), $end->toDateString()])
            ->orderBy('expense_date')
            ->get()
            ->map(fn (Expense $e) => [
                'date'     => $e->expense_date->toDateString(),
                'vendor'   => $e->vendor ?? '—',
                'item'     => $e->item ?? '—',
                'category' => $e->category ?: 'Other',
                'amount'   => round((float) $e->total - (float) $e->gst, 2),
                'gst'      => round((float) $e->gst, 2),
                'total'    => round((float) $e->total, 2),
            ])->all();
    }
}
