<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Models\Expense;
use App\Models\ExpenseCategory;
use App\Services\ExpenseCategorizerService;
use App\Services\ReceiptExtractionService;
use Barryvdh\DomPDF\Facade\Pdf;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Facades\Storage;
use Illuminate\Validation\Rule;
use PhpOffice\PhpSpreadsheet\IOFactory;
use Symfony\Component\HttpFoundation\StreamedResponse;

class ExpenseController extends Controller
{
    public function __construct(
        private ReceiptExtractionService $receiptExtraction,
        private ExpenseCategorizerService $categorizer,
    ) {}

    private function ensureExpensesTable(): void
    {
        if (!Schema::hasTable('expenses')) {
            Schema::create('expenses', function (Blueprint $table) {
                $table->id();
                // Nullable throughout except total/category: spreadsheet imports and
                // quick manual entries can be incomplete by design -- the admin fills
                // in the rest later via Edit, so a row is never rejected for missing data.
                $table->date('expense_date')->nullable()->index();
                $table->string('item')->nullable();
                $table->string('vendor')->nullable()->index();
                $table->string('category')->index();
                $table->decimal('subtotal', 10, 2)->nullable();
                $table->decimal('gst', 10, 2)->default(0);
                $table->decimal('pst', 10, 2)->default(0);
                $table->decimal('tip', 10, 2)->default(0);
                $table->decimal('transaction_fee', 10, 2)->default(0);
                $table->decimal('total', 10, 2)->default(0);
                $table->string('receipt_path')->nullable();
                $table->string('source')->default('manual');
                $table->timestamps();
            });
            return;
        }

        $this->ensureExpensesColumnsNullable();
        $this->ensureMoneyColumn('tip', 'pst');
        $this->ensureMoneyColumn('transaction_fee', 'tip');
    }

    /**
     * Adds a money column (tip, transaction_fee) to tables created before it
     * existed -- self-healing column add, same pattern as
     * ReportCardController's report_card_dismissed.
     */
    private function ensureMoneyColumn(string $column, string $after): void
    {
        if (!Schema::hasColumn('expenses', $column)) {
            try {
                Schema::table('expenses', function (Blueprint $table) use ($column, $after) {
                    $table->decimal($column, 10, 2)->default(0)->after($after);
                });
            } catch (\Throwable $e) {
                try {
                    \App\Models\ErrorLog::create([
                        'type'       => 'SchemaHealFailed',
                        'message'    => $e->getMessage(),
                        'context'    => ['table' => 'expenses', 'column' => $column],
                        'created_at' => now(),
                    ]);
                } catch (\Throwable $logError) {}
            }
        }
    }

    private static function computeTotal(array $data): float
    {
        return round(
            ($data['subtotal'] ?? 0) + ($data['gst'] ?? 0) + ($data['pst'] ?? 0)
            + ($data['tip'] ?? 0) + ($data['transaction_fee'] ?? 0),
            2
        );
    }

    /**
     * Receipts can be photos or PDFs. Validated by client extension rather
     * than `image`/`mimes:` because GoDaddy's fileinfo misidentifies some
     * formats (HEIC) as application/octet-stream.
     */
    private const RECEIPT_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'pdf'];

    private function assertReceiptExtension($file): void
    {
        $ext = strtolower($file->getClientOriginalExtension());
        abort_unless(in_array($ext, self::RECEIPT_EXTENSIONS, true), 422, 'Receipts must be a photo (JPG, PNG, HEIC…) or a PDF.');
    }

    /**
     * Heals tables created by an earlier deploy where expense_date/item/
     * vendor/subtotal were still NOT NULL. Raw ALTER (not Schema::change(),
     * which needs doctrine/dbal -- not installed here) to MODIFY each column,
     * mirroring TeamController::ensureTeamMemberRoleEnum()'s approach. Cheap
     * SHOW COLUMNS check first so the ALTER only runs once, ever.
     */
    private function ensureExpensesColumnsNullable(): void
    {
        $columns = [
            'expense_date' => 'date',
            'item'         => 'varchar(255)',
            'vendor'       => 'varchar(255)',
            'subtotal'     => 'decimal(10,2)',
        ];

        foreach ($columns as $column => $type) {
            try {
                $col = DB::selectOne('SHOW COLUMNS FROM expenses WHERE Field = ?', [$column]);
                if ($col && $col->Null === 'NO') {
                    DB::statement("ALTER TABLE expenses MODIFY COLUMN {$column} {$type} NULL");
                }
            } catch (\Throwable $e) {
                try {
                    \App\Models\ErrorLog::create([
                        'type'       => 'SchemaHealFailed',
                        'message'    => $e->getMessage(),
                        'context'    => ['table' => 'expenses', 'column' => $column],
                        'created_at' => now(),
                    ]);
                } catch (\Throwable $logError) {}
            }
        }
    }

    private function ensureCategoriesTable(): void
    {
        if (!Schema::hasTable('expense_categories')) {
            Schema::create('expense_categories', function (Blueprint $table) {
                $table->id();
                $table->string('name')->unique();
                $table->timestamps();
            });

            foreach (ExpenseCategory::DEFAULT_SEED as $name) {
                ExpenseCategory::create(['name' => $name]);
            }
        }
    }

    private function categoryNames(): array
    {
        $this->ensureCategoriesTable();

        return ExpenseCategory::orderBy('name')->pluck('name')->all();
    }

    public function categories(): JsonResponse
    {
        $this->ensureCategoriesTable();

        return response()->json(['data' => ExpenseCategory::orderBy('name')->get()]);
    }

    public function storeCategory(Request $request): JsonResponse
    {
        $this->ensureCategoriesTable();

        $data = $request->validate([
            'name' => 'required|string|max:255|unique:expense_categories,name',
        ]);

        $category = ExpenseCategory::create($data);

        return response()->json(['data' => $category], 201);
    }

    public function updateCategory(Request $request, ExpenseCategory $category): JsonResponse
    {
        $this->ensureCategoriesTable();

        $data = $request->validate([
            'name' => ['required', 'string', 'max:255', Rule::unique('expense_categories', 'name')->ignore($category->id)],
        ]);

        $oldName = $category->name;
        $category->update($data);

        if ($oldName !== $data['name']) {
            $this->ensureExpensesTable();
            Expense::where('category', $oldName)->update(['category' => $data['name']]);
        }

        return response()->json(['data' => $category]);
    }

    public function destroyCategory(ExpenseCategory $category): JsonResponse
    {
        $this->ensureCategoriesTable();

        abort_if($category->name === 'Other', 422, '"Other" can\'t be deleted -- it\'s the fallback category for uncategorized expenses.');

        $this->ensureExpensesTable();
        Expense::where('category', $category->name)->update(['category' => 'Other']);

        $category->delete();

        return response()->json(['message' => 'Category deleted. Any expenses using it were moved to "Other".']);
    }

    private function applyFilters($query, Request $request)
    {
        return $query
            ->when($request->month, function ($q) use ($request) {
                $start = Carbon::parse($request->month . '-01')->startOfMonth();
                $end = $start->copy()->endOfMonth();
                $q->whereBetween('expense_date', [$start, $end]);
            })
            ->when($request->vendor, fn ($q, $vendor) => $q->where('vendor', $vendor))
            ->when($request->category, fn ($q, $category) => $q->where('category', $category));
    }

    public function index(Request $request): JsonResponse
    {
        $this->ensureExpensesTable();

        $query = $this->applyFilters(Expense::query(), $request)
            ->orderByDesc('expense_date');

        return response()->json($query->paginate(20));
    }

    public function vendors(): JsonResponse
    {
        $this->ensureExpensesTable();

        $vendors = Expense::whereNotNull('vendor')
            ->select('vendor')
            ->distinct()
            ->orderBy('vendor')
            ->pluck('vendor');

        return response()->json(['data' => $vendors]);
    }

    public function dashboard(Request $request): JsonResponse
    {
        $this->ensureExpensesTable();

        $monthStart = now()->startOfMonth();
        $monthEnd = now()->endOfMonth();

        $filtered = $this->applyFilters(Expense::query(), $request);

        $byCategory = (clone $filtered)
            ->selectRaw('category, SUM(total) as total')
            ->groupBy('category')
            ->orderByDesc('total')
            ->get();

        $byVendor = (clone $filtered)
            ->selectRaw('vendor, SUM(total) as total')
            ->groupBy('vendor')
            ->orderByDesc('total')
            ->limit(10)
            ->get();

        return response()->json(['data' => [
            'total_this_month' => Expense::whereBetween('expense_date', [$monthStart, $monthEnd])->sum('total'),
            'filtered_total'   => (clone $filtered)->sum('total'),
            'filtered_count'   => (clone $filtered)->count(),
            'by_category'      => $byCategory,
            'by_vendor'        => $byVendor,
        ]]);
    }

    private function storeReceipt(Expense $expense, $file): void
    {
        $path = $file->store("receipts/{$expense->id}", 'local');
        $expense->update(['receipt_path' => $path]);
    }

    public function store(Request $request): JsonResponse
    {
        $this->ensureExpensesTable();

        $data = $this->validateExpense($request);
        $data['category'] = $data['category'] ?? 'Other';
        $data['total'] = self::computeTotal($data);
        $data['source'] = $request->source === 'receipt_scan' ? 'receipt_scan' : 'manual';

        $expense = Expense::create($data);

        if ($request->hasFile('receipt')) {
            $this->storeReceipt($expense, $request->file('receipt'));
        }

        return response()->json(['data' => $expense->fresh()], 201);
    }

    public function update(Request $request, Expense $expense): JsonResponse
    {
        $this->ensureExpensesTable();

        $data = $this->validateExpense($request);
        $data['category'] = $data['category'] ?? 'Other';
        $data['total'] = self::computeTotal($data);

        $expense->update($data);

        if ($request->hasFile('receipt')) {
            if ($expense->receipt_path) {
                Storage::disk('local')->delete($expense->receipt_path);
            }
            $this->storeReceipt($expense, $request->file('receipt'));
        }

        return response()->json(['data' => $expense->fresh()]);
    }

    // Everything but the receipt image is optional -- a row saved with gaps
    // (from a quick manual entry or a partial spreadsheet import) can always
    // be filled in later via Edit, rather than being blocked up front.
    private function validateExpense(Request $request): array
    {
        $data = $request->validate([
            'expense_date' => 'nullable|date',
            'item'         => 'nullable|string|max:255',
            'vendor'       => 'nullable|string|max:255',
            'category'     => ['nullable', Rule::in($this->categoryNames())],
            'subtotal'     => 'nullable|numeric|min:0',
            'gst'          => 'nullable|numeric|min:0',
            'pst'          => 'nullable|numeric|min:0',
            'tip'          => 'nullable|numeric|min:0',
            'transaction_fee' => 'nullable|numeric|min:0',
            'receipt'      => 'nullable|file|max:10240',
        ]);

        if ($request->hasFile('receipt')) {
            $this->assertReceiptExtension($request->file('receipt'));
        }
        unset($data['receipt']);

        return $data;
    }

    public function destroy(Expense $expense): JsonResponse
    {
        $this->ensureExpensesTable();

        if ($expense->receipt_path) {
            Storage::disk('local')->delete($expense->receipt_path);
        }
        $expense->delete();

        return response()->json(['message' => 'Expense deleted.']);
    }

    public function serveReceipt(Expense $expense): StreamedResponse
    {
        abort_unless($expense->receipt_path && Storage::disk('local')->exists($expense->receipt_path), 404);

        return Storage::disk('local')->response($expense->receipt_path);
    }

    // ── Export ───────────────────────────────────────────────────────────────

    public function export(Request $request)
    {
        $this->ensureExpensesTable();

        $request->validate(['format' => 'required|in:csv,pdf']);

        $expenses = $this->applyFilters(Expense::query(), $request)
            ->orderBy('expense_date')
            ->get();

        $columns = ['Date', 'Item', 'Vendor', 'Category', 'Subtotal', 'GST', 'PST', 'Tip', 'Fees', 'Total'];

        $rows = $expenses->map(fn (Expense $e) => [
            $e->expense_date?->format('Y-m-d') ?? '—',
            $e->item ?? '—',
            $e->vendor ?? '—',
            $e->category,
            '$' . number_format($e->subtotal ?? 0, 2),
            '$' . number_format($e->gst ?? 0, 2),
            '$' . number_format($e->pst ?? 0, 2),
            '$' . number_format($e->tip ?? 0, 2),
            '$' . number_format($e->transaction_fee ?? 0, 2),
            '$' . number_format($e->total ?? 0, 2),
        ])->toArray();

        $summary = [
            'Total Expenses' => count($rows),
            'Subtotal'       => '$' . number_format($expenses->sum('subtotal'), 2),
            'GST'            => '$' . number_format($expenses->sum('gst'), 2),
            'PST'            => '$' . number_format($expenses->sum('pst'), 2),
            'Tip'            => '$' . number_format($expenses->sum('tip'), 2),
            'Transaction Fees' => '$' . number_format($expenses->sum('transaction_fee'), 2),
            'Grand Total'    => '$' . number_format($expenses->sum('total'), 2),
        ];

        if ($request->format === 'csv') {
            return $this->respondCsv('Expenses', $columns, $rows, $summary);
        }

        $dateRange = $request->month
            ? Carbon::parse($request->month . '-01')->format('F Y')
            : 'All Dates';

        return $this->respondPdf('Expenses', $dateRange, $columns, $rows, $summary);
    }

    // ── Financial statement ─────────────────────────────────────────────────

    public function statement(Request $request, \App\Services\FinancialStatementService $statements)
    {
        $this->ensureExpensesTable();

        $data = $request->validate([
            'period' => 'required|in:month,year',
            'month'  => 'required_if:period,month|nullable|date_format:Y-m',
            'year'   => 'required_if:period,year|nullable|integer|min:2000|max:2100',
            'basis'  => 'nullable|in:cash,accrual',
            'format' => 'nullable|in:json,csv,pdf',
        ]);

        $s = $statements->build(
            $data['period'],
            $data['period'] === 'year' ? (string) $data['year'] : $data['month'],
            $data['basis'] ?? 'cash',
        );

        $format = $data['format'] ?? 'json';
        if ($format === 'json') {
            return response()->json(['data' => $s]);
        }

        $slug = $data['period'] === 'year' ? (string) $data['year'] : $data['month'];
        $filename = "financial_statement_{$slug}";

        if ($format === 'pdf') {
            return Pdf::loadView('pdfs.financial_statement', ['s' => $s])
                ->setPaper('letter', 'portrait')
                ->download("{$filename}.pdf");
        }

        return response($this->statementCsv($s), 200, [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => 'attachment; filename="' . $filename . '.csv"',
        ]);
    }

    private function statementCsv(array $s): string
    {
        $m = fn ($v) => number_format((float) $v, 2, '.', '');
        $rows = [];
        $rows[] = ['The Pupper Club — Financial Statement', $s['label']];
        $rows[] = ['Basis', $s['basis'] === 'cash' ? 'Cash (payments received)' : 'Accrual (invoiced)'];
        $rows[] = [];
        $rows[] = ['INCOME', ''];
        $rows[] = ['Service revenue', $m($s['income']['services'])];
        $rows[] = ['Credit card surcharges', $m($s['income']['surcharge'])];
        $rows[] = ['Tips', $m($s['income']['tips'])];
        $rows[] = ['Total income', $m($s['income']['total'])];
        $rows[] = [];
        $rows[] = ['EXPENSES (excl. GST)', ''];
        foreach ($s['expenses']['by_category'] as $cat => $amt) {
            $rows[] = [$cat, $m($amt)];
        }
        $rows[] = ['Total expenses', $m($s['expenses']['total'])];
        $rows[] = [];
        $rows[] = ['NET INCOME', $m($s['net_income'])];
        $rows[] = [];
        $rows[] = ['GST', ''];
        $rows[] = ['GST collected', $m($s['gst']['collected'])];
        $rows[] = ['GST paid on expenses (ITCs)', $m($s['gst']['paid'])];
        $rows[] = ['Net GST owing', $m($s['gst']['net'])];

        if (!empty($s['monthly'])) {
            $rows[] = [];
            $rows[] = ['MONTHLY BREAKDOWN'];
            $rows[] = ['Month', 'Income', 'Expenses', 'Net'];
            foreach ($s['monthly'] as $r) {
                $rows[] = [$r['month'], $m($r['income']), $m($r['expenses']), $m($r['net'])];
            }
        }

        $rows[] = [];
        $rows[] = ['INCOME DETAIL'];
        $rows[] = ['Date', 'Invoice', 'Client', 'Type', 'Services', 'Surcharge', 'Tip', 'GST', 'Amount'];
        foreach ($s['income_detail'] as $r) {
            $rows[] = [$r['date'], $r['invoice'], $r['client'], $r['note'], $m($r['services']), $m($r['surcharge']), $m($r['tip']), $m($r['gst']), $m($r['amount'])];
        }

        $rows[] = [];
        $rows[] = ['EXPENSE DETAIL'];
        $rows[] = ['Date', 'Vendor', 'Item', 'Category', 'Amount (excl. GST)', 'GST', 'Total'];
        foreach ($s['expense_detail'] as $r) {
            $rows[] = [$r['date'], $r['vendor'], $r['item'], $r['category'], $m($r['amount']), $m($r['gst']), $m($r['total'])];
        }

        return implode("\n", array_map(
            // Numbers (incl. negative net income) pass through untouched; only text gets the formula guard.
            fn ($row) => implode(',', array_map(fn ($v) => '"' . str_replace('"', '""', is_numeric($v) ? (string) $v : $this->csvSafe((string) $v)) . '"', $row)),
            $rows
        ));
    }

    /**
     * Prefix a cell value that starts with =, +, -, or @ with a leading
     * apostrophe — otherwise Excel/Sheets treats it as a formula when the
     * export is reopened (CSV/formula injection via a vendor name, note,
     * etc. that starts with one of those characters).
     */
    private function csvSafe(string $value): string
    {
        return preg_match('/^[=+\-@]/', $value) ? "'" . $value : $value;
    }

    private function respondCsv(string $title, array $columns, array $rows, array $summary): Response
    {
        $lines = [];
        $lines[] = implode(',', array_map(fn ($c) => '"' . str_replace('"', '""', $c) . '"', $columns));

        foreach ($rows as $row) {
            $lines[] = implode(',', array_map(fn ($v) => '"' . str_replace('"', '""', $this->csvSafe((string) $v)) . '"', $row));
        }

        $lines[] = '';
        foreach ($summary as $label => $value) {
            $lines[] = '"' . $label . '","' . $value . '"';
        }

        $csv = implode("\n", $lines);
        $filename = str_replace(' ', '_', strtolower($title)) . '_' . now()->format('Y-m-d') . '.csv';

        return response($csv, 200, [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => 'attachment; filename="' . $filename . '"',
        ]);
    }

    private function respondPdf(string $title, string $dateRange, array $columns, array $rows, array $summary)
    {
        $pdf = Pdf::setOption(['isRemoteEnabled' => true])
            ->loadView('pdfs.report', compact('title', 'dateRange', 'columns', 'rows', 'summary'))
            ->setPaper('letter', 'landscape');

        $filename = str_replace(' ', '_', strtolower($title)) . '_' . now()->format('Y-m-d') . '.pdf';

        return $pdf->download($filename);
    }

    // ── Spreadsheet import ──────────────────────────────────────────────────

    public function importTemplate(): Response
    {
        $csv = "date,item,vendor,category,subtotal,gst,pst,tip,transaction_fee\n"
            . "2026-10-01,Poop bags (bulk),Costco,Supplies,45.00,2.25,3.15,0.00,0.00\n";

        return response($csv, 200, [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => 'attachment; filename="expense_import_template.csv"',
        ]);
    }

    /**
     * Every row that has *something* in it gets imported, even if incomplete --
     * missing/invalid fields are just left blank (or defaulted, for category)
     * rather than rejecting the row, since the admin can fill gaps in later via
     * Edit. The only rows skipped are fully blank ones (nothing to import).
     */
    public function import(Request $request): JsonResponse
    {
        $this->ensureExpensesTable();

        $request->validate([
            'file' => 'required|file|mimes:csv,xlsx,xls|max:10240',
        ]);

        try {
            $spreadsheet = IOFactory::load($request->file('file')->getRealPath());
        } catch (\Throwable $e) {
            return response()->json(['message' => "Couldn't read this file. Please check it's a valid CSV or Excel file."], 422);
        }

        $rows = $spreadsheet->getActiveSheet()->toArray(null, true, true, false);

        if (empty($rows)) {
            return response()->json(['inserted' => 0, 'incomplete' => 0, 'defaulted_to_other' => 0]);
        }

        $header = array_map(fn ($h) => strtolower(trim((string) $h)), array_shift($rows));

        // Real-world exports rarely use our exact template headers (a bank/
        // card export might call the amount column "Amount" or "Cost", or
        // the date column "Transaction Date") -- match on common synonyms
        // instead of requiring an exact column name.
        $aliases = [
            'date'     => ['date', 'expense date', 'transaction date', 'purchase date', 'trans date', 'month'],
            'item'     => ['item', 'description', 'desc', 'details', 'memo', 'expense'],
            'vendor'   => ['vendor', 'merchant', 'payee', 'supplier', 'merchant name'],
            'category' => ['category', 'type', 'expense category'],
            'subtotal' => ['subtotal', 'amount', 'cost', 'price', 'total', 'value'],
            'gst'      => ['gst', 'gst/hst', 'gst amount'],
            'pst'      => ['pst', 'pst amount'],
            'tip'      => ['tip', 'gratuity', 'tip amount'],
            'transaction_fee' => ['transaction_fee', 'transaction fee', 'transaction fees', 'fee', 'fees', 'processing fee', 'service fee'],
        ];
        $colMap = [];
        foreach ($aliases as $field => $names) {
            $colMap[$field] = null;
            foreach ($header as $idx => $h) {
                if (in_array($h, $names, true)) {
                    $colMap[$field] = $idx;
                    break;
                }
            }
        }

        $categories = $this->categoryNames();

        $toInsert = [];
        $incomplete = 0;
        $needsCategorization = []; // indices into $toInsert with no category match

        foreach ($rows as $row) {
            $get = fn (string $col) => $colMap[$col] !== null ? ($row[$colMap[$col]] ?? null) : null;
            $str = fn ($v) => $v !== null && trim((string) $v) !== '' ? trim((string) $v) : null;
            // Strip currency formatting ($, commas, whitespace) before checking
            // numeric -- "$45.00" or "1,234.56" both fail is_numeric() as-is,
            // which is exactly what silently zeroed out every amount earlier.
            $num = function ($v) {
                if ($v === null || trim((string) $v) === '') {
                    return null;
                }
                $cleaned = preg_replace('/[^0-9.\-]/', '', (string) $v);
                return $cleaned !== '' && is_numeric($cleaned) ? round((float) $cleaned, 2) : null;
            };

            $isBlank = collect($row)->every(fn ($v) => $v === null || trim((string) $v) === '');
            if ($isBlank) {
                continue;
            }

            $rawDate = $get('date');
            $date = null;
            if ($str($rawDate) !== null) {
                try {
                    // Excel stores dates as a serial day-count, not text -- a cell
                    // formatted as a date can come through toArray() as a plain
                    // number depending on the source file, so detect that case
                    // before falling back to free-text parsing.
                    if (is_numeric($rawDate) && $rawDate > 20000 && $rawDate < 80000) {
                        $date = \PhpOffice\PhpSpreadsheet\Shared\Date::excelToDateTimeObject((float) $rawDate)->format('Y-m-d');
                    } else {
                        $date = Carbon::parse($rawDate)->toDateString();
                    }
                } catch (\Throwable $e) {
                    $date = null;
                }
            }

            $item = $str($get('item'));
            $vendor = $str($get('vendor'));
            $subtotal = $num($get('subtotal'));
            $gst = $num($get('gst')) ?? 0;
            $pst = $num($get('pst')) ?? 0;
            $tip = $num($get('tip')) ?? 0;
            $fee = $num($get('transaction_fee')) ?? 0;

            if (!$date || !$item || !$vendor || $subtotal === null) {
                $incomplete++;
            }

            $categoryRaw = $str($get('category'));
            $category = $categoryRaw
                ? collect($categories)->first(fn ($c) => strcasecmp($c, $categoryRaw) === 0)
                : null;

            $toInsert[] = [
                'expense_date' => $date,
                'item'         => $item,
                'vendor'       => $vendor,
                'category'     => $category ?? 'Other',
                'subtotal'     => $subtotal,
                'gst'          => $gst,
                'pst'          => $pst,
                'tip'          => $tip,
                'transaction_fee' => $fee,
                'total'        => round(($subtotal ?? 0) + $gst + $pst + $tip + $fee, 2),
                'source'       => 'import',
                'created_at'   => now(),
                'updated_at'   => now(),
            ];

            if (!$category && ($item || $vendor)) {
                $needsCategorization[] = count($toInsert) - 1;
            }
        }

        // Cap how many rows go to the categorizer in one request -- a single
        // Claude call keeps this fast and cheap for realistic import sizes;
        // an unusually large batch just falls back to "Other" rather than
        // needing multi-call chunking logic.
        $autoCategorized = 0;
        if (!empty($needsCategorization) && count($needsCategorization) <= 300) {
            $items = array_map(fn ($idx) => [
                'vendor' => $toInsert[$idx]['vendor'],
                'item'   => $toInsert[$idx]['item'],
            ], $needsCategorization);

            $guesses = $this->categorizer->categorize($items, $categories);

            if ($guesses !== null) {
                foreach ($needsCategorization as $i => $idx) {
                    $guess = $guesses[$i] ?? 'Other';
                    $toInsert[$idx]['category'] = $guess;
                    if ($guess !== 'Other') {
                        $autoCategorized++;
                    }
                }
            }
        }

        $defaultedToOther = collect($toInsert)->where('category', 'Other')->count();

        if (!empty($toInsert)) {
            DB::transaction(function () use ($toInsert) {
                foreach (array_chunk($toInsert, 200) as $chunk) {
                    Expense::insert($chunk);
                }
            });
        }

        return response()->json([
            'inserted'           => count($toInsert),
            'incomplete'         => $incomplete,
            'defaulted_to_other' => $defaultedToOther,
            'auto_categorized'   => $autoCategorized,
        ]);
    }

    // ── Receipt AI extraction ───────────────────────────────────────────────

    public function extractReceipt(Request $request): JsonResponse
    {
        $request->validate(['receipt' => 'required|file|max:10240']);

        $file = $request->file('receipt');
        $this->assertReceiptExtension($file);
        $bytes = file_get_contents($file->getRealPath());
        $mimeType = strtolower($file->getClientOriginalExtension()) === 'pdf'
            ? 'application/pdf'
            : ($file->getMimeType() ?: 'image/jpeg');

        $data = $this->receiptExtraction->extract($bytes, $mimeType, $this->categoryNames());

        if ($data === null) {
            return response()->json([
                'success' => false,
                'message' => "Couldn't read this receipt automatically. Please enter the details manually.",
            ]);
        }

        return response()->json(['success' => true, 'data' => $data]);
    }
}
