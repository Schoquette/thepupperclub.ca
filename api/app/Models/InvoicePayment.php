<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * A payment received against an invoice (partial or final) that the admin
 * recorded manually -- e-transfer, cash, cheque, etc. The sum is cached on
 * invoices.amount_paid; see InvoiceService::recordPayment().
 */
class InvoicePayment extends Model
{
    protected $fillable = [
        'invoice_id',
        'amount',
        'method',
        'note',
        'paid_on',
        'recorded_by',
    ];

    protected function casts(): array
    {
        return [
            'amount'  => 'decimal:2',
            'paid_on' => 'date',
        ];
    }

    public function invoice(): BelongsTo
    {
        return $this->belongsTo(Invoice::class);
    }
}
