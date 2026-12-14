@php
  $money = function ($v) {
      $v = (float) $v;
      return ($v < 0 ? '(' : '') . '$' . number_format(abs($v), 2) . ($v < 0 ? ')' : '');
  };
  $basisLabel = $s['basis'] === 'cash' ? 'Cash basis — income counted when payment was received' : 'Accrual basis — income counted on the invoice date';
@endphp
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Helvetica, Arial, sans-serif; color: #3B2F2A; font-size: 10.5px; padding: 32px 40px; }
    .header { border-bottom: 2px solid #C9A24D; padding-bottom: 12px; margin-bottom: 18px; }
    .logo { font-size: 18px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; }
    .title { font-size: 15px; font-weight: bold; color: #C9A24D; margin-top: 8px; }
    .sub { font-size: 10px; color: #8a7f76; margin-top: 2px; }

    .kpis { width: 100%; border-collapse: separate; border-spacing: 6px 0; margin: 0 -6px 18px; }
    .kpis td { background: #F6F3EE; padding: 10px 12px; width: 33%; }
    .kpis .lbl { font-size: 8px; color: #8a7f76; text-transform: uppercase; letter-spacing: .5px; }
    .kpis .val { font-size: 16px; font-weight: bold; margin-top: 3px; }
    .neg { color: #b3261e; }

    table.stmt { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    table.stmt th { text-align: left; font-size: 9px; text-transform: uppercase; letter-spacing: .5px; color: #C9A24D; padding: 6px 0 4px; border-bottom: 1px solid #C8BFB6; }
    table.stmt td { padding: 4px 0; border-bottom: 1px solid #F6F3EE; }
    table.stmt td.amt, table.stmt th.amt { text-align: right; }
    table.stmt td.indent { padding-left: 14px; }
    table.stmt tr.total td { font-weight: bold; border-top: 1px solid #3B2F2A; border-bottom: none; padding-top: 6px; }
    table.stmt tr.net td { font-weight: bold; font-size: 13px; border-top: 2px solid #3B2F2A; border-bottom: 3px double #3B2F2A; padding: 8px 0; }

    h3 { font-size: 11px; text-transform: uppercase; letter-spacing: .5px; color: #C9A24D; margin: 18px 0 6px; }
    table.grid { width: 100%; border-collapse: collapse; font-size: 9px; }
    table.grid th { background: #F6F3EE; text-align: left; padding: 5px 6px; font-size: 8.5px; text-transform: uppercase; }
    table.grid td { padding: 4px 6px; border-bottom: 1px solid #F6F3EE; }
    table.grid .amt { text-align: right; white-space: nowrap; }
    table.grid tr.total td { font-weight: bold; border-top: 1px solid #3B2F2A; }
    .note { font-size: 8.5px; color: #8a7f76; margin-top: 4px; }
    .page-break { page-break-before: always; }
    .footer { margin-top: 22px; border-top: 1px solid #F6F3EE; padding-top: 8px; font-size: 8px; color: #8a7f76; text-align: center; }
  </style>
</head>
<body>
  <div class="header">
    <div class="logo">The Pupper Club</div>
    <div class="title">Financial Statement — {{ $s['label'] }}</div>
    <div class="sub">{{ \Illuminate\Support\Carbon::parse($s['start'])->format('M j, Y') }} to {{ \Illuminate\Support\Carbon::parse($s['end'])->format('M j, Y') }} &bull; {{ $basisLabel }}</div>
  </div>

  <table class="kpis"><tr>
    <td><div class="lbl">Income</div><div class="val">{{ $money($s['income']['total']) }}</div></td>
    <td><div class="lbl">Expenses</div><div class="val">{{ $money($s['expenses']['total']) }}</div></td>
    <td><div class="lbl">Net income</div><div class="val {{ $s['net_income'] < 0 ? 'neg' : '' }}">{{ $money($s['net_income']) }}</div></td>
  </tr></table>

  <table class="stmt">
    <tr><th>Income</th><th class="amt"></th></tr>
    <tr><td class="indent">Service revenue</td><td class="amt">{{ $money($s['income']['services']) }}</td></tr>
    @if($s['income']['surcharge'] != 0)
    <tr><td class="indent">Credit card surcharges</td><td class="amt">{{ $money($s['income']['surcharge']) }}</td></tr>
    @endif
    @if($s['income']['tips'] != 0)
    <tr><td class="indent">Tips</td><td class="amt">{{ $money($s['income']['tips']) }}</td></tr>
    @endif
    <tr class="total"><td>Total income</td><td class="amt">{{ $money($s['income']['total']) }}</td></tr>
  </table>

  <table class="stmt">
    <tr><th>Expenses <span style="text-transform:none;color:#8a7f76">(excluding GST)</span></th><th class="amt"></th></tr>
    @forelse($s['expenses']['by_category'] as $cat => $amt)
    <tr><td class="indent">{{ $cat }}</td><td class="amt">{{ $money($amt) }}</td></tr>
    @empty
    <tr><td class="indent" style="color:#8a7f76">No expenses logged</td><td class="amt">{{ $money(0) }}</td></tr>
    @endforelse
    <tr class="total"><td>Total expenses</td><td class="amt">{{ $money($s['expenses']['total']) }}</td></tr>
  </table>

  <table class="stmt">
    <tr class="net"><td>Net income</td><td class="amt {{ $s['net_income'] < 0 ? 'neg' : '' }}">{{ $money($s['net_income']) }}</td></tr>
  </table>

  <table class="stmt">
    <tr><th>GST summary</th><th class="amt"></th></tr>
    <tr><td class="indent">GST collected on invoices</td><td class="amt">{{ $money($s['gst']['collected']) }}</td></tr>
    <tr><td class="indent">Less: GST paid on expenses (input tax credits)</td><td class="amt">{{ $money(-$s['gst']['paid']) }}</td></tr>
    <tr class="total"><td>Net GST {{ $s['gst']['net'] < 0 ? 'refund' : 'owing' }}</td><td class="amt">{{ $money(abs($s['gst']['net'])) }}</td></tr>
  </table>

  @if($s['undated_expenses'] > 0)
  <p class="note">Note: {{ $s['undated_expenses'] }} logged expense{{ $s['undated_expenses'] === 1 ? ' has' : 's have' }} no date and {{ $s['undated_expenses'] === 1 ? 'is' : 'are' }} not included in any period.</p>
  @endif

  @if(!empty($s['monthly']))
  <h3>Monthly breakdown</h3>
  <table class="grid">
    <tr><th>Month</th><th class="amt">Income</th><th class="amt">Expenses</th><th class="amt">Net</th></tr>
    @foreach($s['monthly'] as $r)
    <tr><td>{{ $r['month'] }}</td><td class="amt">{{ $money($r['income']) }}</td><td class="amt">{{ $money($r['expenses']) }}</td><td class="amt {{ $r['net'] < 0 ? 'neg' : '' }}">{{ $money($r['net']) }}</td></tr>
    @endforeach
    <tr class="total"><td>Total</td><td class="amt">{{ $money($s['income']['total']) }}</td><td class="amt">{{ $money($s['expenses']['total']) }}</td><td class="amt {{ $s['net_income'] < 0 ? 'neg' : '' }}">{{ $money($s['net_income']) }}</td></tr>
  </table>
  @endif

  @if($s['period'] === 'month')
  <div class="page-break"></div>
  <h3>Income detail</h3>
  @if(count($s['income_detail']))
  <table class="grid">
    <tr><th>Date</th><th>Invoice</th><th>Client</th><th>Type</th><th class="amt">Excl. GST</th><th class="amt">GST</th><th class="amt">Amount</th></tr>
    @foreach($s['income_detail'] as $r)
    <tr><td>{{ $r['date'] }}</td><td>{{ $r['invoice'] }}</td><td>{{ $r['client'] }}</td><td>{{ $r['note'] }}</td>
      <td class="amt">{{ $money($r['services'] + $r['surcharge'] + $r['tip']) }}</td><td class="amt">{{ $money($r['gst']) }}</td><td class="amt">{{ $money($r['amount']) }}</td></tr>
    @endforeach
  </table>
  @else
  <p class="note">No income in this period.</p>
  @endif

  <h3>Expense detail</h3>
  @if(count($s['expense_detail']))
  <table class="grid">
    <tr><th>Date</th><th>Vendor</th><th>Item</th><th>Category</th><th class="amt">Excl. GST</th><th class="amt">GST</th><th class="amt">Total</th></tr>
    @foreach($s['expense_detail'] as $r)
    <tr><td>{{ $r['date'] }}</td><td>{{ $r['vendor'] }}</td><td>{{ $r['item'] }}</td><td>{{ $r['category'] }}</td>
      <td class="amt">{{ $money($r['amount']) }}</td><td class="amt">{{ $money($r['gst']) }}</td><td class="amt">{{ $money($r['total']) }}</td></tr>
    @endforeach
  </table>
  @else
  <p class="note">No expenses in this period.</p>
  @endif
  @else
  <p class="note">Transaction-level detail for the year is included in the CSV export.</p>
  @endif

  <div class="footer">The Pupper Club &bull; Financial Statement {{ $s['label'] }} &bull; Generated {{ now()->format('M j, Y g:i A') }}</div>
</body>
</html>
