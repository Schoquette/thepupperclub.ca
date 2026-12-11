<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// Mirrors InvoiceService::ensurePaymentsSchema(), which creates these on
// first use in production (no CLI to run migrations on the shared host).
return new class extends Migration
{
    public function up(): void
    {
        if (!Schema::hasTable('invoice_payments')) {
            Schema::create('invoice_payments', function (Blueprint $table) {
                $table->id();
                $table->foreignId('invoice_id')->constrained()->cascadeOnDelete();
                $table->decimal('amount', 10, 2);
                $table->string('method', 30)->nullable();
                $table->string('note', 255)->nullable();
                $table->date('paid_on');
                $table->foreignId('recorded_by')->nullable()->constrained('users')->nullOnDelete();
                $table->timestamps();
            });
        }
        if (!Schema::hasColumn('invoices', 'amount_paid')) {
            Schema::table('invoices', function (Blueprint $table) {
                $table->decimal('amount_paid', 10, 2)->default(0)->after('total');
            });
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('invoice_payments');
        if (Schema::hasColumn('invoices', 'amount_paid')) {
            Schema::table('invoices', fn (Blueprint $table) => $table->dropColumn('amount_paid'));
        }
    }
};
