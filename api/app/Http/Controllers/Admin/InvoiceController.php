<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Models\Invoice;
use App\Models\ServiceRequest;
use App\Models\User;
use App\Services\InvoiceService;
use Barryvdh\DomPDF\Facade\Pdf;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

class InvoiceController extends Controller
{
    public function __construct(private InvoiceService $invoiceService) {}

    public function index(Request $request): JsonResponse
    {
        $query = Invoice::with(['user.clientProfile', 'lineItems'])
            ->when($request->status, fn($q) => $q->where('status', $request->status))
            ->when($request->user_id, fn($q) => $q->where('user_id', $request->user_id))
            ->when($request->month, function ($q) use ($request) {
                $q->whereYear('created_at', substr($request->month, 0, 4))
                  ->whereMonth('created_at', substr($request->month, 5, 2));
            })
            ->orderBy('created_at', 'desc');

        return response()->json($query->paginate(25));
    }

    public function store(Request $request): JsonResponse
    {
        // Auto-add invoice_date column if not present
        if (!\Illuminate\Support\Facades\Schema::hasColumn('invoices', 'invoice_date')) {
            try {
                \Illuminate\Support\Facades\Schema::table('invoices', function (\Illuminate\Database\Schema\Blueprint $table) {
                    $table->date('invoice_date')->nullable()->after('invoice_number');
                });
            } catch (\Throwable $e) {
                // GoDaddy DDL restriction — proceed without the column
                try {
                    \App\Models\ErrorLog::create([
                        'type'       => 'SchemaHealFailed',
                        'message'    => $e->getMessage(),
                        'context'    => ['table' => 'invoices', 'column' => 'invoice_date'],
                        'created_at' => now(),
                    ]);
                } catch (\Throwable $logError) {}
            }
        }

        $data = $request->validate([
            'user_id'              => 'required|exists:users,id',
            'due_date'             => 'nullable|date',
            'invoice_date'         => 'nullable|date',
            'notes'                => 'nullable|string',
            'apply_cc_surcharge'   => 'sometimes|boolean',
            'cc_surcharge_rate'    => ['sometimes', 'nullable', 'numeric', \Illuminate\Validation\Rule::in(InvoiceService::CC_SURCHARGE_RATES)],
            'billing_period_start' => 'nullable|date',
            'billing_period_end'   => 'nullable|date',
            'line_items'           => 'required|array|min:1',
            'line_items.*.description'         => 'required|string',
            'line_items.*.quantity'            => 'required|numeric|min:0.01',
            'line_items.*.unit_price'          => 'required|numeric',
            'line_items.*.discount_type'       => 'sometimes|nullable|in:none,percent,fixed',
            'line_items.*.discount_value'      => 'sometimes|nullable|numeric|min:0',
            'line_items.*.gst_exempt'          => 'sometimes|boolean',
            'line_items.*.service_date'        => 'nullable|date',
            'line_items.*.appointment_id'      => 'nullable|exists:appointments,id',
            'line_items.*.service_request_id'  => 'nullable|integer',
            'line_items.*.billing_appointment_id' => 'nullable|exists:appointments,id',
        ]);

        $invoice = $this->invoiceService->create(
            User::find($data['user_id']),
            $data['line_items'],
            $data['due_date'] ?? null,
            $data['notes'] ?? null,
            $data['apply_cc_surcharge'] ?? false,
            $data['billing_period_start'] ?? null,
            $data['billing_period_end'] ?? null,
            $data['cc_surcharge_rate'] ?? null,
        );

        if (!empty($data['invoice_date']) && \Illuminate\Support\Facades\Schema::hasColumn('invoices', 'invoice_date')) {
            $invoice->update(['invoice_date' => $data['invoice_date']]);
        }

        // Link service requests to the newly created line items
        $this->linkBillingSources($data['line_items'], $invoice->lineItems);

        return response()->json(['data' => $invoice->load('lineItems')], 201);
    }

    public function show(Invoice $invoice): JsonResponse
    {
        $relations = ['user.clientProfile', 'lineItems'];
        if (\Illuminate\Support\Facades\Schema::hasTable('invoice_payments')) {
            $relations[] = 'payments';
        }
        return response()->json(['data' => $invoice->load($relations)]);
    }

    public function recordPayment(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['draft', 'approved', 'sent', 'overdue']), 422, 'Payments can only be recorded on unpaid invoices.');

        $data = $request->validate([
            'amount'  => 'required|numeric|min:0.01',
            'method'  => 'nullable|in:e_transfer,cash,cheque,credit_card,other',
            'note'    => 'nullable|string|max:255',
            'paid_on' => 'nullable|date',
        ]);
        abort_if(round((float) $data['amount'], 2) > $invoice->balance_due, 422, 'Payment is more than the balance due ($' . number_format($invoice->balance_due, 2) . ').');

        $notifyClient = filter_var($request->input('notify_client', true), FILTER_VALIDATE_BOOLEAN);
        $this->invoiceService->recordPayment($invoice, $data, $request->user()->id, $notifyClient);

        return response()->json(['data' => $invoice->fresh(['user.clientProfile', 'lineItems', 'payments'])]);
    }

    public function deletePayment(Invoice $invoice, \App\Models\InvoicePayment $payment): JsonResponse
    {
        abort_unless($payment->invoice_id === $invoice->id, 404);
        // Un-paying an invoice would also need to reverse side effects of
        // markPaid() (pack credits, thank-you message), so it's blocked.
        abort_if($invoice->status === 'paid', 422, 'This invoice is already paid in full, so its payments can no longer be removed.');

        $this->invoiceService->deletePayment($invoice, $payment);

        return response()->json(['data' => $invoice->fresh(['user.clientProfile', 'lineItems', 'payments'])]);
    }

    public function update(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['draft', 'approved', 'sent']), 422, 'Cannot edit a paid or void invoice.');

        // Auto-add invoice_date column if not present
        if (!\Illuminate\Support\Facades\Schema::hasColumn('invoices', 'invoice_date')) {
            try {
                \Illuminate\Support\Facades\Schema::table('invoices', function (\Illuminate\Database\Schema\Blueprint $table) {
                    $table->date('invoice_date')->nullable()->after('invoice_number');
                });
            } catch (\Throwable $e) {
                // GoDaddy DDL restriction — proceed without the column
                try {
                    \App\Models\ErrorLog::create([
                        'type'       => 'SchemaHealFailed',
                        'message'    => $e->getMessage(),
                        'context'    => ['table' => 'invoices', 'column' => 'invoice_date'],
                        'created_at' => now(),
                    ]);
                } catch (\Throwable $logError) {}
            }
        }

        $data = $request->validate([
            'due_date'           => 'sometimes|nullable|date',
            'invoice_date'       => 'sometimes|nullable|date',
            'notes'              => 'sometimes|nullable|string',
            'apply_cc_surcharge' => 'sometimes|boolean',
            'cc_surcharge_rate'  => ['sometimes', 'nullable', 'numeric', \Illuminate\Validation\Rule::in(InvoiceService::CC_SURCHARGE_RATES)],
            'billing_method'              => 'sometimes|nullable|in:credit_card,e_transfer,cash',
            'line_items'                  => 'sometimes|array|min:1',
            'line_items.*.description'    => 'required_with:line_items|string',
            'line_items.*.quantity'       => 'required_with:line_items|numeric|min:0.01',
            'line_items.*.unit_price'     => 'required_with:line_items|numeric',
            'line_items.*.discount_type'  => 'sometimes|nullable|in:none,percent,fixed',
            'line_items.*.discount_value' => 'sometimes|nullable|numeric|min:0',
            'line_items.*.gst_exempt'     => 'sometimes|boolean',
            'line_items.*.service_date'   => 'nullable|date',
        ]);

        if (array_key_exists('apply_cc_surcharge', $data)) {
            $invoice->update([
                'apply_cc_surcharge' => $data['apply_cc_surcharge'],
                'cc_surcharge_rate'  => $data['apply_cc_surcharge']
                    ? ($data['cc_surcharge_rate'] ?? $invoice->cc_surcharge_rate ?? 0.02)
                    : null,
            ]);
        } elseif (array_key_exists('cc_surcharge_rate', $data) && $invoice->apply_cc_surcharge) {
            $invoice->update(['cc_surcharge_rate' => $data['cc_surcharge_rate'] ?? 0.02]);
        }

        if (isset($data['line_items'])) {
            $invoice->lineItems()->delete();
            $this->invoiceService->attachLineItems($invoice, $data['line_items']);
        }

        // Recalculate if line items or surcharge changed
        if (isset($data['line_items']) || array_key_exists('apply_cc_surcharge', $data) || array_key_exists('cc_surcharge_rate', $data)) {
            $this->invoiceService->recalculate($invoice);
        }

        $updateFields = array_filter([
            'due_date'       => $data['due_date'] ?? null,
            'notes'          => $data['notes'] ?? null,
            'billing_method' => $data['billing_method'] ?? null,
        ], fn($v) => $v !== null);

        if (array_key_exists('invoice_date', $data) && \Illuminate\Support\Facades\Schema::hasColumn('invoices', 'invoice_date')) {
            $updateFields['invoice_date'] = $data['invoice_date'] ?: null;
        }

        $invoice->update($updateFields);

        return response()->json(['data' => $invoice->fresh('lineItems')]);
    }

    public function markPaid(Request $request, Invoice $invoice): JsonResponse
    {
        abort_if($invoice->status === 'paid', 422, 'Invoice is already marked as paid.');
        $data = $request->validate(['paid_at' => 'sometimes|nullable|date']);
        $notifyClient = filter_var($request->input('notify_client', true), FILTER_VALIDATE_BOOLEAN);
        $this->invoiceService->markPaid($invoice, $notifyClient, $data['paid_at'] ?? null);
        return response()->json(['data' => $invoice->fresh()]);
    }

    public function updatePaidDate(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless($invoice->status === 'paid', 422, 'Invoice is not marked as paid.');
        $data = $request->validate(['paid_at' => 'required|date']);
        $this->invoiceService->updatePaidDate($invoice, $data['paid_at']);
        return response()->json(['data' => $invoice->fresh()]);
    }

    public function void(Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['draft', 'approved', 'sent', 'overdue']), 422, 'Cannot void a paid invoice.');
        $invoice->update(['status' => 'void']);

        // Unlink any add-on service requests/appointments so they return to unbilled status
        $lineItemIds = $invoice->lineItems()->pluck('id');
        if ($lineItemIds->isNotEmpty()) {
            ServiceRequest::whereIn('invoice_line_item_id', $lineItemIds)
                ->update(['invoice_line_item_id' => null]);
            if (\Illuminate\Support\Facades\Schema::hasColumn('appointments', 'invoice_line_item_id')) {
                \App\Models\Appointment::whereIn('invoice_line_item_id', $lineItemIds)
                    ->update(['invoice_line_item_id' => null]);
            }
        }

        return response()->json(['data' => $invoice->fresh()]);
    }

    public function addLineItems(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['draft', 'approved', 'sent']), 422, 'Cannot modify a paid or void invoice.');

        $data = $request->validate([
            'line_items'                       => 'required|array|min:1',
            'line_items.*.description'         => 'required|string',
            'line_items.*.quantity'            => 'required|numeric|min:0.01',
            'line_items.*.unit_price'          => 'required|numeric',
            'line_items.*.discount_type'       => 'sometimes|nullable|in:none,percent,fixed',
            'line_items.*.discount_value'      => 'sometimes|nullable|numeric|min:0',
            'line_items.*.gst_exempt'          => 'sometimes|boolean',
            'line_items.*.service_date'        => 'nullable|date',
            'line_items.*.service_request_id'  => 'nullable|integer',
            'line_items.*.billing_appointment_id' => 'nullable|exists:appointments,id',
        ]);

        $this->invoiceService->attachLineItems($invoice, $data['line_items']);
        $this->invoiceService->recalculate($invoice);

        // Link service requests/appointments to the newly created line
        // items. Grab the newest N rows (in case the invoice already had
        // line items), then reverse to ascending/insertion order so index i
        // lines up with the submitted $data['line_items'][i] —
        // attachLineItems() creates rows in submitted order via a plain
        // foreach.
        $newLineItems = $invoice->lineItems()->latest('id')->limit(count($data['line_items']))->get()->reverse()->values();
        $this->linkBillingSources($data['line_items'], $newLineItems);

        return response()->json(['data' => $invoice->fresh('lineItems')]);
    }

    public function applyDiscount(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['draft', 'approved', 'sent']), 422, 'Cannot modify a paid or void invoice.');

        $data = $request->validate([
            'description' => 'required|string|max:255',
            'amount'      => 'required|numeric|min:0.01',
        ]);

        // Add a negative line item for the discount
        $invoice->lineItems()->create([
            'description' => $data['description'],
            'quantity'    => 1,
            'unit_price'  => -$data['amount'],
            'total'       => -$data['amount'],
        ]);

        $this->invoiceService->recalculate($invoice);

        return response()->json(['data' => $invoice->fresh('lineItems')]);
    }

    public function approve(Invoice $invoice): JsonResponse
    {
        abort_unless($invoice->status === 'draft', 422, 'Only draft invoices can be approved.');
        $invoice->update(['status' => 'approved']);
        return response()->json(['data' => $invoice->fresh(), 'message' => 'Invoice approved. It will be sent automatically on the invoice date.']);
    }

    public function send(Invoice $invoice): JsonResponse
    {
        // Sending can trigger an automatic card charge (maybeChargeOnSend) —
        // guard against a double-click/double-submit firing it twice.
        abort_unless(in_array($invoice->status, ['draft', 'approved']), 422, 'Invoice has already been sent.');
        $this->invoiceService->send($invoice);
        return response()->json(['message' => 'Invoice sent.']);
    }

    public function resend(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['sent', 'overdue']), 422, 'Can only resend sent or overdue invoices.');
        $data = $request->validate(['message' => 'nullable|string|max:2000']);
        $this->invoiceService->resend($invoice, $data['message'] ?? null);
        return response()->json(['message' => 'Invoice resent.']);
    }

    public function sendReminder(Request $request, Invoice $invoice): JsonResponse
    {
        abort_unless(in_array($invoice->status, ['sent', 'overdue']), 422, 'Can only send reminders for sent or overdue invoices.');
        $data = $request->validate(['message' => 'nullable|string|max:2000']);
        $this->invoiceService->sendReminder($invoice, $data['message'] ?? null);
        return response()->json(['message' => 'Payment reminder sent.']);
    }

    public function pdf(Invoice $invoice): Response
    {
        $pdf = Pdf::setOption(['isRemoteEnabled' => true])
            ->loadView('invoices.pdf', [
                'invoice'  => $invoice->load(['user.clientProfile', 'lineItems']),
                'logoPath' => resource_path('images/logo.png'),
                'fontsDir' => 'file:///' . ltrim(str_replace('\\', '/', resource_path('fonts')), '/'),
            ]);

        return $pdf->download("invoice-{$invoice->invoice_number}.pdf");
    }

    public function dashboard(Request $request): JsonResponse
    {
        return response()->json(['data' => $this->invoiceService->dashboardSummary(
            $request->only(['status', 'user_id', 'month'])
        )]);
    }

    public function projections(Request $request): JsonResponse
    {
        $months = max(1, min((int) ($request->months ?? 6), 24));
        return response()->json(['data' => $this->invoiceService->subscriptionProjections($months)]);
    }

    /**
     * Admin-initiated prepaid pack purchase. Works for any billing_method —
     * card clients with a saved payment method get auto-charged; everyone
     * else gets the invoice sent for the admin to mark paid once the
     * e-transfer/cash payment comes in. Either way, the pack balance is
     * only credited once the invoice is actually paid (see markPaid()).
     */
    public function buyPack(Request $request, User $client, \App\Services\PaygPricingService $pricing): JsonResponse
    {
        abort_unless($client->role === 'client', 404);

        $data = $request->validate([
            'service_type' => 'required|in:' . implode(',', \App\Services\PaygPricingService::VISIT_TYPES),
        ]);

        $cents = $pricing->packPriceCents($data['service_type']);
        abort_if($cents === null, 422, 'Pay-As-You-Go pricing for this visit type has not been configured yet.');

        $invoice = $this->invoiceService->createPackPurchaseInvoice($client, $data['service_type'], 10, $cents);

        $profile = $client->clientProfile;
        if ($profile?->billing_method === 'credit_card' && $profile->stripe_payment_method_id) {
            $this->invoiceService->chargeCard($invoice, $profile->stripe_payment_method_id);
        } else {
            $this->invoiceService->send($invoice);
        }

        return response()->json(['data' => $invoice->fresh(['lineItems'])], 201);
    }

    /**
     * Link service requests and billing-flagged appointments (both are
     * "add-ons" on the client's Billing tab) to their corresponding invoice
     * line items, so they show as billed and stop appearing as unbilled.
     */
    private function linkBillingSources(array $inputItems, $lineItems): void
    {
        $lineItemsArr = $lineItems instanceof \Illuminate\Support\Collection ? $lineItems->values() : collect($lineItems)->values();

        foreach ($inputItems as $i => $item) {
            if (!isset($lineItemsArr[$i])) continue;
            if (!empty($item['service_request_id'])) {
                ServiceRequest::where('id', $item['service_request_id'])
                    ->update(['invoice_line_item_id' => $lineItemsArr[$i]->id]);
            }
            if (!empty($item['billing_appointment_id']) && \Illuminate\Support\Facades\Schema::hasColumn('appointments', 'invoice_line_item_id')) {
                \App\Models\Appointment::where('id', $item['billing_appointment_id'])
                    ->where('billing_type', 'charge')
                    ->update(['invoice_line_item_id' => $lineItemsArr[$i]->id]);
            }
        }
    }
}
