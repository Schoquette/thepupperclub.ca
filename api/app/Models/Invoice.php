<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class Invoice extends Model
{
    protected $fillable = [
        'user_id',
        'invoice_number',
        'status',
        'subtotal',
        'gst',
        'credit_card_surcharge',
        'tip',
        'total',
        'amount_paid',
        'due_date',
        'invoice_date',
        'paid_at',
        'stripe_payment_intent_id',
        'stripe_invoice_id',
        'notes',
        'apply_cc_surcharge',
        'cc_surcharge_rate',
        'billing_method',
        'billing_period_start',
        'billing_period_end',
        'payg_pack_service_type',
        'payg_pack_quantity',
    ];

    protected function casts(): array
    {
        return [
            'subtotal'               => 'decimal:2',
            'gst'                    => 'decimal:2',
            'credit_card_surcharge'  => 'decimal:2',
            'tip'                    => 'decimal:2',
            'total'                  => 'decimal:2',
            'amount_paid'            => 'decimal:2',
            'due_date'               => 'date',
            'invoice_date'           => 'date',
            'paid_at'                => 'datetime',
            'apply_cc_surcharge'     => 'boolean',
            'cc_surcharge_rate'      => 'decimal:4',
            'billing_period_start'   => 'date',
            'billing_period_end'     => 'date',
        ];
    }

    public static function generateNumber(): string
    {
        $year  = now()->year;
        $month = now()->format('m');
        $prefix = "TPC-{$year}-{$month}-";
        $max   = static::where('invoice_number', 'like', "{$prefix}%")->max('invoice_number');
        $next  = $max ? ((int) substr($max, strlen($prefix))) + 1 : 1;
        return sprintf('TPC-%d-%s-%04d', $year, $month, $next);
    }

    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }

    public function lineItems(): HasMany
    {
        return $this->hasMany(InvoiceLineItem::class);
    }

    public function payments(): HasMany
    {
        return $this->hasMany(InvoicePayment::class)->orderBy('paid_on')->orderBy('id');
    }

    /** Always serialised so every client (web, mobile, PDF) can show it. */
    protected $appends = ['balance_due'];

    /**
     * What's still owed: total minus manually recorded payments. Reads the
     * raw attribute so it's safe before the amount_paid column exists.
     */
    public function getBalanceDueAttribute(): float
    {
        $paid = (float) ($this->attributes['amount_paid'] ?? 0);
        return max(0, round((float) $this->total - $paid, 2));
    }
}
