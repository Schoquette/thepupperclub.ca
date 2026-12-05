<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Models\Appointment;
use App\Models\Invoice;
use App\Models\User;
use App\Services\AppointmentService;
use App\Services\MileageService;
use App\Services\NotificationDispatcher;
use Carbon\Carbon;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Schema;

class AppointmentController extends Controller
{
    public function __construct(private AppointmentService $service) {}

    public function index(Request $request): JsonResponse
    {
        $hasAssignedTo = Schema::hasColumn('appointments', 'assigned_to');
        $eagerLoads = ['user.clientProfile', 'user.homeAccess', 'dogs', 'visitReport'];
        if ($hasAssignedTo) $eagerLoads[] = 'assignedAdmin:id,name,color';

        $query = Appointment::with($eagerLoads)
            ->when($request->date, fn($q) => $q->whereDate('scheduled_time', $request->date))
            ->when($request->start, fn($q) => $q->where('scheduled_time', '>=', $request->start))
            ->when($request->end, fn($q) => $q->where('scheduled_time', '<=', $request->end))
            ->when($request->user_id, fn($q) => $q->where('user_id', $request->user_id))
            ->when($hasAssignedTo && $request->assigned_to, fn($q) => $q->where('assigned_to', $request->assigned_to))
            ->when($request->status, fn($q) => $q->where('status', $request->status))
            ->when($request->group_hike_id, fn($q) => $q->where('group_hike_id', $request->group_hike_id))
            // Report-card appointment picker: only visits that could still
            // need a report -- a deleted (cancelled) visit never will.
            ->when($request->without_report_card, fn($q) => $q->doesntHave('visitReport')->where('status', '!=', 'cancelled'))
            ->orderBy('scheduled_time', $request->sort === 'desc' ? 'desc' : 'asc');

        $perPage = max(1, min((int) ($request->per_page ?? 50), 500));
        return response()->json($query->paginate($perPage));
    }

    /**
     * Dismisses a cancelled appointment from the Calendar's "Cancelled
     * this week" banner, permanently -- this used to be tracked client-side
     * in localStorage (per browser, per week), so dismissing on one device
     * didn't stick on another, and re-dismissing was needed every week.
     * Persisting it on the appointment itself fixes both.
     */
    public function dismissCancellation(Appointment $appointment): JsonResponse
    {
        if (!Schema::hasColumn('appointments', 'cancellation_dismissed')) {
            try {
                Schema::table('appointments', function (\Illuminate\Database\Schema\Blueprint $table) {
                    $table->boolean('cancellation_dismissed')->default(false)->after('status');
                });
            } catch (\Throwable $e) {
                return response()->json(['message' => 'Could not dismiss — column unavailable.'], 422);
            }
        }

        $appointment->update(['cancellation_dismissed' => true]);
        return response()->json(['message' => 'Dismissed.']);
    }

    /**
     * Scoped version of index() for the restricted team_member role --
     * hard-codes assigned_to to the caller's own id regardless of any
     * assigned_to/user_id param on the request, so a team member can never
     * see another team member's schedule by tampering with query params.
     */
    public function myAppointments(Request $request): JsonResponse
    {
        $query = Appointment::with(['user.clientProfile', 'user.homeAccess', 'dogs', 'visitReport'])
            ->where('assigned_to', $request->user()->id)
            ->when($request->date, fn($q) => $q->whereDate('scheduled_time', $request->date))
            ->when($request->start, fn($q) => $q->where('scheduled_time', '>=', $request->start))
            ->when($request->end, fn($q) => $q->where('scheduled_time', '<=', $request->end))
            ->when($request->status, fn($q) => $q->where('status', $request->status))
            ->orderBy('scheduled_time', $request->sort === 'desc' ? 'desc' : 'asc');

        $perPage = max(1, min((int) ($request->per_page ?? 50), 500));
        return response()->json($query->paginate($perPage));
    }

    public function schedulingStatus(Request $request): JsonResponse
    {
        // Use the exact date sent by frontend (Sunday-based weeks)
        $weekStart = $request->week_start
            ? Carbon::parse($request->week_start)->startOfDay()
            : Carbon::now()->startOfWeek(Carbon::SUNDAY);
        $weekEnd = $weekStart->copy()->addDays(6)->endOfDay();

        // Get active clients with a walks_per_week quota
        $clients = User::where('role', 'client')
            ->where('status', 'active')
            ->whereHas('clientProfile', fn($q) => $q->whereNotNull('walks_per_week')->where('walks_per_week', '>', 0))
            ->with('clientProfile:id,user_id,subscription_plan,walks_per_week,subscription_paused_from,preferred_walk_days,preferred_walk_times')
            ->with('dogs:id,user_id,name')
            ->get();

        // Count scheduled appointments per client for the week
        $counts = Appointment::whereBetween('scheduled_time', [$weekStart, $weekEnd])
            ->whereIn('status', ['scheduled', 'checked_in', 'completed'])
            ->selectRaw('user_id, count(*) as count')
            ->groupBy('user_id')
            ->pluck('count', 'user_id');

        $result = $clients->map(function ($client) use ($counts) {
            $quota = $client->clientProfile->walks_per_week;
            $scheduled = $counts->get($client->id, 0);
            $isPaused = (bool) $client->clientProfile->subscription_paused_from;

            return [
                'user_id'   => $client->id,
                'name'      => $client->name,
                'plan'      => $client->clientProfile->subscription_plan,
                'quota'     => $quota,
                'scheduled' => $scheduled,
                'diff'      => $scheduled - $quota,
                'status'    => $isPaused ? 'paused' : ($scheduled >= $quota ? ($scheduled > $quota ? 'over' : 'ok') : 'under'),
                'dogs'      => $client->dogs->pluck('name')->toArray(),
                'preferred_days'  => $client->clientProfile->preferred_walk_days ?? [],
                'preferred_times' => $client->clientProfile->preferred_walk_times ?? [],
            ];
        })->sortBy('diff')->values();

        return response()->json([
            'data'       => $result,
            'week_start' => $weekStart->format('Y-m-d'),
            'week_end'   => $weekEnd->format('Y-m-d'),
        ]);
    }

    public function store(Request $request): JsonResponse
    {
        // Auto-migrate service_type ENUM to include pack_hike if not already present
        foreach (['appointments', 'service_requests'] as $table) {
            if (\Illuminate\Support\Facades\Schema::hasTable($table)) {
                $col = \Illuminate\Support\Facades\DB::selectOne("SHOW COLUMNS FROM `{$table}` WHERE Field = 'service_type'");
                if ($col && !str_contains((string) ($col->Type ?? ''), 'pack_hike')) {
                    \Illuminate\Support\Facades\DB::statement(
                        "ALTER TABLE `{$table}` MODIFY COLUMN `service_type` ENUM('walk_30','walk_60','pack_hike','drop_in','overnight','day_boarding')"
                    );
                }
            }
        }

        $rules = [
            'user_id'          => 'required|exists:users,id',
            'dog_ids'          => 'required|array|min:1',
            'dog_ids.*'        => 'exists:dogs,id',
            'service_type'     => 'required|in:walk_30,walk_60,pack_hike,drop_in,overnight,day_boarding',
            'scheduled_time'   => 'required|date',
            'client_time_block'=> 'required|in:early_morning,morning,midday,afternoon,evening,all_day',
            'duration_minutes' => 'required|integer|min:15',
            'notes'            => 'nullable|string',
            'recurrence_rule'  => 'nullable|array',
            'recurrence'       => 'nullable|array',
            'group_hike_id'    => 'nullable|string',
            'group_hike_name'  => 'nullable|string',
            'billing_type'        => 'nullable|in:included_in_plan,charge',
            'billing_description' => 'nullable|string|max:255',
            'billing_amount'      => 'nullable|numeric|min:0',
        ];

        if (Schema::hasColumn('appointments', 'assigned_to')) {
            $rules['assigned_to'] = 'nullable|exists:users,id';
        }

        $data = $request->validate($rules);
        $data['force'] = filter_var($request->input('force', false), FILTER_VALIDATE_BOOLEAN);

        $billingType = $data['billing_type'] ?? null;
        unset($data['billing_type'], $data['billing_description'], $data['billing_amount']);

        $appointment = $this->service->create($data);

        // Billing classification is admin-only metadata, tracked the same
        // way as a service request's approval billing -- the admin adds it
        // to an invoice later from the client's Billing tab, it's never
        // shown to the client anywhere.
        if ($billingType) {
            $this->ensureBillingColumns();
            $appointment->update([
                'billing_type'        => $billingType,
                'billing_amount'      => $billingType === 'charge' ? ($request->input('billing_amount') ?? 0) : null,
                'billing_description' => $billingType === 'charge' ? $request->input('billing_description') : null,
            ]);
        }

        return response()->json(['data' => $appointment->load(['dogs', 'user'])], 201);
    }

    private function ensureBillingColumns(): void
    {
        if (Schema::hasColumn('appointments', 'billing_type')) return;
        try {
            Schema::table('appointments', function (\Illuminate\Database\Schema\Blueprint $table) {
                $table->string('billing_type')->nullable()->after('status');
                $table->decimal('billing_amount', 10, 2)->nullable()->after('billing_type');
                $table->string('billing_description')->nullable()->after('billing_amount');
                $table->foreignId('invoice_line_item_id')->nullable()->after('billing_description')->constrained()->nullOnDelete();
            });
        } catch (\Throwable $e) {
            try {
                \App\Models\ErrorLog::create([
                    'type'       => 'SchemaHealFailed',
                    'message'    => $e->getMessage(),
                    'context'    => ['table' => 'appointments', 'column' => 'billing_type'],
                    'created_at' => now(),
                ]);
            } catch (\Throwable $logError) {}
        }
    }

    public function show(Appointment $appointment): JsonResponse
    {
        return response()->json([
            'data' => $appointment->load(['user.clientProfile', 'user.homeAccess', 'dogs', 'visitReport']),
        ]);
    }

    public function update(Request $request, Appointment $appointment): JsonResponse
    {
        $rules = [
            'scheduled_time'    => 'sometimes|date',
            'client_time_block' => 'sometimes|in:early_morning,morning,midday,afternoon,evening,all_day',
            'service_type'      => 'sometimes|in:walk_30,walk_60,pack_hike,drop_in,overnight,day_boarding',
            'duration_minutes'  => 'sometimes|integer|min:15',
            'dog_ids'           => 'sometimes|array|min:1',
            'dog_ids.*'         => 'exists:dogs,id',
            'status'            => 'sometimes|in:scheduled,checked_in,completed,cancelled',
            'notes'             => 'sometimes|nullable|string',
            'scope'             => 'sometimes|in:single,future_all,all',
            'notify_client'     => 'sometimes|boolean',
        ];

        if (Schema::hasColumn('appointments', 'assigned_to')) {
            $rules['assigned_to'] = 'sometimes|nullable|exists:users,id';
        }

        $data = $request->validate($rules);

        $scope = $data['scope'] ?? 'single';
        $notifyClient = filter_var($data['notify_client'] ?? false, FILTER_VALIDATE_BOOLEAN);
        $dogIds = $data['dog_ids'] ?? null;
        unset($data['scope'], $data['notify_client'], $data['dog_ids']);

        // Track what changed for the notification message
        $changes = [];
        if (isset($data['scheduled_time']) && $data['scheduled_time'] !== $appointment->scheduled_time?->toIso8601String()) {
            $changes[] = 'time updated to ' . \Carbon\Carbon::parse($data['scheduled_time'])->format('l, M j \a\t g:i A');
        }
        if (isset($data['service_type']) && $data['service_type'] !== $appointment->service_type) {
            $changes[] = 'service changed to ' . str_replace('_', ' ', $data['service_type']);
        }
        if (isset($data['status']) && $data['status'] === 'cancelled') {
            $changes[] = 'appointment cancelled';
        }

        // Dog syncing is handled inside the service so it applies to every
        // matched row under a "this and future" / "all" scope, not just
        // the appointment that was directly edited.
        $this->service->update($appointment, $data, $scope, $dogIds);

        $appointment = $appointment->fresh(['dogs', 'user.clientProfile']);

        // Send notification to client if requested
        if ($notifyClient && $appointment->user) {
            $dogNames = $appointment->dogs->pluck('name')->join(' & ');
            $changeSummary = count($changes) ? implode(', ', $changes) : 'appointment details updated';
            $title = 'Appointment Updated';
            $body = "Hi {$appointment->user->name}, your appointment for {$dogNames} has been updated: {$changeSummary}.";

            app(NotificationDispatcher::class)->notify(
                $appointment->user,
                $title,
                $body,
                type: 'appointment_updates',
            );
        }

        return response()->json(['data' => $appointment]);
    }

    /**
     * Correct the actual check-in/check-out timestamps recorded for a visit
     * (e.g. a walker forgot to tap check-in/out at the right moment). This is
     * deliberately separate from update() -- it edits this one appointment
     * instance directly with no recurring-series scope handling.
     */
    public function updateTimes(Request $request, Appointment $appointment): JsonResponse
    {
        $data = $request->validate([
            'check_in_time'  => 'sometimes|nullable|date',
            'check_out_time' => 'sometimes|nullable|date',
        ]);

        $appointment->update($data);

        return response()->json(['data' => $appointment->fresh()]);
    }

    public function destroy(Request $request, Appointment $appointment): JsonResponse
    {
        $scope = $request->scope ?? 'single';
        $this->service->cancel($appointment, $scope);
        return response()->json(['message' => 'Appointment cancelled.']);
    }

    /**
     * Changes the recurrence pattern for an appointment's whole series
     * (frequency/interval/days-of-week/end condition), accepted from
     * either the parent or any child row. Regenerates every not-yet-
     * occurred occurrence under the new rule; past occurrences are
     * untouched. Separate from update()'s future_all/all scopes, which
     * shift or patch existing rows rather than re-deriving the date set.
     */
    public function updateRecurrence(Request $request, Appointment $appointment): JsonResponse
    {
        abort_unless($appointment->recurrence_rule || $appointment->recurrence_parent_id, 422, 'This appointment is not part of a recurring series.');

        $data = $request->validate([
            'frequency'        => 'required|in:daily,weekly,monthly',
            'interval'         => 'required|integer|min:1|max:52',
            'days_of_week'     => 'nullable|array',
            'days_of_week.*'   => 'string',
            'end_type'         => 'required|in:never,after,on_date',
            'end_after_count'  => 'nullable|integer|min:1|max:999',
            'end_date'         => 'nullable|date',
        ]);

        $parent = $this->service->updateRecurrence($appointment, $data);

        return response()->json(['data' => $parent->load(['dogs', 'user'])]);
    }

    public function checkIn(Request $request, Appointment $appointment): JsonResponse
    {
        if ($request->user()->role === 'team_member') {
            abort_unless($appointment->assigned_to === $request->user()->id, 403);
        }
        abort_unless($appointment->status === 'scheduled', 422, 'Appointment is not in scheduled state.');

        $appointment->update([
            'status'        => 'checked_in',
            'check_in_time' => now(),
        ]);

        // Send arrival notification unless the walker chose a silent
        // check-in (e.g. the client is home and doesn't need a ping).
        if ($request->boolean('notify', true)) {
            app(\App\Services\VisitNotificationService::class)->sendArrival($appointment);
        }

        return response()->json(['data' => $appointment->fresh()]);
    }

    public function complete(Request $request, Appointment $appointment): JsonResponse
    {
        if ($request->user()->role === 'team_member') {
            abort_unless($appointment->assigned_to === $request->user()->id, 403);
        }
        abort_unless($appointment->status === 'checked_in', 422, 'Appointment is not checked in.');

        $data = $request->validate([
            'eliminated'   => 'sometimes|boolean',
            'ate_well'     => 'sometimes|boolean',
            'drank_water'  => 'sometimes|boolean',
            'mood'         => 'sometimes|in:great,good,okay,anxious,unwell',
            'energy_level' => 'sometimes|in:high,normal,low',
            'distance_km'  => 'nullable|numeric|min:0',
            'notes'        => 'nullable|string',
            'photos'       => 'sometimes|array',
            'photos.*'     => 'file|image|max:10240',
        ]);

        // notify=false completes silently (no "walk complete" message/email),
        // mirroring the silent check-in option.
        $notify = $request->boolean('notify', true);

        $appointment->update([
            'status'         => 'completed',
            'check_out_time' => now(),
        ]);

        // Let the client know their dog is home before the full report card
        // (built and sent separately, often later the same day) goes out.
        if ($notify) try {
            app(\App\Services\VisitNotificationService::class)->sendCheckoutComplete($appointment->fresh('dogs'));
        } catch (\Throwable $e) {
            \Illuminate\Support\Facades\Log::warning('Checkout-complete notification failed', ['error' => $e->getMessage()]);
            try {
                \App\Models\ErrorLog::create([
                    'user_id'    => $appointment->user_id,
                    'type'       => 'CheckoutCompleteNotificationFailed',
                    'message'    => $e->getMessage(),
                    'context'    => ['appointment_id' => $appointment->id],
                    'created_at' => now(),
                ]);
            } catch (\Throwable $logError) {}
        }

        $photoPaths = $request->hasFile('photos')
            ? collect($request->file('photos'))
                ->map(fn($photo) => $photo->store('private/photos', 'local'))
                ->all()
            : [];

        $reportData = collect($data)->except('photos')->toArray();
        if (!empty($photoPaths)) {
            $reportData['photo_paths'] = $photoPaths;
        }

        $reportData['user_id']        = $appointment->user_id;
        $reportData['dog_ids']        = $appointment->dogs->pluck('id')->all();
        $reportData['arrival_time']   = $appointment->check_in_time;
        $reportData['departure_time'] = $appointment->check_out_time;
        $report = $appointment->visitReport()->create($reportData);

        // Auto-calculate mileage for the day using Google Maps
        try {
            $teamMemberId = Schema::hasColumn('appointments', 'assigned_to')
                ? $appointment->assigned_to
                : null;
            app(MileageService::class)->recalculateDay(
                $appointment->scheduled_time->copy()->startOfDay(),
                $teamMemberId
            );
            $report->refresh();
        } catch (\Throwable $e) {
            // Don't fail completion if mileage calc fails
            \Illuminate\Support\Facades\Log::warning('Auto-mileage calculation failed', ['error' => $e->getMessage()]);
            try {
                \App\Models\ErrorLog::create([
                    'user_id'    => $appointment->user_id,
                    'type'       => 'AutoMileageCalculationFailed',
                    'message'    => $e->getMessage(),
                    'context'    => ['appointment_id' => $appointment->id],
                    'created_at' => now(),
                ]);
            } catch (\Throwable $logError) {}
        }

        return response()->json(['data' => $report]);
    }

    public function report(Appointment $appointment): JsonResponse
    {
        return response()->json(['data' => $appointment->load('visitReport')->visitReport]);
    }

    public function updateReport(Request $request, Appointment $appointment): JsonResponse
    {
        $data = $request->validate([
            'eliminated'   => 'sometimes|boolean',
            'ate_well'     => 'sometimes|boolean',
            'drank_water'  => 'sometimes|boolean',
            'mood'         => 'sometimes|in:great,good,okay,anxious,unwell',
            'energy_level' => 'sometimes|in:high,normal,low',
            'distance_km'  => 'sometimes|nullable|numeric',
            'notes'        => 'sometimes|nullable|string',
        ]);

        $appointment->visitReport()->update($data);

        return response()->json(['data' => $appointment->visitReport]);
    }

    /**
     * Email today's schedule to the requesting admin.
     */
    public function emailSchedule(Request $request): JsonResponse
    {
        $data = $request->validate([
            'date' => 'required|date',
        ]);

        $date = Carbon::parse($data['date']);
        $admin = $request->user();

        $appointments = Appointment::with(['user.clientProfile', 'dogs'])
            ->whereDate('scheduled_time', $date)
            ->where('status', '!=', 'cancelled')
            ->orderBy('scheduled_time')
            ->get();

        if ($appointments->isEmpty()) {
            return response()->json(['message' => 'No appointments scheduled for ' . $date->format('l, F j, Y') . '.']);
        }

        $serviceLabels = [
            'walk_30' => '30-min Visit', 'walk_60' => '60-min Visit',
            'pack_hike' => 'Group Hike',
            'drop_in' => 'Drop-in', 'day_boarding' => 'Day Boarding',
            'overnight' => 'Overnight',
        ];

        // Build schedule rows
        $rows = '';
        foreach ($appointments as $appt) {
            $time = $appt->scheduled_time->setTimezone(config('app.timezone'))->format('g:i A');
            $endTime = $appt->scheduled_time->copy()->addMinutes($appt->duration_minutes)->setTimezone(config('app.timezone'))->format('g:i A');
            $client = $appt->user;
            $dogs = $appt->dogs->pluck('name')->join(', ');
            $service = $serviceLabels[$appt->service_type] ?? ucwords(str_replace('_', ' ', $appt->service_type));
            $address = $client?->clientProfile?->address ?? '';
            $city = $client?->clientProfile?->city ?? '';
            $fullAddress = trim($address . ($city ? ', ' . $city : ''));

            $rows .= '<tr>'
                . '<td style="padding:10px 12px;border-bottom:1px solid #e9e4df;font-size:14px;color:#3B2F2A;white-space:nowrap;"><strong>' . e($time) . '</strong><br><span style="color:#C8BFB6;font-size:12px;">' . e($endTime) . '</span></td>'
                . '<td style="padding:10px 12px;border-bottom:1px solid #e9e4df;font-size:14px;color:#3B2F2A;"><strong>' . e($client?->name ?? '—') . '</strong><br><span style="color:#C8BFB6;font-size:12px;">' . e($dogs) . '</span></td>'
                . '<td style="padding:10px 12px;border-bottom:1px solid #e9e4df;font-size:13px;color:#5a4a44;">' . e($service) . '</td>'
                . '<td style="padding:10px 12px;border-bottom:1px solid #e9e4df;font-size:13px;color:#5a4a44;">' . e($fullAddress) . '</td>'
                . '</tr>';
        }

        $htmlBody = '<p style="font-size:13px;color:#C8BFB6;margin:0 0 4px;">Schedule for</p>'
            . '<p style="font-size:20px;font-weight:700;color:#3B2F2A;margin:0 0 20px;">' . e($date->format('l, F j, Y')) . '</p>'
            . '<p style="font-size:14px;color:#5a4a44;margin:0 0 20px;">' . $appointments->count() . ' appointment' . ($appointments->count() !== 1 ? 's' : '') . '</p>'
            . '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">'
            . '<thead><tr style="background:#6492D8;">'
            . '<th style="padding:8px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;letter-spacing:0.5px;">Time</th>'
            . '<th style="padding:8px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;letter-spacing:0.5px;">Client</th>'
            . '<th style="padding:8px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;letter-spacing:0.5px;">Service</th>'
            . '<th style="padding:8px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;letter-spacing:0.5px;">Address</th>'
            . '</tr></thead><tbody>' . $rows . '</tbody></table>';

        $title = "Schedule — " . $date->format('M j, Y');

        app(NotificationDispatcher::class)->notify($admin, $title, strip_tags($htmlBody), $htmlBody);

        return response()->json(['message' => 'Schedule emailed to ' . $admin->email . '.']);
    }
}
