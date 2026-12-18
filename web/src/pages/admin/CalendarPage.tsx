import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Calendar, dateFnsLocalizer, Views } from 'react-big-calendar';
import withDragAndDrop from 'react-big-calendar/lib/addons/dragAndDrop';
import { format, parse, startOfWeek, getDay, endOfWeek, addDays, isBefore, startOfDay, parseISO, differenceInDays } from 'date-fns';
import 'react-big-calendar/lib/addons/dragAndDrop/styles.css';
import { enCA } from 'date-fns/locale';
import api from '@/lib/api';
import { toDateStrPacific, nowPacific } from '@/lib/date';
import { formatMoney } from '@/lib/money';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Badge, statusBadge } from '@/components/ui/Badge';
import { PageLoader } from '@/components/ui/LoadingSpinner';
import { CompleteVisitModal } from '@/components/admin/CompleteVisitModal';
import 'react-big-calendar/lib/css/react-big-calendar.css';

/** Format a Date as YYYY-MM-DDTHH:mm in local time (no UTC conversion) */
function toLocalISO(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const locales = { 'en-CA': enCA };
const localizer = dateFnsLocalizer({ format, parse, startOfWeek, getDay, locales });

const STATUS_COLORS: Record<string, string> = {
  scheduled:  '#6492D8',
  checked_in: '#C9A24D',
  completed:  '#9CA3AF',
  cancelled:  '#C8BFB6',
};

const SERVICE_TYPES = [
  { value: 'walk_30',      label: '30-Minute Visit',   defaultDuration: 30,   durations: [30] },
  { value: 'walk_60',      label: '60-Minute Visit',   defaultDuration: 60,   durations: [60] },
  { value: 'pack_hike',    label: 'Group Hike',         defaultDuration: 60,   durations: [60, 90] },
  // "Custom Visit" maps to the backend's 'drop_in' service_type — the
  // same underlying type the client-facing booking flow calls
  // "Drop-In Visit". The value here must match the DB enum exactly;
  // 'custom' was never a valid service_type and always failed to save.
  { value: 'drop_in',      label: 'Custom Visit',      defaultDuration: 0,    durations: [15, 45, 75, 90, 120] },
  { value: 'day_boarding', label: 'Day Boarding',       defaultDuration: 480,  durations: [480] },
  { value: 'overnight',    label: 'Overnight Boarding', defaultDuration: 1440, durations: [1440] },
];

const TIME_BLOCKS = [
  { value: 'early_morning', label: '6–9 AM',      startHour: 6,  endHour: 9 },
  { value: 'morning',       label: '9 AM–12 PM',  startHour: 9,  endHour: 12 },
  { value: 'midday',        label: '12–3 PM',     startHour: 12, endHour: 15 },
  { value: 'afternoon',     label: '3–6 PM',      startHour: 15, endHour: 18 },
  { value: 'evening',       label: '6–9 PM',      startHour: 18, endHour: 21 },
  { value: 'all_day',       label: 'All day',     startHour: 0,  endHour: 24 },
];

/** Services where a time-block doesn't make sense — boarding fills the
 *  whole day(s) regardless of drop-off / pick-up time. */
const FULL_DAY_SERVICES = ['day_boarding', 'overnight'];
function isFullDayService(svc: string): boolean {
  return FULL_DAY_SERVICES.includes(svc);
}

function getTimeBlock(dateTimeStr: string): string {
  if (!dateTimeStr) return 'morning';
  const hour = new Date(dateTimeStr).getHours();
  if (hour >= 18) return 'evening';
  if (hour >= 15) return 'afternoon';
  if (hour >= 12) return 'midday';
  if (hour >= 9) return 'morning';
  return 'early_morning';
}

const TIME_SLOTS: string[] = [];
for (let h = 6; h <= 21; h++) {
  for (let m = 0; m < 60; m += 15) {
    if (h === 21 && m > 0) break;
    const hh = h.toString().padStart(2, '0');
    const mm = m.toString().padStart(2, '0');
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
    TIME_SLOTS.push(`${hh}:${mm}`);
  }
}

function formatTime12(t: string): string {
  const [hStr, mStr] = t.split(':');
  const h = parseInt(hStr);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}:${mStr} ${ampm}`;
}

function formatDuration(d: number): string {
  if (d >= 1440) {
    const nights = Math.round(d / 1440);
    return nights === 1 ? '1 night (overnight)' : `${nights} nights (overnight)`;
  }
  if (d >= 480) return 'All day';
  if (d >= 60) return `${Math.floor(d / 60)}h${d % 60 ? ` ${d % 60}m` : ''}`;
  return `${d} min`;
}

/** Add minutes to a datetime-local string (YYYY-MM-DDTHH:mm), returned in the same format. */
function addMinutesToLocal(dt: string, minutes: number): string {
  const d = new Date(dt);
  if (isNaN(d.getTime())) return '';
  return toLocalISO(new Date(d.getTime() + minutes * 60_000));
}

/** Whole minutes between two datetime-local strings (end - start). Returns 0 if invalid/non-positive. */
function localMinutesBetween(start: string, end: string): number {
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  if (isNaN(s) || isNaN(e) || e <= s) return 0;
  return Math.round((e - s) / 60_000);
}

const BUFFER_MINUTES = 15;

type ScheduleWarning = {
  type: 'overlap' | 'buffer';
  clientName: string;
  time: string;
};

function getScheduleWarnings(
  assignedTo: string,
  scheduledTime: string,
  durationMinutes: number,
  appointments: any[],
  excludeId?: number,
  groupHikeId?: string,
): ScheduleWarning[] {
  if (!assignedTo || !scheduledTime || !durationMinutes) return [];

  const assignedToNum = parseInt(assignedTo);
  if (isNaN(assignedToNum)) return [];

  const newStart = new Date(scheduledTime).getTime();
  const newEnd = newStart + durationMinutes * 60_000;

  if (isNaN(newStart)) return [];

  const warnings: ScheduleWarning[] = [];

  for (const appt of appointments) {
    if (appt.id === excludeId) continue;
    if (appt.status === 'cancelled') continue;
    if (appt.assigned_admin?.id !== assignedToNum) continue;
    // Siblings on the same Group Hike are meant to be at the identical
    // time with the same walker — that's not a scheduling conflict.
    if (groupHikeId && appt.group_hike_id === groupHikeId) continue;

    const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
    const otherStart = new Date(localStr).getTime();
    const otherEnd = otherStart + appt.duration_minutes * 60_000;

    if (isNaN(otherStart)) continue;

    const clientName = appt.user?.name || 'Unknown';
    const timeLabel = formatTime12(
      `${String(new Date(otherStart).getHours()).padStart(2, '0')}:${String(new Date(otherStart).getMinutes()).padStart(2, '0')}`
    );

    // Check overlap: apptStart < otherEnd AND apptEnd > otherStart
    if (newStart < otherEnd && newEnd > otherStart) {
      warnings.push({ type: 'overlap', clientName, time: timeLabel });
      continue;
    }

    // Check buffer: gap between appointments < 15 min
    const gapAfter = otherStart - newEnd; // gap when other is after new
    const gapBefore = newStart - otherEnd; // gap when new is after other

    if ((gapAfter >= 0 && gapAfter < BUFFER_MINUTES * 60_000) ||
        (gapBefore >= 0 && gapBefore < BUFFER_MINUTES * 60_000)) {
      warnings.push({ type: 'buffer', clientName, time: timeLabel });
    }
  }

  return warnings;
}

function ScheduleWarningBanner({ warnings }: { warnings: ScheduleWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="bg-amber-50 border border-amber-300 rounded-lg px-4 py-3 space-y-1">
      {warnings.map((w, i) => (
        <p key={i} className="text-sm text-amber-800 font-medium">
          {w.type === 'overlap'
            ? `Warning: This overlaps with ${w.clientName} at ${w.time}`
            : `Warning: Less than 15 min buffer before/after ${w.clientName} at ${w.time}`}
        </p>
      ))}
    </div>
  );
}

const DAYS_OF_WEEK = [
  { value: 0, label: 'Sun' },
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
];

type RecurrencePattern = {
  enabled: boolean;
  frequency: 'daily' | 'weekly' | 'monthly';
  interval: number;
  days_of_week: number[];
  end_type: 'never' | 'after' | 'on_date';
  end_after_count: number;
  end_date: string;
};

function blankRecurrence(): RecurrencePattern {
  return {
    enabled: false,
    frequency: 'weekly',
    interval: 1,
    days_of_week: [],
    end_type: 'never',
    end_after_count: 10,
    end_date: '',
  };
}

/** Converts a stored recurrence_rule (as returned by the API) into the
 *  editable RecurrencePattern shape the form widgets are built around. */
function ruleToForm(rule: any): RecurrencePattern {
  return {
    enabled: true,
    frequency: rule?.frequency ?? 'weekly',
    interval: rule?.interval ?? 1,
    days_of_week: rule?.days_of_week ?? [],
    end_type: rule?.end_type ?? 'never',
    end_after_count: rule?.end_after_count ?? rule?.occurrences ?? 10,
    end_date: rule?.end_date ?? '',
  };
}

type NewApptForm = {
  user_id: string;
  assigned_to: string;
  dog_ids: number[];
  service_type: string;
  scheduled_time: string;
  /** Check-out date for overnight boarding stays (YYYY-MM-DD). Ignored
   *  for any other service. Derives duration_minutes when set. */
  end_date: string;
  client_time_block: string;
  duration_minutes: number;
  notes: string;
  recurrence: RecurrencePattern;
  /** Set when creating the first participant of a new Group Hike.
   *  Ignored for every other service type. */
  group_hike_name: string;
  /** Set when adding a participant to an existing Group Hike occurrence
   *  (via the roster modal's "Add Dog" button) — joins that hike instead
   *  of minting a new group_hike_id. */
  group_hike_id: string;
  /** Admin-only billing classification, never shown to the client — same
   *  purpose as a service request's approval billing: "included_in_plan"
   *  needs no further action, "charge" surfaces this appointment as an
   *  unbilled add-on on the client's Billing tab. */
  billing_type: 'included_in_plan' | 'charge';
  billing_description: string;
  billing_amount: string;
};

function blankForm(): NewApptForm {
  return {
    user_id: '',
    assigned_to: '',
    dog_ids: [],
    service_type: 'walk_60',
    scheduled_time: '',
    end_date: '',
    client_time_block: 'morning',
    duration_minutes: 60,
    notes: '',
    recurrence: blankRecurrence(),
    group_hike_name: '',
    group_hike_id: '',
    billing_type: 'included_in_plan',
    billing_description: '',
    billing_amount: '',
  };
}

type BlockForm = {
  title: string;
  location: string;
  assigned_to: string;
  scheduled_time: string;
  end_time: string;
  notes: string;
  recurrence: RecurrencePattern;
};

function blankBlockForm(): BlockForm {
  return {
    title: '',
    location: '',
    assigned_to: '',
    scheduled_time: '',
    end_time: '',
    notes: '',
    recurrence: blankRecurrence(),
  };
}

/** Compute total minutes for an overnight stay spanning `start` →
 *  `end` (inclusive of both nights). Returns 1440 minimum (single
 *  night) so the date pickers landing on the same day still book
 *  one full overnight. */
function overnightMinutes(startDate: string, endDate: string): number {
  if (!startDate) return 1440;
  if (!endDate || endDate <= startDate) return 1440;
  const ms = new Date(`${endDate}T00:00:00`).getTime() - new Date(`${startDate}T00:00:00`).getTime();
  const nights = Math.max(1, Math.round(ms / 86_400_000));
  return nights * 1440;
}

const DnDCalendar = withDragAndDrop(Calendar);

export default function AdminCalendarPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [currentDate, setCurrentDate] = useState(nowPacific());
  const [range, setRange] = useState(() => {
    const now = nowPacific();
    return { start: startOfWeek(now, { locale: enCA }), end: addDays(endOfWeek(now, { locale: enCA }), 1) };
  });
  const [selected, setSelected] = useState<any>(null);
  const [creatingAppt, setCreatingAppt] = useState(false);
  const [newForm, setNewForm] = useState<NewApptForm>(blankForm());
  const [createError, setCreateError] = useState('');

  // Group Hike roster (shows all participants sharing a group_hike_id
  // for one occurrence, clicked from the collapsed calendar tile)
  const [hikeRoster, setHikeRoster] = useState<any>(null);

  // Editing the shared time/duration for every participant in a hike
  // occurrence at once -- each participant is its own Appointment row with
  // its own id, so saving fires one PATCH per participant.
  const [editingHikeTime, setEditingHikeTime] = useState(false);
  const [hikeTimeForm, setHikeTimeForm] = useState<{ scheduled_time: string; duration_minutes: number } | null>(null);
  const [hikeTimeError, setHikeTimeError] = useState('');

  // Non-client calendar blocks
  const [creatingBlock, setCreatingBlock] = useState(false);
  const [newBlockForm, setNewBlockForm] = useState<BlockForm>(blankBlockForm());
  const [createBlockError, setCreateBlockError] = useState('');
  const [selectedBlock, setSelectedBlock] = useState<any>(null);
  const [editingBlock, setEditingBlock] = useState(false);
  const [editBlockForm, setEditBlockForm] = useState<BlockForm | null>(null);
  const [editBlockError, setEditBlockError] = useState('');
  const [deleteBlockConfirm, setDeleteBlockConfirm] = useState<{ id: number; hasRecurrence: boolean } | null>(null);
  const [blockScopePrompt, setBlockScopePrompt] = useState<{ id: number; payload: any } | null>(null);

  // Drag-and-drop confirm
  const [dragPending, setDragPending] = useState<{ appointment: any; newStart: Date; newEnd: Date } | null>(null);

  // Edit appointment
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<any>(null);
  const [editError, setEditError] = useState('');

  // Editing a recurring series' pattern (frequency/interval/days/end
  // condition) -- distinct from the single-occurrence edit form above.
  const [editingRecurrence, setEditingRecurrence] = useState(false);
  const [recurrenceForm, setRecurrenceForm] = useState<RecurrencePattern | null>(null);
  const [recurrenceError, setRecurrenceError] = useState('');
  const [recurrenceTargetId, setRecurrenceTargetId] = useState<number | null>(null);

  // "Send Update?" prompt after save
  const [notifyPrompt, setNotifyPrompt] = useState<{ appointmentId: number; payload: any } | null>(null);

  // Scope prompt for recurring edits: "just this one" or "all future"
  const [scopePrompt, setScopePrompt] = useState<{ appointmentId: number; payload: any; isRecurring: boolean } | null>(null);

  // Delete appointment
  const [deleteConfirm, setDeleteConfirm] = useState<{ id: number; hasRecurrence: boolean } | null>(null);

  // Visit completion (modal itself lives in CompleteVisitModal, shared with DashboardPage)
  const [completing, setCompleting] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['admin-appointments', range],
    queryFn: () =>
      api.get('/admin/appointments', {
        params: {
          start: toLocalISO(range.start),
          end: toLocalISO(range.end),
        },
      }).then(r => r.data.data),
  });

  const { data: blocksData } = useQuery({
    queryKey: ['admin-calendar-blocks', range],
    queryFn: () =>
      api.get('/admin/calendar-blocks', {
        params: {
          start: toLocalISO(range.start),
          end: toLocalISO(range.end),
        },
      }).then(r => r.data.data),
  });

  // Load clients for new appointment form
  const { data: clientsData } = useQuery({
    queryKey: ['admin-clients-calendar'],
    queryFn: () => api.get('/admin/clients').then(r => r.data.data),
    enabled: creatingAppt,
  });

  // Stripe products for the billing quick-pick, same source as the
  // Service Requests approve flow
  const { data: stripeProducts } = useQuery({
    queryKey: ['stripe-products'],
    queryFn: () => api.get('/admin/stripe/products').then(r => r.data.data ?? []),
    enabled: creatingAppt,
  });

  // Load team members (admin users)
  const { data: teamMembers } = useQuery({
    queryKey: ['admin-team'],
    queryFn: () => api.get('/admin/team').then(r => r.data.data),
  });

  // Load dog birthdays
  const { data: birthdaysData } = useQuery({
    queryKey: ['admin-dog-birthdays'],
    queryFn: () => api.get('/admin/dogs/birthdays').then(r => r.data.data),
  });

  // Scheduling status for current week
  const weekStart = format(startOfWeek(currentDate, { locale: enCA }), 'yyyy-MM-dd');
  const { data: schedulingData } = useQuery({
    queryKey: ['scheduling-status', weekStart],
    queryFn: () => api.get('/admin/appointments/scheduling-status', { params: { week_start: weekStart } }).then(r => r.data),
  });

  // Load dogs for selected client
  const selectedClientId = newForm.user_id ? parseInt(newForm.user_id) : null;
  const { data: clientDetail } = useQuery({
    queryKey: ['admin-client-dogs', selectedClientId],
    queryFn: () => api.get(`/admin/clients/${selectedClientId}`).then(r => r.data.data),
    enabled: !!selectedClientId,
  });
  const clientDogs: any[] = (clientDetail?.dogs ?? []).filter((d: any) => d.is_active);

  const [checkInError, setCheckInError] = useState('');
  const [calSuccess, setCalSuccess] = useState('');
  const checkIn = useMutation({
    mutationFn: ({ id, notify = true }: { id: number; notify?: boolean }) => api.post(`/admin/appointments/${id}/check-in`, { notify }),
    onSuccess: (_res, vars) => { qc.invalidateQueries({ queryKey: ['admin-appointments'] }); setSelected(null); setHikeRoster(null); setCheckInError(''); setCalSuccess(vars.notify === false ? 'Checked in silently' : 'Checked in!'); setTimeout(() => setCalSuccess(''), 2500); },
    onError: (err: any) => { setCheckInError(err.response?.data?.message || 'Check-in failed.'); },
  });

  const createAppointment = useMutation({
    mutationFn: (payload: object) => api.post('/admin/appointments', payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-appointments'] });
      setCreatingAppt(false);
      setNewForm(blankForm());
      setCreateError('');
      setHikeRoster(null);
    },
    onError: (err: any) => {
      setCreateError(err.response?.data?.message ?? 'Failed to create appointment.');
    },
  });

  const updateHikeTime = useMutation({
    mutationFn: ({ participantIds, payload }: { participantIds: number[]; payload: any }) =>
      Promise.all(participantIds.map(id => api.patch(`/admin/appointments/${id}`, payload))),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-appointments'] });
      setEditingHikeTime(false);
      setHikeTimeForm(null);
      setHikeTimeError('');
      setHikeRoster(null);
      setCalSuccess('Group hike updated.'); setTimeout(() => setCalSuccess(''), 2500);
    },
    onError: (err: any) => {
      setHikeTimeError(err.response?.data?.message ?? 'Failed to update one or more participants.');
    },
  });

  const updateAppointment = useMutation({
    mutationFn: ({ id, ...payload }: any) => api.patch(`/admin/appointments/${id}`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-appointments'] });
      setEditing(false);
      setEditForm(null);
      setEditError('');
      setDragPending(null);
    },
    onError: (err: any) => {
      setEditError(err.response?.data?.message ?? 'Failed to update appointment.');
    },
  });

  const updateRecurrence = useMutation({
    mutationFn: ({ id, ...payload }: any) => api.patch(`/admin/appointments/${id}/recurrence`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-appointments'] });
      setEditingRecurrence(false);
      setRecurrenceForm(null);
      setRecurrenceError('');
      setRecurrenceTargetId(null);
      setSelected(null);
      setHikeRoster(null);
      setCalSuccess('Recurring schedule updated.'); setTimeout(() => setCalSuccess(''), 2500);
    },
    onError: (err: any) => {
      setRecurrenceError(err.response?.data?.message ?? 'Failed to update recurring schedule.');
    },
  });

  const deleteAppointment = useMutation({
    mutationFn: ({ id, scope }: { id: number; scope: string }) => api.delete(`/admin/appointments/${id}`, { data: { scope } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-appointments'] });
      setSelected(null);
      setDeleteConfirm(null);
      setHikeRoster(null);
      setCalSuccess('Appointment deleted.'); setTimeout(() => setCalSuccess(''), 2500);
    },
  });

  const createBlock = useMutation({
    mutationFn: (payload: object) => api.post('/admin/calendar-blocks', payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-calendar-blocks'] });
      setCreatingBlock(false);
      setNewBlockForm(blankBlockForm());
      setCreateBlockError('');
    },
    onError: (err: any) => setCreateBlockError(err.response?.data?.message ?? 'Failed to create block.'),
  });

  const updateBlock = useMutation({
    mutationFn: ({ id, ...payload }: any) => api.patch(`/admin/calendar-blocks/${id}`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-calendar-blocks'] });
      setEditingBlock(false);
      setEditBlockForm(null);
      setEditBlockError('');
      setSelectedBlock(null);
      setCalSuccess('Block updated.'); setTimeout(() => setCalSuccess(''), 2500);
    },
    onError: (err: any) => setEditBlockError(err.response?.data?.message ?? 'Failed to update block.'),
  });

  const deleteBlock = useMutation({
    mutationFn: ({ id, scope }: { id: number; scope: string }) => api.delete(`/admin/calendar-blocks/${id}`, { data: { scope } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-calendar-blocks'] });
      setSelectedBlock(null);
      setDeleteBlockConfirm(null);
      setCalSuccess('Block deleted.'); setTimeout(() => setCalSuccess(''), 2500);
    },
  });

  const [emailMsg, setEmailMsg] = useState('');
  const emailSchedule = useMutation({
    mutationFn: (date: string) => api.post('/admin/appointments/email-schedule', { date }),
    onSuccess: (res) => { setEmailMsg(res.data.message); setTimeout(() => setEmailMsg(''), 4000); },
    onError: (err: any) => { setEmailMsg(err.response?.data?.message || 'Failed to send.'); setTimeout(() => setEmailMsg(''), 4000); },
  });

  const exportCalendarCSV = () => {
    const visible = (data ?? []).filter((a: any) => a.status !== 'cancelled');
    if (!visible.length) return;
    const headers = ['Date', 'Time', 'End', 'Client', 'Dogs', 'Service', 'Address', 'Status'];
    const rows = visible.map((a: any) => {
      const localStr = a.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
      const d = new Date(localStr);
      const end = new Date(d.getTime() + a.duration_minutes * 60_000);
      const addr = a.user?.client_profile?.address || a.user?.clientProfile?.address || '';
      const city = a.user?.client_profile?.city || a.user?.clientProfile?.city || '';
      return [
        format(d, 'yyyy-MM-dd'),
        format(d, 'h:mm a'),
        format(end, 'h:mm a'),
        a.user?.name || '',
        a.dogs?.map((dog: any) => dog.name).join(', ') || '',
        (a.service_type === 'walk_30' ? '30-Minute Visit' : a.service_type === 'walk_60' ? '60-Minute Visit' : a.service_type === 'pack_hike' ? 'Group Hike' : a.service_type === 'drop_in' ? 'Custom Visit' : a.service_type?.replace(/_/g, ' ')) || '',
        [addr, city].filter(Boolean).join(', '),
        a.status,
      ];
    });
    const csv = [headers, ...rows].map(r => r.map((c: string) => `"${c}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `schedule-${format(range.start, 'yyyy-MM-dd')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportCalendarPDF = () => {
    const visible = (data ?? []).filter((a: any) => a.status !== 'cancelled');
    if (!visible.length) return;
    const printWin = window.open('', '_blank');
    if (!printWin) return;
    let tableRows = '';
    visible.forEach((a: any) => {
      const localStr = a.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
      const d = new Date(localStr);
      const end = new Date(d.getTime() + a.duration_minutes * 60_000);
      const addr = a.user?.client_profile?.address || a.user?.clientProfile?.address || '';
      const city = a.user?.client_profile?.city || a.user?.clientProfile?.city || '';
      tableRows += `<tr>
        <td>${format(d, 'EEE, MMM d')}</td>
        <td>${format(d, 'h:mm a')} – ${format(end, 'h:mm a')}</td>
        <td>${a.user?.name || '—'}</td>
        <td>${a.dogs?.map((dog: any) => dog.name).join(', ') || ''}</td>
        <td>${a.service_type === 'walk_30' ? '30-Minute Visit' : a.service_type === 'walk_60' ? '60-Minute Visit' : a.service_type === 'pack_hike' ? 'Group Hike' : a.service_type === 'drop_in' ? 'Custom Visit' : (a.service_type || '').replace(/_/g, ' ')}</td>
        <td>${[addr, city].filter(Boolean).join(', ')}</td>
      </tr>`;
    });
    printWin.document.write(`<!DOCTYPE html><html><head><title>Schedule</title>
      <style>body{font-family:Arial,sans-serif;padding:20px;color:#3B2F2A;}
      h1{font-size:18px;margin-bottom:4px;}
      p{font-size:13px;color:#888;margin:0 0 16px;}
      table{width:100%;border-collapse:collapse;font-size:12px;}
      th{background:#6492D8;color:#fff;padding:8px;text-align:left;text-transform:uppercase;font-size:10px;letter-spacing:0.5px;}
      td{padding:8px;border-bottom:1px solid #e9e4df;}</style></head><body>
      <h1>The Pupper Club — Schedule</h1>
      <p>${format(range.start, 'MMM d, yyyy')} – ${format(range.end, 'MMM d, yyyy')}</p>
      <table><thead><tr><th>Date</th><th>Time</th><th>Client</th><th>Dogs</th><th>Service</th><th>Address</th></tr></thead>
      <tbody>${tableRows}</tbody></table></body></html>`);
    printWin.document.close();
    printWin.print();
  };

  const handleDragDrop = useCallback(({ event, start, end }: any) => {
    if (isBefore(start, nowPacific())) return; // don't allow moving to the past
    if (event.resource?._isBlock) {
      const durationMin = Math.round((end.getTime() - start.getTime()) / 60_000);
      updateBlock.mutate({ id: event.resource.id, scheduled_time: toLocalISO(start), duration_minutes: durationMin });
      return;
    }
    const appt = event.resource;
    if (appt.status === 'completed' || appt.status === 'cancelled') return;
    setDragPending({ appointment: appt, newStart: start, newEnd: end });
  }, [updateBlock]);

  const confirmDrag = () => {
    if (!dragPending) return;
    const { appointment, newStart, newEnd } = dragPending;
    const durationMin = Math.round((newEnd.getTime() - newStart.getTime()) / 60_000);
    const payload: any = {
      id: appointment.id,
      scheduled_time: toLocalISO(newStart),
      // Boarding services keep 'all_day'; everything else derives a
      // block from the new start hour.
      client_time_block: isFullDayService(appointment.service_type)
        ? 'all_day'
        : getTimeBlock(toLocalISO(newStart)),
      duration_minutes: durationMin,
    };
    // Show notify prompt instead of saving directly
    setNotifyPrompt({ appointmentId: appointment.id, payload });
    setDragPending(null);
  };

  /**
   * Opens the "edit recurring schedule" form for an appointment, loading
   * the pattern from wherever it actually lives: the rule is only ever
   * stored on the series' parent row, so if the clicked appointment is a
   * child occurrence its own recurrence_rule is null and the parent has
   * to be fetched first.
   */
  const openEditRecurrence = async (appt: any) => {
    setRecurrenceError('');
    setRecurrenceTargetId(appt.id);
    if (appt.recurrence_rule) {
      setRecurrenceForm(ruleToForm(appt.recurrence_rule));
      setEditingRecurrence(true);
      return;
    }
    if (appt.recurrence_parent_id) {
      try {
        const res = await api.get(`/admin/appointments/${appt.recurrence_parent_id}`);
        setRecurrenceForm(ruleToForm(res.data.data.recurrence_rule));
        setEditingRecurrence(true);
      } catch {
        setRecurrenceError('Could not load the recurring schedule.');
      }
    }
  };

  const handleRecurrenceSave = () => {
    if (!recurrenceForm || recurrenceTargetId == null) return;
    updateRecurrence.mutate({
      id: recurrenceTargetId,
      frequency: recurrenceForm.frequency,
      interval: recurrenceForm.interval,
      days_of_week: recurrenceForm.frequency === 'weekly' ? recurrenceForm.days_of_week : undefined,
      end_type: recurrenceForm.end_type,
      end_after_count: recurrenceForm.end_type === 'after' ? recurrenceForm.end_after_count : undefined,
      end_date: recurrenceForm.end_type === 'on_date' ? recurrenceForm.end_date : undefined,
    });
  };

  const handleEditSave = () => {
    if (!editForm) return;
    const payload: any = {
      service_type: editForm.service_type,
      duration_minutes: editForm.duration_minutes,
      scheduled_time: editForm.scheduled_time,
      client_time_block: isFullDayService(editForm.service_type)
        ? 'all_day'
        : getTimeBlock(editForm.scheduled_time),
      notes: editForm.notes || null,
      dog_ids: editForm.dog_ids,
    };
    if (editForm.assigned_to !== undefined) {
      payload.assigned_to = editForm.assigned_to || null;
    }
    // A retroactive fix to a completed visit only ever applies to that one
    // visit -- skip the series scope prompt so it can't spill onto others.
    const isRecurring = editForm.status !== 'completed'
      && !!(editForm.recurrence_rule || editForm.recurrence_parent_id);
    setEditing(false);
    if (isRecurring) {
      // Ask scope first, then notify
      setScopePrompt({ appointmentId: editForm.id, payload, isRecurring: true });
    } else {
      // Go straight to notify prompt
      setNotifyPrompt({ appointmentId: editForm.id, payload });
    }
  };

  const handleScopeDecision = (scope: 'single' | 'future_all' | 'all') => {
    if (!scopePrompt) return;
    const { appointmentId, payload } = scopePrompt;
    setScopePrompt(null);
    setNotifyPrompt({ appointmentId, payload: { ...payload, scope } });
  };

  const handleNotifyDecision = (sendNotification: boolean) => {
    if (!notifyPrompt) return;
    const { appointmentId, payload } = notifyPrompt;
    updateAppointment.mutate({ ...payload, id: appointmentId, notify_client: sendNotification });
    setNotifyPrompt(null);
  };

  const handleCreate = () => {
    setCreateError('');
    const payload: any = {
      user_id:           parseInt(newForm.user_id),
      assigned_to:       newForm.assigned_to ? parseInt(newForm.assigned_to) : undefined,
      dog_ids:           newForm.dog_ids,
      service_type:      newForm.service_type,
      scheduled_time:    newForm.scheduled_time,
      client_time_block: newForm.client_time_block,
      duration_minutes:  newForm.duration_minutes,
      notes:             newForm.notes || undefined,
      billing_type:        newForm.billing_type,
      billing_description: newForm.billing_type === 'charge' ? newForm.billing_description || undefined : undefined,
      billing_amount:      newForm.billing_type === 'charge' ? (parseFloat(newForm.billing_amount) || 0) : undefined,
    };
    if (newForm.service_type === 'pack_hike') {
      if (newForm.group_hike_id) {
        payload.group_hike_id = newForm.group_hike_id;
      } else if (newForm.group_hike_name) {
        payload.group_hike_name = newForm.group_hike_name;
      }
    }
    if (newForm.recurrence.enabled) {
      payload.recurrence = {
        frequency:       newForm.recurrence.frequency,
        interval:        newForm.recurrence.interval,
        days_of_week:    newForm.recurrence.frequency === 'weekly' ? newForm.recurrence.days_of_week : undefined,
        end_type:        newForm.recurrence.end_type,
        end_after_count: newForm.recurrence.end_type === 'after' ? newForm.recurrence.end_after_count : undefined,
        end_date:        newForm.recurrence.end_type === 'on_date' ? newForm.recurrence.end_date : undefined,
      };
    }
    createAppointment.mutate(payload);
  };

  const handleCreateBlock = () => {
    setCreateBlockError('');
    const duration = localMinutesBetween(newBlockForm.scheduled_time, newBlockForm.end_time);
    if (duration <= 0) {
      setCreateBlockError('End time must be after start time.');
      return;
    }
    const payload: any = {
      title:             newBlockForm.title,
      location:          newBlockForm.location || undefined,
      assigned_to:       newBlockForm.assigned_to ? parseInt(newBlockForm.assigned_to) : undefined,
      scheduled_time:    newBlockForm.scheduled_time,
      duration_minutes:  duration,
      notes:             newBlockForm.notes || undefined,
    };
    if (newBlockForm.recurrence.enabled) {
      payload.recurrence = {
        frequency:       newBlockForm.recurrence.frequency,
        interval:        newBlockForm.recurrence.interval,
        days_of_week:    newBlockForm.recurrence.frequency === 'weekly' ? newBlockForm.recurrence.days_of_week : undefined,
        end_type:        newBlockForm.recurrence.end_type,
        end_after_count: newBlockForm.recurrence.end_type === 'after' ? newBlockForm.recurrence.end_after_count : undefined,
        end_date:        newBlockForm.recurrence.end_type === 'on_date' ? newBlockForm.recurrence.end_date : undefined,
      };
    }
    createBlock.mutate(payload);
  };

  const handleEditBlockSave = () => {
    if (!editBlockForm || !selectedBlock) return;
    setEditBlockError('');
    const duration = localMinutesBetween(editBlockForm.scheduled_time, editBlockForm.end_time);
    if (duration <= 0) {
      setEditBlockError('End time must be after start time.');
      return;
    }
    const payload: any = {
      title:             editBlockForm.title,
      location:          editBlockForm.location || null,
      assigned_to:       editBlockForm.assigned_to ? parseInt(editBlockForm.assigned_to) : null,
      scheduled_time:    editBlockForm.scheduled_time,
      duration_minutes:  duration,
      notes:             editBlockForm.notes || null,
    };
    const isRecurring = !!(selectedBlock.recurrence_rule || selectedBlock.recurrence_parent_id);
    if (isRecurring) {
      setBlockScopePrompt({ id: selectedBlock.id, payload });
      return;
    }
    updateBlock.mutate({ id: selectedBlock.id, ...payload });
  };

  const handleBlockScopeDecision = (scope: 'single' | 'future_all' | 'all') => {
    if (!blockScopePrompt) return;
    const { id, payload } = blockScopePrompt;
    setBlockScopePrompt(null);
    updateBlock.mutate({ id, ...payload, scope });
  };

  const toggleDog = (dogId: number) => {
    setNewForm(f => ({
      ...f,
      dog_ids: f.dog_ids.includes(dogId)
        ? f.dog_ids.filter(id => id !== dogId)
        : [...f.dog_ids, dogId],
    }));
  };

  // Cancelled appointments this week. Dismissal is persisted on the
  // appointment itself (cancellation_dismissed) rather than localStorage --
  // the old per-browser/per-week local storage meant a dismissal on one
  // device (or in a past week's view) didn't stick anywhere else, so a
  // cancelled walk could keep reappearing.
  const dismissCancellationMutation = useMutation({
    mutationFn: (id: number) => api.post(`/admin/appointments/${id}/dismiss-cancellation`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-appointments'] }),
  });

  const dismissCancellation = (id: number) => dismissCancellationMutation.mutate(id);

  const dismissAllCancellations = (ids: number[]) => {
    Promise.all(ids.map(id => api.post(`/admin/appointments/${id}/dismiss-cancellation`)))
      .then(() => qc.invalidateQueries({ queryKey: ['admin-appointments'] }));
  };

  const visibleCancellations = useMemo(() => {
    const weekStart = startOfWeek(currentDate, { weekStartsOn: 1 });
    const weekEnd = endOfWeek(currentDate, { weekStartsOn: 1 });
    return (data ?? []).filter((appt: any) => {
      if (appt.status !== 'cancelled' || appt.cancellation_dismissed) return false;
      const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
      const d = new Date(localStr);
      return d >= weekStart && d <= weekEnd;
    });
  }, [data, currentDate]);

  const activeAppointments = (data ?? []).filter((appt: any) => appt.status !== 'cancelled');

  // Group hike participants (each their own Appointment row) collapse into
  // a single calendar tile per occurrence, keyed by hike + exact time —
  // a recurring hike's group_hike_id is shared across every week, so the
  // time has to be part of the key too or every occurrence would merge.
  const soloAppointments: any[] = [];
  const hikeGroups = new Map<string, any[]>();
  for (const appt of activeAppointments) {
    if (appt.service_type === 'pack_hike' && appt.group_hike_id) {
      const key = `${appt.group_hike_id}__${appt.scheduled_time}`;
      if (!hikeGroups.has(key)) hikeGroups.set(key, []);
      hikeGroups.get(key)!.push(appt);
    } else {
      soloAppointments.push(appt);
    }
  }

  const appointmentEvents = soloAppointments.map((appt: any) => {
    // Parse as local time — strip trailing Z/offset so JS doesn't convert from UTC
    const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
    const start = new Date(localStr);
    // Day boarding has a real drop-off/pick-up window, so it renders like a
    // normal timed appointment (showing hours) rather than an all-day
    // banner — unlike overnight boarding, which genuinely spans days.
    const fullDay = appt.service_type === 'overnight';
    const end = fullDay
      ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + Math.round(appt.duration_minutes / 1440) || 1)
      : new Date(start.getTime() + appt.duration_minutes * 60_000);
    return {
      id: appt.id,
      title: `${appt.user?.name} — ${appt.dogs?.map((d: any) => d.name).join(', ')}`,
      start,
      end,
      allDay: fullDay,
      resource: appt,
    };
  });

  const hikeEvents = Array.from(hikeGroups.entries()).map(([key, participants]) => {
    const first = participants[0];
    const localStr = first.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
    const start = new Date(localStr);
    const end = new Date(start.getTime() + first.duration_minutes * 60_000);
    const dogCount = participants.reduce((sum: number, a: any) => sum + (a.dogs?.length ?? 0), 0);
    const name = first.group_hike_name || 'Group Hike';
    return {
      id: `hike-${key}`,
      title: `${name} — ${dogCount} dog${dogCount === 1 ? '' : 's'}`,
      start,
      end,
      allDay: false,
      resource: {
        _isGroupHike: true,
        group_hike_id: first.group_hike_id,
        group_hike_name: first.group_hike_name,
        scheduled_time: first.scheduled_time,
        duration_minutes: first.duration_minutes,
        assigned_to: first.assigned_to,
        assigned_admin: first.assigned_admin,
        client_time_block: first.client_time_block,
        participants,
      },
    };
  });

  // Birthday events for calendar
  const birthdayEvents = (birthdaysData ?? []).map((b: any) => {
    const bday = parseISO(b.next_birthday);
    return {
      id: `bday-${b.id}`,
      title: `${b.name}'s Birthday (${b.turning_age}!)`,
      start: bday,
      end: bday,
      allDay: true,
      resource: { _isBirthday: true, ...b },
    };
  });

  // Non-client calendar blocks (personal time, off-site errands, etc.)
  const blockEvents = (blocksData ?? []).map((block: any) => {
    const localStr = block.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
    const start = new Date(localStr);
    const end = new Date(start.getTime() + block.duration_minutes * 60_000);
    return {
      id: `block-${block.id}`,
      title: block.title,
      start,
      end,
      allDay: false,
      resource: { _isBlock: true, ...block },
    };
  });

  const events = [...appointmentEvents, ...hikeEvents, ...birthdayEvents, ...blockEvents];

  const today = startOfDay(nowPacific());

  const dayPropGetter = useCallback((date: Date) => {
    if (isBefore(date, today)) {
      return { style: { backgroundColor: '#f0ede8', opacity: 0.6 } };
    }
    return {};
  }, []);

  // Schedule overlap/buffer warnings for the new appointment form
  const newFormWarnings = useMemo(() => getScheduleWarnings(
    newForm.assigned_to,
    newForm.scheduled_time,
    newForm.duration_minutes,
    data ?? [],
    undefined,
    newForm.group_hike_id || undefined,
  ), [newForm.assigned_to, newForm.scheduled_time, newForm.duration_minutes, data, newForm.group_hike_id]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h1 className="page-title">Calendar</h1>
        <div className="flex items-center gap-2 flex-wrap">
          <Button size="sm" variant="secondary" onClick={() => emailSchedule.mutate(format(currentDate, 'yyyy-MM-dd'))} disabled={emailSchedule.isPending}>
            {emailSchedule.isPending ? 'Sending...' : 'Email Today\'s Schedule'}
          </Button>
          <Button size="sm" variant="secondary" onClick={exportCalendarCSV}>Export CSV</Button>
          <Button size="sm" variant="secondary" onClick={exportCalendarPDF}>Export PDF</Button>
          <Button size="sm" variant="secondary" onClick={() => { setCreatingBlock(true); setCreateBlockError(''); }}>
            + New Block
          </Button>
          <Button size="sm" onClick={() => { setCreatingAppt(true); setCreateError(''); }}>
            + New Appointment
          </Button>
        </div>
      </div>
      {emailMsg && (
        <div className="bg-green-50 border border-green-200 rounded-lg px-4 py-2 text-sm text-green-700 font-medium">{emailMsg}</div>
      )}

      {/* Scheduling Status Dashboard */}
      <SchedulingDashboard
        data={schedulingData}
        onSchedule={(userId: number) => {
          const f = blankForm();
          f.user_id = String(userId);
          setNewForm(f);
          setCreateError('');
          setCreatingAppt(true);
        }}
      />

      {/* Cancellation Notices */}
      {visibleCancellations.length > 0 && (
        <Card padding="none">
          <div className="px-5 py-3 bg-red-50 border-b border-red-100 flex items-center justify-between gap-2">
            <span className="text-red-500 font-semibold text-sm">Cancellations This Week ({visibleCancellations.length})</span>
            <button
              onClick={() => dismissAllCancellations(visibleCancellations.map((a: any) => a.id))}
              className="text-xs text-red-400 hover:text-red-600 underline"
            >
              Dismiss all
            </button>
          </div>
          <div className="divide-y divide-cream">
            {visibleCancellations.map((appt: any) => {
              const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
              const d = new Date(localStr);
              return (
                <div key={appt.id} className="flex items-center gap-4 px-5 py-3">
                  <div className="h-8 w-8 rounded-full bg-red-100 text-red-500 flex items-center justify-center text-xs font-bold flex-shrink-0">
                    {appt.user?.name?.charAt(0)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <span className="text-sm font-semibold text-espresso">{appt.user?.name}</span>
                    <span className="text-sm text-taupe ml-2">
                      {appt.dogs?.map((d: any) => d.name).join(', ')}
                    </span>
                  </div>
                  <div className="text-sm text-taupe flex-shrink-0">
                    {format(d, 'EEE, MMM d')} at {format(d, 'h:mm a')}
                  </div>
                  <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-600">
                    Cancelled
                  </span>
                  <button
                    onClick={() => dismissCancellation(appt.id)}
                    className="text-taupe hover:text-espresso text-lg leading-none flex-shrink-0"
                    title="Dismiss"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {isLoading ? <PageLoader /> : (
        <Card padding="none" className="overflow-hidden">
          <DnDCalendar
            localizer={localizer}
            events={events}
            date={currentDate}
            onNavigate={(newDate: Date) => {
              setCurrentDate(newDate);
              const weekStart = startOfWeek(newDate, { locale: enCA });
              const weekEnd = addDays(endOfWeek(newDate, { locale: enCA }), 1);
              setRange({ start: weekStart, end: weekEnd });
            }}
            defaultView={Views.WEEK}
            step={15}
            timeslots={4}
            min={new Date(1970, 0, 1, 6, 0)}
            max={new Date(1970, 0, 1, 21, 0)}
            style={{ height: 600, padding: 16 }}
            onRangeChange={(r: any) => {
              if (Array.isArray(r)) {
                setRange({ start: r[0], end: addDays(r[r.length - 1], 1) });
              } else {
                setRange({ start: r.start, end: r.end });
              }
            }}
            selectable
            onSelectSlot={(slotInfo: any) => {
              const f = blankForm();
              f.scheduled_time = toLocalISO(slotInfo.start);
              setNewForm(f);
              setCreateError('');
              setCreatingAppt(true);
            }}
            onSelectEvent={(e: any) => {
              if (e.resource?._isBirthday) {
                navigate(`/admin/clients/${e.resource.user_id}`);
                return;
              }
              if (e.resource?._isBlock) {
                setSelectedBlock(e.resource);
                return;
              }
              if (e.resource?._isGroupHike) {
                setHikeRoster(e.resource);
                return;
              }
              setSelected(e.resource);
            }}
            onEventDrop={handleDragDrop}
            onEventResize={handleDragDrop}
            resizable
            draggableAccessor={(event: any) => !event.resource?._isBirthday && !event.resource?._isGroupHike && !isBefore(event.start, today)}
            dayPropGetter={dayPropGetter}
            eventPropGetter={(e: any) => {
              if (e.resource?._isBirthday) {
                return {
                  style: {
                    backgroundColor: '#C9A24D',
                    borderRadius: 6,
                    border: 'none',
                    color: 'white',
                    fontSize: 12,
                    fontWeight: 600,
                  },
                };
              }
              if (e.resource?._isBlock) {
                const blockAssigneeColor = e.resource.assigned_admin?.color;
                return {
                  style: {
                    backgroundColor: blockAssigneeColor || '#3B2F2A',
                    borderRadius: 6,
                    border: 'none',
                    color: '#F6F3EE',
                    fontSize: 12,
                    backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,0.06) 0, rgba(255,255,255,0.06) 6px, transparent 6px, transparent 12px)',
                  },
                };
              }
              if (e.resource?._isGroupHike) {
                return {
                  style: {
                    backgroundColor: e.resource.assigned_admin?.color || '#C9A24D',
                    borderRadius: 6,
                    border: '1px solid #3B2F2A',
                    color: e.resource.assigned_admin?.color ? 'white' : '#3B2F2A',
                    fontSize: 12,
                    fontWeight: 600,
                  },
                };
              }
              let bg = '#6492D8'; // blue for regular visits
              let textColor = 'white';
              if (e.resource.service_type === 'day_boarding') {
                bg = '#C8BFB6'; // taupe
                textColor = '#3B2F2A';
              } else if (e.resource.service_type === 'overnight') {
                bg = '#F6F3EE'; // cream
                textColor = '#3B2F2A';
              } else if (e.resource.service_type === 'pack_hike') {
                bg = '#C9A24D'; // gold
                textColor = '#3B2F2A'; // espresso, for legibility on gold
              }
              // A team member's assigned colour (set on the Team page)
              // takes priority over the service-type default so their
              // appointments are recognizable at a glance regardless of
              // visit type.
              const assigneeColor = e.resource.assigned_admin?.color;
              if (assigneeColor) {
                bg = assigneeColor;
                textColor = 'white';
              }
              // Past appointments that elapsed without a check-in/completion
              // read as history at a glance — dim to grey normally, or just
              // fade a custom assignee colour so their identity still shows.
              const isElapsed =
                e.resource.status === 'scheduled' && e.start < nowPacific();
              if (isElapsed && !assigneeColor) {
                bg = '#9CA3AF';
                textColor = 'white';
              }
              return {
                style: {
                  backgroundColor: bg,
                  borderRadius: 6,
                  border: e.resource.service_type === 'overnight' && !assigneeColor ? '1px solid #C8BFB6' : 'none',
                  color: textColor,
                  fontSize: 12,
                  opacity: isElapsed ? 0.75 : 1,
                },
              };
            }}
          />
        </Card>
      )}

      {/* Today's Appointments */}
      {calSuccess && (
        <div className="bg-green-50 border border-green-200 rounded-lg px-4 py-2 text-sm text-green-700 font-medium">{calSuccess}</div>
      )}
      {checkInError && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2 text-sm text-red-700">{checkInError}</div>
      )}
      <TodaysAppointments
        appointments={data ?? []}
        onCheckIn={(id: number, notify: boolean) => { setCheckInError(''); checkIn.mutate({ id, notify }); }}
        checkInPending={checkIn.isPending}
        onSelect={(appt: any) => setSelected(appt)}
      />

      {/* Upcoming Birthdays */}
      <UpcomingBirthdays birthdays={birthdaysData ?? []} />

      {/* Visit History */}
      <VisitHistory />

      {/* Appointment detail modal */}
      <Modal open={!!selected && !completing && !editing} onClose={() => setSelected(null)} title="Appointment" size="lg">
        {selected && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <button className="font-semibold text-espresso hover:text-gold transition-colors text-left" onClick={() => { setSelected(null); navigate(`/admin/clients/${selected.user_id}`); }}>{selected.user?.name}</button>
                <div className="text-sm text-taupe flex flex-wrap gap-x-2">
                  {selected.dogs?.map((d: any, i: number) => (
                    <span key={d.id}>
                      <button className="hover:text-gold transition-colors underline" onClick={() => { setSelected(null); navigate(`/admin/clients/${selected.user_id}?dog=${d.id}`); }}>{d.name}</button>
                      {i < selected.dogs.length - 1 && ','}
                    </span>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {/* Completed appointments stay editable so a past visit can be
                    corrected retroactively (e.g. a 60-min walk that ran 30). */}
                {selected.status !== 'cancelled' && (
                  <button
                    onClick={() => {
                      // Format scheduled_time to YYYY-MM-DDTHH:mm for the form
                      const dt = new Date(selected.scheduled_time);
                      const yyyy = dt.getFullYear();
                      const mm = String(dt.getMonth() + 1).padStart(2, '0');
                      const dd = String(dt.getDate()).padStart(2, '0');
                      const hh = String(dt.getHours()).padStart(2, '0');
                      const min = String(dt.getMinutes()).padStart(2, '0');
                      const formattedTime = `${yyyy}-${mm}-${dd}T${hh}:${min}`;

                      setEditForm({
                        id: selected.id,
                        user_id: selected.user_id,
                        service_type: selected.service_type,
                        duration_minutes: selected.duration_minutes,
                        scheduled_time: formattedTime,
                        notes: selected.notes || '',
                        dog_ids: selected.dogs?.map((d: any) => d.id) ?? [],
                        assigned_to: selected.assigned_admin?.id?.toString() ?? '',
                        recurrence_rule: selected.recurrence_rule,
                        recurrence_parent_id: selected.recurrence_parent_id,
                        group_hike_id: selected.group_hike_id,
                        status: selected.status,
                      });
                      setEditing(true);
                      setEditError('');
                    }}
                    className="p-1.5 rounded-lg hover:bg-cream transition-colors"
                    title="Edit appointment"
                  >
                    <svg className="w-4 h-4 text-taupe hover:text-espresso" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                    </svg>
                  </button>
                )}
                <Badge variant={statusBadge(selected.status)}>{selected.status.replace('_', ' ')}</Badge>
              </div>
            </div>
            {selected.user?.client_profile?.address && (
              <div className="text-sm">
                <span className="text-taupe">Address: </span>
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(selected.user.client_profile.address)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue hover:text-gold transition-colors underline"
                >
                  {selected.user.client_profile.address}
                </a>
              </div>
            )}
            {(selected.user?.home_access?.door_code || selected.user?.home_access?.buzzer_code) && (
              <div className="flex items-center gap-4 text-sm font-medium text-espresso bg-cream rounded-lg px-3 py-2">
                {selected.user.home_access.door_code && (
                  <span>Door code: <span className="text-gold">{selected.user.home_access.door_code}</span></span>
                )}
                {selected.user.home_access.buzzer_code && (
                  <span>Buzzer: <span className="text-gold">{selected.user.home_access.buzzer_code}</span></span>
                )}
              </div>
            )}
            {(() => {
              const apptDate = new Date(selected.scheduled_time);
              const todayStr = format(nowPacific(), 'yyyy-MM-dd');
              const apptStr = format(apptDate, 'yyyy-MM-dd');
              const isToday = todayStr === apptStr;
              const isRecurring = !!(selected.recurrence_rule || selected.recurrence_parent_id);
              return (
                <>
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div><span className="text-taupe">Service:</span> {selected.service_type === 'walk_30' ? '30-Minute Visit' : selected.service_type === 'walk_60' ? '60-Minute Visit' : selected.service_type === 'pack_hike' ? 'Group Hike' : selected.service_type === 'drop_in' ? 'Custom Visit' : selected.service_type.replace(/_/g, ' ')}</div>
                    <div><span className="text-taupe">Duration:</span> {formatDuration(selected.duration_minutes)}</div>
                    <div><span className="text-taupe">Time:</span> {format(apptDate, 'h:mm a')}</div>
                    <div><span className="text-taupe">Date:</span> {format(apptDate, 'MMM d, yyyy')}</div>
                    {selected.assigned_admin && (
                      <div><span className="text-taupe">Team Member:</span> {selected.assigned_admin.name}</div>
                    )}
                    {isRecurring && (
                      <div className="col-span-2 flex items-center gap-2">
                        <span className="text-taupe">Recurring:</span> Yes
                        {selected.status !== 'completed' && selected.status !== 'cancelled' && (
                          <button
                            onClick={() => openEditRecurrence(selected)}
                            className="text-xs text-blue hover:text-gold underline"
                          >
                            Edit schedule
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {selected.notes && <p className="text-sm text-taupe bg-cream rounded-lg p-3">{selected.notes}</p>}
                  <div className="flex flex-wrap items-center justify-between gap-3 mt-4">
                    <div>
                      {selected.status !== 'completed' && selected.status !== 'cancelled' && (
                        <button
                          onClick={() => setDeleteConfirm({ id: selected.id, hasRecurrence: isRecurring })}
                          className="text-sm text-red-500 hover:text-red-700 hover:underline"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap justify-end gap-3">
                      {selected.status === 'scheduled' && (
                        isToday ? (
                          <>
                            <Button loading={checkIn.isPending && checkIn.variables?.notify !== false} disabled={checkIn.isPending} onClick={() => checkIn.mutate({ id: selected.id })}>
                              Check In
                            </Button>
                            <Button variant="outline" loading={checkIn.isPending && checkIn.variables?.notify === false} disabled={checkIn.isPending} onClick={() => checkIn.mutate({ id: selected.id, notify: false })} title="Check in without notifying the client">
                              Check In Silently
                            </Button>
                          </>
                        ) : (
                          <span className="text-xs text-taupe italic self-center">Check-in available on {format(apptDate, 'MMM d')}</span>
                        )
                      )}
                      {selected.status === 'checked_in' && (
                        <Button onClick={() => setCompleting(true)}>
                          Complete Visit
                        </Button>
                      )}
                      {selected.status === 'completed' && (
                        <Button variant="outline" onClick={() => navigate(`/admin/report-cards/new?appointment_id=${selected.id}`)}>
                          Write Report Card
                        </Button>
                      )}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        )}
      </Modal>

      {/* Complete visit modal */}
      <CompleteVisitModal
        appointmentId={selected?.id ?? null}
        open={completing}
        onClose={() => setCompleting(false)}
        onCompleted={() => {
          qc.invalidateQueries({ queryKey: ['admin-appointments'] });
          setSelected(null); setCompleting(false); setHikeRoster(null);
          setCalSuccess('Visit completed!'); setTimeout(() => setCalSuccess(''), 2500);
        }}
      />

      {/* New appointment modal */}
      <Modal
        open={creatingAppt}
        onClose={() => { setCreatingAppt(false); setNewForm(blankForm()); setCreateError(''); }}
        title={newForm.group_hike_id ? `Add Dog — ${newForm.group_hike_name || 'Group Hike'}` : 'New Appointment'}
        size="lg"
      >
        <div className="space-y-4">
          {/* Client */}
          <div>
            <label className="label">Client *</label>
            <select
              className="input"
              value={newForm.user_id}
              onChange={e => setNewForm(f => ({ ...f, user_id: e.target.value, dog_ids: [] }))}
            >
              <option value="">— Select client —</option>
              {(clientsData ?? []).map((c: any) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          {newForm.user_id && (() => {
            const cl = (clientsData ?? []).find((c: any) => String(c.id) === String(newForm.user_id));
            const profile = cl?.client_profile;
            const days = (profile?.preferred_walk_days ?? []).map((d: string) =>
              ({ monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu', friday: 'Fri', saturday: 'Sat', sunday: 'Sun' })[d] || d);
            const times = (profile?.preferred_walk_times ?? []).map((t: string) =>
              ({ early_morning: 'Early Morning (6–9am)', morning: 'Morning (9am–12pm)', midday: 'Midday (12–3pm)', afternoon: 'Afternoon (3–6pm)', evening: 'Evening (6–9pm)', all_day: 'All day', morning_7_10: 'Morning (9am–12pm)', midday_11_2: 'Midday (12–3pm)', afternoon_3_6: 'Afternoon (3–6pm)', evening_6_9: 'Evening (6–9pm)' })[t] || t);
            return (days.length > 0 || times.length > 0) ? (
              <div className="text-xs text-blue-600 mt-1.5 space-y-0.5">
                {days.length > 0 && <div>Preferred Days: {days.join(', ')}</div>}
                {times.length > 0 && <div>Preferred Times: {times.join(', ')}</div>}
              </div>
            ) : null;
          })()}
          </div>

          {/* Dogs */}
          {newForm.user_id && clientDogs.length > 0 && (
            <div>
              <label className="label">Dogs *</label>
              <div className="flex gap-2 flex-wrap">
                {clientDogs.map((d: any) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => toggleDog(d.id)}
                    className={`px-3 py-1.5 rounded-full text-sm font-medium border transition-colors ${
                      newForm.dog_ids.includes(d.id)
                        ? 'bg-espresso text-cream border-espresso'
                        : 'border-taupe text-espresso hover:bg-cream'
                    }`}
                  >
                    {d.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Team member */}
          <div>
            <label className="label">Team Member</label>
            <select
              className="input"
              value={newForm.assigned_to}
              disabled={!!newForm.group_hike_id}
              onChange={e => setNewForm(f => ({ ...f, assigned_to: e.target.value }))}
            >
              <option value="">— Unassigned —</option>
              {(teamMembers ?? []).map((m: any) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </div>

          {/* Group Hike name — only when creating the first participant of
              a brand-new hike. Joining an existing occurrence (via the
              roster's Add Dog button) locks the name/time/duration fields
              instead, since every participant has to share the exact same
              slot for the calendar to collapse them into one tile. */}
          {newForm.service_type === 'pack_hike' && !newForm.group_hike_id && (
            <div>
              <label className="label">Group Hike Name (optional)</label>
              <Input
                value={newForm.group_hike_name}
                onChange={(e: any) => setNewForm(f => ({ ...f, group_hike_name: e.target.value }))}
                placeholder="e.g. Tuesday Trail Crew"
              />
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            {/* Service type */}
            <div>
              <label className="label">Service *</label>
              <select
                className="input"
                disabled={!!newForm.group_hike_id}
                value={newForm.service_type}
                onChange={e => {
                  const nextType = e.target.value;
                  const svc = SERVICE_TYPES.find(s => s.value === nextType)!;
                  setNewForm(f => {
                    // Switching INTO overnight: start with one night
                    // unless the user already had an end_date set.
                    if (nextType === 'overnight') {
                      const startDate = f.scheduled_time ? f.scheduled_time.split('T')[0] : '';
                      const endDate = f.end_date || startDate;
                      return {
                        ...f,
                        service_type: nextType,
                        end_date: endDate,
                        duration_minutes: overnightMinutes(startDate, endDate),
                        client_time_block: 'all_day',
                      };
                    }
                    // Switching to day boarding: default to 9:00am–5:00pm,
                    // adjustable afterward via the Start/End time fields.
                    if (nextType === 'day_boarding') {
                      const dateOnly = f.scheduled_time ? f.scheduled_time.split('T')[0] : '';
                      return {
                        ...f,
                        service_type: nextType,
                        scheduled_time: dateOnly ? `${dateOnly}T09:00` : f.scheduled_time,
                        end_date: '',
                        duration_minutes: svc.defaultDuration,
                        client_time_block: 'all_day',
                      };
                    }
                    // Switching to a normal service: clear end_date,
                    // reset duration, and restore a real time block
                    // derived from the scheduled hour.
                    return {
                      ...f,
                      service_type: nextType,
                      end_date: '',
                      duration_minutes: svc.defaultDuration,
                      client_time_block: f.scheduled_time ? getTimeBlock(f.scheduled_time) : 'morning',
                    };
                  });
                }}
              >
                {SERVICE_TYPES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>

            {/* Duration — read-only "Length" for overnight (driven by
                check-in/check-out dates) and day boarding (driven by the
                Start/End time fields below); a free-form minutes input
                for Custom Visit and Group Hike so any length can be
                entered; a preset dropdown for the fixed-length service
                types. */}
            {newForm.service_type === 'overnight' || newForm.service_type === 'day_boarding' ? (
              <div>
                <label className="label">Length *</label>
                <input className="input" value={formatDuration(newForm.duration_minutes)} disabled />
              </div>
            ) : newForm.service_type === 'drop_in' || newForm.service_type === 'pack_hike' ? (
              <div>
                <label className="label">Duration (minutes) *</label>
                <input
                  type="number"
                  min={15}
                  step={1}
                  className="input"
                  placeholder="e.g. 50"
                  disabled={!!newForm.group_hike_id}
                  value={newForm.duration_minutes || ''}
                  onChange={e => setNewForm(f => ({ ...f, duration_minutes: parseInt(e.target.value) || 0 }))}
                />
              </div>
            ) : (
              <div>
                <label className="label">Duration *</label>
                {(() => {
                  const svc = SERVICE_TYPES.find(s => s.value === newForm.service_type)!;
                  const durations = svc.durations;
                  const isFixed = durations.length === 1;
                  return (
                    <select
                      className="input"
                      value={newForm.duration_minutes}
                      disabled={isFixed || !!newForm.group_hike_id}
                      onChange={e => setNewForm(f => ({ ...f, duration_minutes: parseInt(e.target.value) }))}
                    >
                      {durations.map(d => (
                        <option key={d} value={d}>{formatDuration(d)}</option>
                      ))}
                    </select>
                  );
                })()}
              </div>
            )}

            {/* Date (check-in for overnight) */}
            <div>
              <label className="label">
                {newForm.service_type === 'overnight' ? 'Check-in date *' : 'Date *'}
              </label>
              <input
                type="date"
                className="input"
                disabled={!!newForm.group_hike_id}
                value={newForm.scheduled_time ? newForm.scheduled_time.split('T')[0] : ''}
                onChange={e => {
                  const newDate = e.target.value;
                  const time = newForm.scheduled_time ? newForm.scheduled_time.split('T')[1] || '09:00' : '09:00';
                  const dt = `${newDate}T${time}`;
                  setNewForm(f => {
                    const next = {
                      ...f,
                      scheduled_time: dt,
                      // Preserve 'all_day' for boarding services; derive
                      // a normal block from the hour for everything else.
                      client_time_block: isFullDayService(f.service_type) ? 'all_day' : getTimeBlock(dt),
                    };
                    if (f.service_type === 'overnight') {
                      // If end_date is before the new check-in, bump it
                      // to the same day (single night minimum).
                      const endDate = !f.end_date || f.end_date < newDate ? newDate : f.end_date;
                      next.end_date = endDate;
                      next.duration_minutes = overnightMinutes(newDate, endDate);
                    }
                    return next;
                  });
                }}
              />
            </div>

            {/* Check-out date — only for overnight boarding */}
            {newForm.service_type === 'overnight' && (
              <div>
                <label className="label">Check-out date *</label>
                <input
                  type="date"
                  className="input"
                  min={newForm.scheduled_time ? newForm.scheduled_time.split('T')[0] : undefined}
                  value={newForm.end_date}
                  onChange={e => {
                    const newEnd = e.target.value;
                    const startDate = newForm.scheduled_time ? newForm.scheduled_time.split('T')[0] : '';
                    setNewForm(f => ({
                      ...f,
                      end_date: newEnd,
                      duration_minutes: overnightMinutes(startDate, newEnd),
                    }));
                  }}
                />
                <p className="text-xs text-taupe mt-1">
                  {(() => {
                    const startDate = newForm.scheduled_time ? newForm.scheduled_time.split('T')[0] : '';
                    if (!startDate || !newForm.end_date) return 'Pick the night they head home.';
                    const nights = Math.max(1, Math.round(
                      (new Date(`${newForm.end_date}T00:00:00`).getTime() - new Date(`${startDate}T00:00:00`).getTime()) / 86_400_000,
                    ));
                    return nights === 1 ? '1 night.' : `${nights} nights.`;
                  })()}
                </p>
              </div>
            )}

            {/* Time (start time for day boarding) */}
            <div>
              <label className="label">{newForm.service_type === 'day_boarding' ? 'Start Time *' : 'Time *'}</label>
              <select
                className="input"
                disabled={!!newForm.group_hike_id}
                value={newForm.scheduled_time ? newForm.scheduled_time.split('T')[1]?.substring(0, 5) || '' : ''}
                onChange={e => {
                  const date = newForm.scheduled_time ? newForm.scheduled_time.split('T')[0] : '';
                  const dt = `${date}T${e.target.value}`;
                  setNewForm(f => ({
                    ...f,
                    scheduled_time: dt,
                    client_time_block: isFullDayService(f.service_type) ? 'all_day' : getTimeBlock(dt),
                  }));
                }}
              >
                <option value="" disabled>Select time</option>
                {TIME_SLOTS.map(t => (
                  <option key={t} value={t}>{formatTime12(t)}</option>
                ))}
              </select>
            </div>

            {/* End Time — day boarding only. Start Time drives the lower
                bound; picking an end recomputes duration_minutes so both
                ends stay freely adjustable (defaults to 9am–5pm). */}
            {newForm.service_type === 'day_boarding' && (() => {
              const startTime = newForm.scheduled_time ? newForm.scheduled_time.split('T')[1]?.substring(0, 5) || '' : '';
              return (
                <div>
                  <label className="label">End Time *</label>
                  <select
                    className="input"
                    value={(() => {
                      if (!startTime) return '';
                      const [h, m] = startTime.split(':').map(Number);
                      const endTotal = h * 60 + m + newForm.duration_minutes;
                      const eh = Math.floor(endTotal / 60) % 24;
                      const em = endTotal % 60;
                      return `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
                    })()}
                    onChange={e => {
                      if (!startTime) return;
                      const [sh, sm] = startTime.split(':').map(Number);
                      const [eh, em] = e.target.value.split(':').map(Number);
                      const duration = (eh * 60 + em) - (sh * 60 + sm);
                      if (duration > 0) setNewForm(f => ({ ...f, duration_minutes: duration }));
                    }}
                  >
                    {TIME_SLOTS.filter(t => !startTime || t > startTime).map(t => (
                      <option key={t} value={t}>{formatTime12(t)}</option>
                    ))}
                  </select>
                </div>
              );
            })()}

            {/* Time block — hidden for boarding (always all-day) */}
            {!isFullDayService(newForm.service_type) && (
              <div>
                <label className="label">Client Time Block *</label>
                <select
                  className="input"
                  value={newForm.client_time_block}
                  onChange={e => setNewForm(f => ({ ...f, client_time_block: e.target.value }))}
                >
                  {TIME_BLOCKS
                    .filter(t => t.value !== 'all_day')
                    .map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </div>
            )}
          </div>

          {/* Schedule overlap/buffer warnings */}
          <ScheduleWarningBanner warnings={newFormWarnings} />

          {/* Notes */}
          <div>
            <label className="label">Notes (optional)</label>
            <textarea
              rows={2}
              className="input resize-none"
              value={newForm.notes}
              onChange={e => setNewForm(f => ({ ...f, notes: e.target.value }))}
              placeholder="Any special instructions…"
            />
          </div>

          {/* Recurrence */}
          <div className="border border-taupe/30 rounded-lg p-4 space-y-3">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newForm.recurrence.enabled}
                onChange={e => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, enabled: e.target.checked } }))}
                className="accent-espresso"
              />
              <span className="text-sm font-medium">Make this recurring</span>
            </label>

            {newForm.recurrence.enabled && (
              <div className="space-y-3 pt-1">
                {/* Frequency & interval */}
                <div className="flex items-center gap-2 text-sm">
                  <span>Repeat every</span>
                  <input
                    type="number"
                    min={1}
                    max={52}
                    className="input w-16 text-center"
                    value={newForm.recurrence.interval}
                    onChange={e => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, interval: parseInt(e.target.value) || 1 } }))}
                  />
                  <select
                    className="input w-auto"
                    value={newForm.recurrence.frequency}
                    onChange={e => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, frequency: e.target.value as any } }))}
                  >
                    <option value="daily">{newForm.recurrence.interval === 1 ? 'day' : 'days'}</option>
                    <option value="weekly">{newForm.recurrence.interval === 1 ? 'week' : 'weeks'}</option>
                    <option value="monthly">{newForm.recurrence.interval === 1 ? 'month' : 'months'}</option>
                  </select>
                </div>

                {/* Days of week (weekly only) */}
                {newForm.recurrence.frequency === 'weekly' && (
                  <div>
                    <label className="label text-xs mb-1">Repeat on</label>
                    <div className="flex gap-1">
                      {DAYS_OF_WEEK.map(day => (
                        <button
                          key={day.value}
                          type="button"
                          onClick={() => {
                            setNewForm(f => {
                              const days = f.recurrence.days_of_week.includes(day.value)
                                ? f.recurrence.days_of_week.filter(d => d !== day.value)
                                : [...f.recurrence.days_of_week, day.value];
                              return { ...f, recurrence: { ...f.recurrence, days_of_week: days } };
                            });
                          }}
                          className={`w-9 h-9 rounded-full text-xs font-medium border transition-colors ${
                            newForm.recurrence.days_of_week.includes(day.value)
                              ? 'bg-espresso text-cream border-espresso'
                              : 'border-taupe text-espresso hover:bg-cream'
                          }`}
                        >
                          {day.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* End condition */}
                <div>
                  <label className="label text-xs mb-1">Ends</label>
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="recur-end" checked={newForm.recurrence.end_type === 'never'}
                        onChange={() => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'never' } }))}
                        className="accent-espresso" />
                      Never
                    </label>
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="recur-end" checked={newForm.recurrence.end_type === 'after'}
                        onChange={() => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'after' } }))}
                        className="accent-espresso" />
                      After
                      <input type="number" min={1} max={100} className="input w-16 text-center"
                        value={newForm.recurrence.end_after_count}
                        onChange={e => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, end_after_count: parseInt(e.target.value) || 1 } }))}
                        disabled={newForm.recurrence.end_type !== 'after'}
                      />
                      occurrences
                    </label>
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="recur-end" checked={newForm.recurrence.end_type === 'on_date'}
                        onChange={() => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'on_date' } }))}
                        className="accent-espresso" />
                      On
                      <input type="date" className="input w-auto"
                        value={newForm.recurrence.end_date}
                        onChange={e => setNewForm(f => ({ ...f, recurrence: { ...f.recurrence, end_date: e.target.value } }))}
                        disabled={newForm.recurrence.end_type !== 'on_date'}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Billing — admin-only, never shown to the client */}
          <div className="border-t border-cream pt-4">
            <label className="label">Billing</label>
            <div className="flex gap-2 mb-3">
              <button
                type="button"
                onClick={() => setNewForm(f => ({ ...f, billing_type: 'included_in_plan', billing_description: '', billing_amount: '' }))}
                className={`flex-1 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                  newForm.billing_type === 'included_in_plan' ? 'bg-gold text-white border-gold' : 'border-taupe text-espresso hover:bg-cream'
                }`}
              >
                Included in Plan
              </button>
              <button
                type="button"
                onClick={() => setNewForm(f => ({ ...f, billing_type: 'charge' }))}
                className={`flex-1 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                  newForm.billing_type === 'charge' ? 'bg-gold text-white border-gold' : 'border-taupe text-espresso hover:bg-cream'
                }`}
              >
                Extra Charge
              </button>
            </div>

            {newForm.billing_type === 'charge' && (
              <div className="space-y-3">
                {Array.isArray(stripeProducts) && stripeProducts.length > 0 && (
                  <div>
                    <label className="label text-xs">Quick pick from Stripe</label>
                    <select
                      className="input"
                      value=""
                      onChange={e => {
                        const val = e.target.value;
                        if (!val) return;
                        const [name, amt] = val.split('|||');
                        setNewForm(f => ({ ...f, billing_description: name, billing_amount: amt }));
                      }}
                    >
                      <option value="">Select a product...</option>
                      {(stripeProducts as any[]).map((p: any) =>
                        (p.prices ?? []).map((pr: any) => (
                          <option key={pr.id} value={`${p.name}|||${pr.amount ?? 0}`}>
                            {p.name}{pr.nickname ? ` — ${pr.nickname}` : ''} — ${pr.amount != null ? formatMoney(pr.amount) : '0.00'} {pr.currency}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <Input
                      label="Description"
                      value={newForm.billing_description}
                      onChange={e => setNewForm(f => ({ ...f, billing_description: e.target.value }))}
                      placeholder="e.g. 60-Minute Visit (extra)"
                    />
                  </div>
                  <Input
                    label="Amount ($)"
                    type="number"
                    min="0"
                    step="0.01"
                    value={newForm.billing_amount}
                    onChange={e => setNewForm(f => ({ ...f, billing_amount: e.target.value }))}
                  />
                </div>
              </div>
            )}
          </div>

          {createError && (
            <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{createError}</p>
          )}

          <div className="flex justify-end gap-3">
            <Button
              variant="outline"
              onClick={() => { setCreatingAppt(false); setNewForm(blankForm()); setCreateError(''); }}
            >
              Cancel
            </Button>
            <Button
              loading={createAppointment.isPending}
              disabled={!newForm.user_id || newForm.dog_ids.length === 0 || !newForm.scheduled_time || !newForm.duration_minutes}
              onClick={handleCreate}
            >
              Create Appointment
            </Button>
          </div>
        </div>
      </Modal>

      {/* Group Hike roster modal */}
      <Modal
        open={!!hikeRoster}
        onClose={() => { setHikeRoster(null); setEditingHikeTime(false); setHikeTimeForm(null); setHikeTimeError(''); }}
        title={hikeRoster?.group_hike_name || 'Group Hike'}
        size="lg"
      >
        {hikeRoster && (() => {
          const localStr = hikeRoster.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
          const start = localStr ? new Date(localStr) : null;

          if (editingHikeTime && hikeTimeForm) {
            const hikeDateStr = hikeTimeForm.scheduled_time.substring(0, 10);
            const hikeTimeStr = hikeTimeForm.scheduled_time.substring(11, 16);
            const isPending = updateHikeTime.isPending;
            return (
              <div className="space-y-4">
                <p className="text-sm text-taupe">
                  Updates the time for every dog on this hike ({hikeRoster.participants.length}). This occurrence only — recurring participants keep their existing weekly pattern.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="label">Date</label>
                    <input
                      type="date"
                      className="input"
                      min={format(nowPacific(), 'yyyy-MM-dd')}
                      value={hikeDateStr}
                      onChange={e => setHikeTimeForm(f => f && ({ ...f, scheduled_time: `${e.target.value}T${hikeTimeStr || '09:00'}` }))}
                    />
                  </div>
                  <div>
                    <label className="label">Time</label>
                    <select
                      className="input"
                      value={hikeTimeStr}
                      onChange={e => setHikeTimeForm(f => f && ({ ...f, scheduled_time: `${hikeDateStr}T${e.target.value}` }))}
                    >
                      <option value="" disabled>Select time</option>
                      {TIME_SLOTS.map(t => (
                        <option key={t} value={t}>{formatTime12(t)}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label className="label">Duration (minutes)</label>
                  <input
                    type="number"
                    min={15}
                    step={1}
                    className="input"
                    value={hikeTimeForm.duration_minutes || ''}
                    onChange={e => setHikeTimeForm(f => f && ({ ...f, duration_minutes: parseInt(e.target.value) || 0 }))}
                  />
                </div>
                {hikeTimeError && <p className="text-sm text-red-600">{hikeTimeError}</p>}
                <div className="flex justify-end gap-3 pt-2 border-t border-taupe/20">
                  <Button variant="outline" onClick={() => { setEditingHikeTime(false); setHikeTimeForm(null); setHikeTimeError(''); }}>
                    Cancel
                  </Button>
                  <Button
                    loading={isPending}
                    disabled={!hikeTimeStr || !hikeTimeForm.duration_minutes}
                    onClick={() => {
                      setHikeTimeError('');
                      updateHikeTime.mutate({
                        participantIds: hikeRoster.participants.map((p: any) => p.id),
                        payload: {
                          scheduled_time: hikeTimeForm.scheduled_time,
                          duration_minutes: hikeTimeForm.duration_minutes,
                          client_time_block: getTimeBlock(hikeTimeForm.scheduled_time),
                        },
                      });
                    }}
                  >
                    Save Time
                  </Button>
                </div>
              </div>
            );
          }

          return (
            <div className="space-y-4">
              <div className="text-sm text-taupe">
                {start && format(start, 'EEEE, MMM d — h:mm a')} · {formatDuration(hikeRoster.duration_minutes)}
                {hikeRoster.assigned_admin?.name && <> · {hikeRoster.assigned_admin.name}</>}
              </div>

              {checkInError && <p className="text-sm text-red-600">{checkInError}</p>}

              <div className="space-y-2">
                {hikeRoster.participants.map((p: any) => {
                  const profile = p.user?.client_profile;
                  const address = [profile?.address, profile?.city].filter(Boolean).join(', ');
                  const dogNames = (p.dogs ?? []).map((d: any) => d.name).join(', ');
                  const isRecurring = !!(p.recurrence_rule || p.recurrence_parent_id);
                  const isToday = start && format(start, 'yyyy-MM-dd') === format(nowPacific(), 'yyyy-MM-dd');
                  return (
                    <div key={p.id} className="flex items-center justify-between border border-taupe/30 rounded-lg px-3 py-2">
                      <div>
                        <div className="font-medium text-sm">
                          {p.user?.name}
                          {isRecurring && (
                            <>
                              <span className="text-xs text-taupe ml-1">(recurring)</span>
                              {p.status !== 'completed' && p.status !== 'cancelled' && (
                                <button
                                  onClick={() => openEditRecurrence(p)}
                                  className="text-xs text-blue hover:text-gold underline ml-1.5"
                                >
                                  Edit schedule
                                </button>
                              )}
                            </>
                          )}
                        </div>
                        <div className="text-xs text-taupe">{dogNames}{address && ` — ${address}`}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge variant={statusBadge(p.status)}>{p.status.replace('_', ' ')}</Badge>
                        {p.status === 'scheduled' && isToday && (
                          <>
                            <Button
                              size="sm"
                              loading={checkIn.isPending && checkIn.variables?.id === p.id && checkIn.variables?.notify !== false}
                              disabled={checkIn.isPending}
                              onClick={() => { setCheckInError(''); checkIn.mutate({ id: p.id }); }}
                            >
                              Check In
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              loading={checkIn.isPending && checkIn.variables?.id === p.id && checkIn.variables?.notify === false}
                              disabled={checkIn.isPending}
                              onClick={() => { setCheckInError(''); checkIn.mutate({ id: p.id, notify: false }); }}
                              title="Check in without notifying the client"
                            >
                              Silently
                            </Button>
                          </>
                        )}
                        {p.status === 'checked_in' && (
                          <Button
                            size="sm"
                            onClick={() => {
                              setSelected(p);
                              setHikeRoster(null);
                              setCompleting(true);
                            }}
                          >
                            Complete
                          </Button>
                        )}
                        {p.status === 'completed' && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setHikeRoster(null);
                              navigate(`/admin/report-cards/new?appointment_id=${p.id}`);
                            }}
                          >
                            Report Card
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setDeleteConfirm({ id: p.id, hasRecurrence: isRecurring })}
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex justify-end gap-3 pt-2 border-t border-taupe/20">
                <Button variant="outline" onClick={() => setHikeRoster(null)}>Close</Button>
                {(() => {
                  const completedIds = hikeRoster.participants
                    .filter((p: any) => p.status === 'completed')
                    .map((p: any) => p.id);
                  if (completedIds.length < 2) return null;
                  return (
                    <Button
                      variant="outline"
                      onClick={() => {
                        setHikeRoster(null);
                        navigate(`/admin/report-cards/new?appointment_ids=${completedIds.join(',')}`);
                      }}
                    >
                      Write Group Report ({completedIds.length})
                    </Button>
                  );
                })()}
                <Button
                  variant="outline"
                  onClick={() => {
                    setHikeTimeForm({
                      scheduled_time: start
                        ? `${format(start, 'yyyy-MM-dd')}T${format(start, 'HH:mm')}`
                        : '',
                      duration_minutes: hikeRoster.duration_minutes,
                    });
                    setHikeTimeError('');
                    setEditingHikeTime(true);
                  }}
                >
                  Edit Time
                </Button>
                <Button
                  onClick={() => {
                    setNewForm({
                      ...blankForm(),
                      service_type: 'pack_hike',
                      group_hike_id: hikeRoster.group_hike_id,
                      group_hike_name: hikeRoster.group_hike_name,
                      scheduled_time: hikeRoster.scheduled_time,
                      duration_minutes: hikeRoster.duration_minutes,
                      client_time_block: hikeRoster.client_time_block || 'morning',
                      assigned_to: hikeRoster.assigned_to ? String(hikeRoster.assigned_to) : '',
                    });
                    setCreateError('');
                    setHikeRoster(null);
                    setCreatingAppt(true);
                  }}
                >
                  Add Dog
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Edit appointment modal */}
      <Modal
        open={editing && !!editForm}
        onClose={() => { setEditing(false); setEditForm(null); setEditError(''); }}
        title="Edit Appointment"
        size="lg"
      >
        {editForm && (
          <EditAppointmentForm
            editForm={editForm}
            setEditForm={setEditForm}
            editError={editError}
            teamMembers={teamMembers}
            appointments={data ?? []}
            onCancel={() => { setEditing(false); setEditForm(null); setEditError(''); }}
            onSave={handleEditSave}
            isPending={updateAppointment.isPending}
          />
        )}
      </Modal>

      {/* Edit recurring schedule modal — changes the pattern (frequency/
          interval/days/end condition) for the whole series going forward.
          Past occurrences are untouched; not-yet-occurred ones are
          regenerated under the new rule. */}
      <Modal
        open={editingRecurrence && !!recurrenceForm}
        onClose={() => { setEditingRecurrence(false); setRecurrenceForm(null); setRecurrenceError(''); setRecurrenceTargetId(null); }}
        title="Edit Recurring Schedule"
      >
        {recurrenceForm && (
          <div className="space-y-4">
            <p className="text-sm text-taupe">
              Changes apply to this and every future occurrence in the series. Past visits are not affected.
            </p>

            {/* Frequency & interval */}
            <div className="flex items-center gap-2 text-sm">
              <span>Repeat every</span>
              <input
                type="number"
                min={1}
                max={52}
                className="input w-16 text-center"
                value={recurrenceForm.interval}
                onChange={e => setRecurrenceForm(f => f && ({ ...f, interval: parseInt(e.target.value) || 1 }))}
              />
              <select
                className="input w-auto"
                value={recurrenceForm.frequency}
                onChange={e => setRecurrenceForm(f => f && ({ ...f, frequency: e.target.value as any }))}
              >
                <option value="daily">{recurrenceForm.interval === 1 ? 'day' : 'days'}</option>
                <option value="weekly">{recurrenceForm.interval === 1 ? 'week' : 'weeks'}</option>
                <option value="monthly">{recurrenceForm.interval === 1 ? 'month' : 'months'}</option>
              </select>
            </div>

            {/* Days of week (weekly only) */}
            {recurrenceForm.frequency === 'weekly' && (
              <div>
                <label className="label text-xs mb-1">Repeat on</label>
                <div className="flex gap-1">
                  {DAYS_OF_WEEK.map(day => (
                    <button
                      key={day.value}
                      type="button"
                      onClick={() => {
                        setRecurrenceForm(f => {
                          if (!f) return f;
                          const days = f.days_of_week.includes(day.value)
                            ? f.days_of_week.filter(d => d !== day.value)
                            : [...f.days_of_week, day.value];
                          return { ...f, days_of_week: days };
                        });
                      }}
                      className={`w-9 h-9 rounded-full text-xs font-medium border transition-colors ${
                        recurrenceForm.days_of_week.includes(day.value)
                          ? 'bg-espresso text-cream border-espresso'
                          : 'border-taupe text-espresso hover:bg-cream'
                      }`}
                    >
                      {day.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* End condition */}
            <div>
              <label className="label text-xs mb-1">Ends</label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="radio" name="edit-recur-end" checked={recurrenceForm.end_type === 'never'}
                    onChange={() => setRecurrenceForm(f => f && ({ ...f, end_type: 'never' }))}
                    className="accent-espresso" />
                  Never
                </label>
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="radio" name="edit-recur-end" checked={recurrenceForm.end_type === 'after'}
                    onChange={() => setRecurrenceForm(f => f && ({ ...f, end_type: 'after' }))}
                    className="accent-espresso" />
                  After
                  <input type="number" min={1} max={100} className="input w-16 text-center"
                    value={recurrenceForm.end_after_count}
                    onChange={e => setRecurrenceForm(f => f && ({ ...f, end_after_count: parseInt(e.target.value) || 1 }))}
                    disabled={recurrenceForm.end_type !== 'after'}
                  />
                  occurrences
                </label>
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="radio" name="edit-recur-end" checked={recurrenceForm.end_type === 'on_date'}
                    onChange={() => setRecurrenceForm(f => f && ({ ...f, end_type: 'on_date' }))}
                    className="accent-espresso" />
                  On
                  <input type="date" className="input w-auto"
                    value={recurrenceForm.end_date}
                    onChange={e => setRecurrenceForm(f => f && ({ ...f, end_date: e.target.value }))}
                    disabled={recurrenceForm.end_type !== 'on_date'}
                  />
                </label>
              </div>
            </div>

            {recurrenceError && (
              <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{recurrenceError}</p>
            )}

            <div className="flex justify-end gap-3 pt-2 border-t border-cream">
              <Button
                variant="outline"
                onClick={() => { setEditingRecurrence(false); setRecurrenceForm(null); setRecurrenceError(''); setRecurrenceTargetId(null); }}
              >
                Cancel
              </Button>
              <Button loading={updateRecurrence.isPending} onClick={handleRecurrenceSave}>
                Save Schedule
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Drag confirm modal */}
      <Modal open={!!dragPending} onClose={() => setDragPending(null)} title="Move Appointment">
        {dragPending && (
          <div className="space-y-4">
            <p className="text-sm text-espresso">
              Move <span className="font-semibold">{dragPending.appointment.user?.name}</span>'s appointment to{' '}
              <span className="font-semibold">{format(dragPending.newStart, 'EEEE, MMM d · h:mm a')}</span>?
            </p>
            <div className="flex justify-end gap-3">
              <Button variant="outline" onClick={() => setDragPending(null)}>Cancel</Button>
              <Button onClick={confirmDrag}>Confirm</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Recurring edit scope prompt */}
      <Modal open={!!scopePrompt} onClose={() => setScopePrompt(null)} title="Edit Recurring Appointment">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            This appointment is part of a recurring series. Apply your changes to:
          </p>
          <div className="flex flex-col gap-2">
            <Button size="sm" onClick={() => handleScopeDecision('single')}>
              Just This One
            </Button>
            <Button size="sm" onClick={() => handleScopeDecision('future_all')}>
              This & Future Events
            </Button>
            <Button size="sm" onClick={() => handleScopeDecision('all')}>
              All Events in Series
            </Button>
          </div>
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={() => setScopePrompt(null)}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Delete confirmation */}
      <Modal open={!!deleteConfirm} onClose={() => setDeleteConfirm(null)} title="Delete Appointment">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            {deleteConfirm?.hasRecurrence
              ? 'This appointment is part of a recurring series. What would you like to delete?'
              : 'Are you sure you want to delete this appointment?'}
          </p>
          {deleteAppointment.isError && (
            <p className="text-sm text-red-600">{(deleteAppointment.error as any)?.response?.data?.message ?? 'Delete failed.'}</p>
          )}
          {deleteConfirm?.hasRecurrence ? (
            <div className="flex flex-col gap-2">
              <button
                onClick={() => deleteConfirm && deleteAppointment.mutate({ id: deleteConfirm.id, scope: 'single' })}
                disabled={deleteAppointment.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                Just This One
              </button>
              <button
                onClick={() => deleteConfirm && deleteAppointment.mutate({ id: deleteConfirm.id, scope: 'future_all' })}
                disabled={deleteAppointment.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                This & Future Events
              </button>
              <button
                onClick={() => deleteConfirm && deleteAppointment.mutate({ id: deleteConfirm.id, scope: 'all' })}
                disabled={deleteAppointment.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                All Events in Series
              </button>
              <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={() => setDeleteConfirm(null)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDeleteConfirm(null)}>Cancel</Button>
              <button
                onClick={() => deleteConfirm && deleteAppointment.mutate({ id: deleteConfirm.id, scope: 'single' })}
                disabled={deleteAppointment.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleteAppointment.isPending ? 'Deleting…' : 'Yes, Delete'}
              </button>
            </div>
          )}
        </div>
      </Modal>

      {/* Send Update prompt */}
      <Modal open={!!notifyPrompt} onClose={() => setNotifyPrompt(null)} title="Send Update to Client?">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            Would you like to notify the client about this change? They will be notified through their preferred channel (app, email, or SMS).
          </p>
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => handleNotifyDecision(false)} loading={updateAppointment.isPending}>
              Do Not Send Update
            </Button>
            <Button onClick={() => handleNotifyDecision(true)} loading={updateAppointment.isPending}>
              Send Update
            </Button>
          </div>
        </div>
      </Modal>

      {/* Create block */}
      <Modal open={creatingBlock} onClose={() => setCreatingBlock(false)} title="New Block">
        <div className="space-y-4">
          {createBlockError && <p className="text-sm text-red-600">{createBlockError}</p>}
          <Input
            label="Title *"
            value={newBlockForm.title}
            onChange={e => setNewBlockForm(f => ({ ...f, title: e.target.value }))}
            placeholder="e.g. Vet Appointment, Errands, Lunch"
          />
          <Input
            label="Location"
            value={newBlockForm.location}
            onChange={e => setNewBlockForm(f => ({ ...f, location: e.target.value }))}
            placeholder="Optional"
          />
          <div className="grid grid-cols-2 gap-4">
            <Input
              label="Start *"
              type="datetime-local"
              step={900}
              min="2000-01-01T00:00"
              value={newBlockForm.scheduled_time}
              onChange={e => {
                const scheduled_time = e.target.value;
                setNewBlockForm(f => {
                  // Keep the existing duration when shifting the start time;
                  // default to +1h the first time a start is picked.
                  const priorDuration = f.scheduled_time && f.end_time
                    ? localMinutesBetween(f.scheduled_time, f.end_time)
                    : 0;
                  const end_time = scheduled_time
                    ? addMinutesToLocal(scheduled_time, priorDuration > 0 ? priorDuration : 60)
                    : f.end_time;
                  return { ...f, scheduled_time, end_time };
                });
              }}
            />
            <Input
              label="End *"
              type="datetime-local"
              step={900}
              min="2000-01-01T00:00"
              value={newBlockForm.end_time}
              onChange={e => setNewBlockForm(f => ({ ...f, end_time: e.target.value }))}
            />
          </div>
          {(teamMembers?.length ?? 0) > 0 && (
            <div>
              <label className="label">Team Member</label>
              <select
                className="input"
                value={newBlockForm.assigned_to}
                onChange={e => setNewBlockForm(f => ({ ...f, assigned_to: e.target.value }))}
              >
                <option value="">— Unassigned —</option>
                {teamMembers.map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="label">Notes</label>
            <textarea
              className="input"
              rows={2}
              value={newBlockForm.notes}
              onChange={e => setNewBlockForm(f => ({ ...f, notes: e.target.value }))}
            />
          </div>

          {/* Recurrence */}
          <div className="border border-taupe/30 rounded-lg p-4 space-y-3">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newBlockForm.recurrence.enabled}
                onChange={e => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, enabled: e.target.checked } }))}
                className="accent-espresso"
              />
              <span className="text-sm font-medium">Make this recurring</span>
            </label>

            {newBlockForm.recurrence.enabled && (
              <div className="space-y-3 pt-1">
                <div className="flex items-center gap-2 text-sm">
                  <span>Repeat every</span>
                  <input
                    type="number"
                    min={1}
                    max={52}
                    className="input w-16 text-center"
                    value={newBlockForm.recurrence.interval}
                    onChange={e => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, interval: parseInt(e.target.value) || 1 } }))}
                  />
                  <select
                    className="input w-auto"
                    value={newBlockForm.recurrence.frequency}
                    onChange={e => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, frequency: e.target.value as any } }))}
                  >
                    <option value="daily">{newBlockForm.recurrence.interval === 1 ? 'day' : 'days'}</option>
                    <option value="weekly">{newBlockForm.recurrence.interval === 1 ? 'week' : 'weeks'}</option>
                    <option value="monthly">{newBlockForm.recurrence.interval === 1 ? 'month' : 'months'}</option>
                  </select>
                </div>

                {newBlockForm.recurrence.frequency === 'weekly' && (
                  <div>
                    <label className="label text-xs mb-1">Repeat on</label>
                    <div className="flex gap-1">
                      {DAYS_OF_WEEK.map(day => (
                        <button
                          key={day.value}
                          type="button"
                          onClick={() => {
                            setNewBlockForm(f => {
                              const days = f.recurrence.days_of_week.includes(day.value)
                                ? f.recurrence.days_of_week.filter(d => d !== day.value)
                                : [...f.recurrence.days_of_week, day.value];
                              return { ...f, recurrence: { ...f.recurrence, days_of_week: days } };
                            });
                          }}
                          className={`w-9 h-9 rounded-full text-xs font-medium border transition-colors ${
                            newBlockForm.recurrence.days_of_week.includes(day.value)
                              ? 'bg-espresso text-cream border-espresso'
                              : 'border-taupe text-espresso hover:bg-cream'
                          }`}
                        >
                          {day.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className="label text-xs mb-1">Ends</label>
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="block-recur-end" checked={newBlockForm.recurrence.end_type === 'never'}
                        onChange={() => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'never' } }))}
                        className="accent-espresso" />
                      Never
                    </label>
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="block-recur-end" checked={newBlockForm.recurrence.end_type === 'after'}
                        onChange={() => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'after' } }))}
                        className="accent-espresso" />
                      After
                      <input type="number" min={1} max={100} className="input w-16 text-center"
                        value={newBlockForm.recurrence.end_after_count}
                        onChange={e => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, end_after_count: parseInt(e.target.value) || 1 } }))}
                        disabled={newBlockForm.recurrence.end_type !== 'after'}
                      />
                      occurrences
                    </label>
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="block-recur-end" checked={newBlockForm.recurrence.end_type === 'on_date'}
                        onChange={() => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, end_type: 'on_date' } }))}
                        className="accent-espresso" />
                      On
                      <input type="date" className="input w-auto"
                        value={newBlockForm.recurrence.end_date}
                        onChange={e => setNewBlockForm(f => ({ ...f, recurrence: { ...f.recurrence, end_date: e.target.value } }))}
                        disabled={newBlockForm.recurrence.end_type !== 'on_date'}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setCreatingBlock(false)}>Cancel</Button>
            <Button
              loading={createBlock.isPending}
              disabled={!newBlockForm.title || !newBlockForm.scheduled_time || !newBlockForm.end_time}
              onClick={handleCreateBlock}
            >
              Create Block
            </Button>
          </div>
        </div>
      </Modal>

      {/* Block detail / edit */}
      <Modal
        open={!!selectedBlock}
        onClose={() => { setSelectedBlock(null); setEditingBlock(false); setEditBlockError(''); }}
        title={editingBlock ? 'Edit Block' : 'Block'}
      >
        {selectedBlock && !editingBlock && (
          <div className="space-y-4">
            <div>
              <h3 className="font-semibold text-espresso text-lg">{selectedBlock.title}</h3>
              {selectedBlock.location && <p className="text-sm text-taupe mt-0.5">{selectedBlock.location}</p>}
            </div>
            <div className="text-sm space-y-1">
              <div>
                <span className="text-taupe">When: </span>
                {(() => {
                  const start = new Date((selectedBlock.scheduled_time || '').replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, ''));
                  const end = new Date(start.getTime() + selectedBlock.duration_minutes * 60_000);
                  return <>{format(start, 'EEE, MMM d, h:mm a')} – {format(end, 'h:mm a')}</>;
                })()}
              </div>
              {selectedBlock.assigned_admin && (
                <div><span className="text-taupe">Team member: </span>{selectedBlock.assigned_admin.name}</div>
              )}
              {selectedBlock.notes && (
                <div><span className="text-taupe">Notes: </span>{selectedBlock.notes}</div>
              )}
              {!!(selectedBlock.recurrence_rule || selectedBlock.recurrence_parent_id) && (
                <div><span className="text-taupe">Recurring: </span>Yes</div>
              )}
            </div>
            <div className="flex justify-between pt-2 border-t border-cream">
              <button
                onClick={() => setDeleteBlockConfirm({
                  id: selectedBlock.id,
                  hasRecurrence: !!(selectedBlock.recurrence_rule || selectedBlock.recurrence_parent_id),
                })}
                className="text-sm text-red-500 hover:text-red-700"
              >
                Delete
              </button>
              <Button
                size="sm"
                onClick={() => {
                  const startLocal = (selectedBlock.scheduled_time || '').replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '').slice(0, 16);
                  setEditBlockForm({
                    title: selectedBlock.title,
                    location: selectedBlock.location ?? '',
                    assigned_to: selectedBlock.assigned_to ? String(selectedBlock.assigned_to) : '',
                    scheduled_time: startLocal,
                    end_time: addMinutesToLocal(startLocal, selectedBlock.duration_minutes),
                    notes: selectedBlock.notes ?? '',
                    recurrence: blankRecurrence(),
                  });
                  setEditingBlock(true);
                }}
              >
                Edit
              </Button>
            </div>
          </div>
        )}
        {selectedBlock && editingBlock && editBlockForm && (
          <div className="space-y-4">
            {editBlockError && <p className="text-sm text-red-600">{editBlockError}</p>}
            <Input
              label="Title *"
              value={editBlockForm.title}
              onChange={e => setEditBlockForm((f: any) => ({ ...f, title: e.target.value }))}
            />
            <Input
              label="Location"
              value={editBlockForm.location}
              onChange={e => setEditBlockForm((f: any) => ({ ...f, location: e.target.value }))}
            />
            <div className="grid grid-cols-2 gap-4">
              <Input
                label="Start *"
                type="datetime-local"
                step={900}
                min="2000-01-01T00:00"
                value={editBlockForm.scheduled_time}
                onChange={e => {
                  const scheduled_time = e.target.value;
                  setEditBlockForm((f: any) => {
                    const priorDuration = f.scheduled_time && f.end_time
                      ? localMinutesBetween(f.scheduled_time, f.end_time)
                      : 0;
                    const end_time = scheduled_time
                      ? addMinutesToLocal(scheduled_time, priorDuration > 0 ? priorDuration : 60)
                      : f.end_time;
                    return { ...f, scheduled_time, end_time };
                  });
                }}
              />
              <Input
                label="End *"
                type="datetime-local"
                step={900}
                min="2000-01-01T00:00"
                value={editBlockForm.end_time}
                onChange={e => setEditBlockForm((f: any) => ({ ...f, end_time: e.target.value }))}
              />
            </div>
            {(teamMembers?.length ?? 0) > 0 && (
              <div>
                <label className="label">Team Member</label>
                <select
                  className="input"
                  value={editBlockForm.assigned_to}
                  onChange={e => setEditBlockForm((f: any) => ({ ...f, assigned_to: e.target.value }))}
                >
                  <option value="">— Unassigned —</option>
                  {teamMembers.map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              </div>
            )}
            <div>
              <label className="label">Notes</label>
              <textarea
                className="input"
                rows={2}
                value={editBlockForm.notes}
                onChange={e => setEditBlockForm((f: any) => ({ ...f, notes: e.target.value }))}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditingBlock(false)}>Cancel</Button>
              <Button loading={updateBlock.isPending} onClick={handleEditBlockSave}>Save</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete block confirm */}
      <Modal open={!!deleteBlockConfirm} onClose={() => setDeleteBlockConfirm(null)} title="Delete Block">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            {deleteBlockConfirm?.hasRecurrence
              ? 'This block is part of a recurring series. What would you like to delete?'
              : 'Are you sure you want to delete this block?'}
          </p>
          {deleteBlockConfirm?.hasRecurrence ? (
            <div className="flex flex-col gap-2">
              <button
                onClick={() => deleteBlockConfirm && deleteBlock.mutate({ id: deleteBlockConfirm.id, scope: 'single' })}
                disabled={deleteBlock.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                Just This One
              </button>
              <button
                onClick={() => deleteBlockConfirm && deleteBlock.mutate({ id: deleteBlockConfirm.id, scope: 'future_all' })}
                disabled={deleteBlock.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                This & Future Events
              </button>
              <button
                onClick={() => deleteBlockConfirm && deleteBlock.mutate({ id: deleteBlockConfirm.id, scope: 'all' })}
                disabled={deleteBlock.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                All Events in Series
              </button>
              <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={() => setDeleteBlockConfirm(null)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDeleteBlockConfirm(null)}>Cancel</Button>
              <button
                onClick={() => deleteBlockConfirm && deleteBlock.mutate({ id: deleteBlockConfirm.id, scope: 'single' })}
                disabled={deleteBlock.isPending}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleteBlock.isPending ? 'Deleting…' : 'Yes, Delete'}
              </button>
            </div>
          )}
        </div>
      </Modal>

      {/* Recurring block edit scope prompt */}
      <Modal open={!!blockScopePrompt} onClose={() => setBlockScopePrompt(null)} title="Edit Recurring Block">
        <div className="space-y-4">
          <p className="text-sm text-espresso">
            This block is part of a recurring series. Apply this change to:
          </p>
          <div className="flex flex-col gap-2">
            <Button size="sm" onClick={() => handleBlockScopeDecision('single')} loading={updateBlock.isPending}>
              Just This One
            </Button>
            <Button size="sm" onClick={() => handleBlockScopeDecision('future_all')} loading={updateBlock.isPending}>
              This & Future Events
            </Button>
            <Button size="sm" onClick={() => handleBlockScopeDecision('all')} loading={updateBlock.isPending}>
              All Events in Series
            </Button>
          </div>
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={() => setBlockScopePrompt(null)}>Cancel</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function EditAppointmentForm({ editForm, setEditForm, editError, teamMembers, appointments, onCancel, onSave, isPending }: {
  editForm: any;
  setEditForm: (fn: any) => void;
  editError: string;
  teamMembers: any;
  appointments: any[];
  onCancel: () => void;
  onSave: () => void;
  isPending: boolean;
}) {
  // Load dogs for the client
  const { data: clientDetail } = useQuery({
    queryKey: ['admin-client-dogs', editForm.user_id],
    queryFn: () => api.get(`/admin/clients/${editForm.user_id}`).then(r => r.data.data),
    enabled: !!editForm.user_id,
  });
  const clientDogs: any[] = (clientDetail?.dogs ?? []).filter((d: any) => d.is_active);

  const toggleDog = (dogId: number) => {
    setEditForm((f: any) => ({
      ...f,
      dog_ids: f.dog_ids.includes(dogId)
        ? f.dog_ids.filter((id: number) => id !== dogId)
        : [...f.dog_ids, dogId],
    }));
  };

  const dateStr = editForm.scheduled_time ? editForm.scheduled_time.substring(0, 10) : '';
  const timeStr = editForm.scheduled_time ? editForm.scheduled_time.substring(11, 16) || '' : '';

  // Schedule overlap/buffer warnings for the edit form
  const editWarnings = useMemo(() => getScheduleWarnings(
    editForm.assigned_to,
    editForm.scheduled_time,
    editForm.duration_minutes,
    appointments,
    editForm.id,
    editForm.group_hike_id || undefined,
  ), [editForm.assigned_to, editForm.scheduled_time, editForm.duration_minutes, appointments, editForm.id, editForm.group_hike_id]);

  return (
    <div className="space-y-4">
      {/* Dogs */}
      {clientDogs.length > 0 && (
        <div>
          <label className="label">Dogs</label>
          <div className="flex gap-2 flex-wrap">
            {clientDogs.map((d: any) => (
              <button
                key={d.id}
                type="button"
                onClick={() => toggleDog(d.id)}
                className={`px-3 py-1.5 rounded-full text-sm font-medium border transition-colors ${
                  editForm.dog_ids.includes(d.id)
                    ? 'bg-espresso text-cream border-espresso'
                    : 'border-taupe text-espresso hover:bg-cream'
                }`}
              >
                {d.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Team member */}
      <div>
        <label className="label">Team Member</label>
        <select
          className="input"
          value={editForm.assigned_to}
          onChange={e => setEditForm((f: any) => ({ ...f, assigned_to: e.target.value }))}
        >
          <option value="">— Unassigned —</option>
          {(teamMembers ?? []).map((m: any) => (
            <option key={m.id} value={m.id}>{m.name}</option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {/* Service type */}
        <div>
          <label className="label">Service</label>
          <select
            className="input"
            value={editForm.service_type}
            onChange={e => {
              const nextType = e.target.value;
              const svc = SERVICE_TYPES.find(s => s.value === nextType)!;
              setEditForm((f: any) => {
                if (nextType === 'overnight') {
                  // Preserve existing duration if it's already >= 1 night,
                  // else default to one.
                  const dur = f.duration_minutes >= 1440 ? f.duration_minutes : 1440;
                  return { ...f, service_type: nextType, duration_minutes: dur };
                }
                if (nextType === 'day_boarding') {
                  // Default to 9:00am–5:00pm, adjustable afterward via the
                  // Start/End time fields.
                  const dateOnly = f.scheduled_time ? f.scheduled_time.substring(0, 10) : '';
                  return {
                    ...f,
                    service_type: nextType,
                    scheduled_time: dateOnly ? `${dateOnly}T09:00` : f.scheduled_time,
                    duration_minutes: svc.defaultDuration,
                  };
                }
                return { ...f, service_type: nextType, duration_minutes: svc.defaultDuration || f.duration_minutes };
              });
            }}
          >
            {SERVICE_TYPES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </div>

        {/* Duration — read-only "Length" for overnight and day boarding
            (both driven by other fields), free-form minutes for Custom
            Visit, preset dropdown for fixed-length service types. */}
        {editForm.service_type === 'overnight' || editForm.service_type === 'day_boarding' ? (
          <div>
            <label className="label">Length</label>
            <input className="input" value={formatDuration(editForm.duration_minutes)} disabled />
          </div>
        ) : editForm.service_type === 'drop_in' || editForm.service_type === 'pack_hike' ? (
          <div>
            <label className="label">Duration (minutes)</label>
            <input
              type="number"
              min={15}
              step={1}
              className="input"
              placeholder="e.g. 50"
              value={editForm.duration_minutes || ''}
              onChange={e => setEditForm((f: any) => ({ ...f, duration_minutes: parseInt(e.target.value) || 0 }))}
            />
          </div>
        ) : (
          <div>
            <label className="label">Duration</label>
            {(() => {
              const svc = SERVICE_TYPES.find(s => s.value === editForm.service_type)!;
              const durations = svc.durations;
              const isFixed = durations.length === 1;
              return (
                <select
                  className="input"
                  value={editForm.duration_minutes}
                  disabled={isFixed}
                  onChange={e => setEditForm((f: any) => ({ ...f, duration_minutes: parseInt(e.target.value) }))}
                >
                  {durations.map((d: number) => (
                    <option key={d} value={d}>{formatDuration(d)}</option>
                  ))}
                </select>
              );
            })()}
          </div>
        )}

        {/* Date (check-in for overnight) */}
        <div>
          <label className="label">
            {editForm.service_type === 'overnight' ? 'Check-in date' : 'Date'}
          </label>
          <input
            type="date"
            className="input"
            min={editForm.status === 'completed' ? undefined : format(nowPacific(), 'yyyy-MM-dd')}
            value={dateStr}
            onChange={e => {
              const newDate = e.target.value;
              const time = timeStr || '09:00';
              setEditForm((f: any) => {
                const next = { ...f, scheduled_time: `${newDate}T${time}` };
                // For overnight, recompute duration if shifting check-in
                // would push it past the current check-out.
                if (f.service_type === 'overnight') {
                  const oldStart = f.scheduled_time ? f.scheduled_time.substring(0, 10) : newDate;
                  const nights = Math.max(1, Math.round((f.duration_minutes || 1440) / 1440));
                  const oldEnd = new Date(`${oldStart}T00:00:00`);
                  oldEnd.setDate(oldEnd.getDate() + nights);
                  const oldEndStr = toDateStrPacific(oldEnd);
                  // Preserve the existing check-out date by keeping the
                  // duration the same (start moves; end stays). Floor at
                  // one night if the user picked check-in == old check-out
                  // or later.
                  next.duration_minutes = overnightMinutes(newDate, oldEndStr);
                }
                return next;
              });
            }}
          />
        </div>

        {/* Check-out date — only for overnight boarding */}
        {editForm.service_type === 'overnight' && (() => {
          // Derive the current check-out date from start + duration so
          // editing pre-existing overnights surfaces the right value.
          const nights = Math.max(1, Math.round((editForm.duration_minutes || 1440) / 1440));
          const startStr = dateStr;
          let endStr = startStr;
          if (startStr) {
            const d = new Date(`${startStr}T00:00:00`);
            d.setDate(d.getDate() + nights);
            endStr = toDateStrPacific(d);
          }
          return (
            <div>
              <label className="label">Check-out date</label>
              <input
                type="date"
                className="input"
                min={startStr || format(nowPacific(), 'yyyy-MM-dd')}
                value={endStr}
                onChange={e => {
                  const newEnd = e.target.value;
                  setEditForm((f: any) => ({
                    ...f,
                    duration_minutes: overnightMinutes(startStr, newEnd),
                  }));
                }}
              />
              <p className="text-xs text-taupe mt-1">{nights === 1 ? '1 night.' : `${nights} nights.`}</p>
            </div>
          );
        })()}

        {/* Time (start time for day boarding) */}
        <div>
          <label className="label">{editForm.service_type === 'day_boarding' ? 'Start Time' : 'Time'}</label>
          <select
            className="input"
            value={timeStr}
            onChange={e => {
              const date = dateStr;
              setEditForm((f: any) => ({ ...f, scheduled_time: `${date}T${e.target.value}` }));
            }}
          >
            <option value="" disabled>Select time</option>
            {TIME_SLOTS.map(t => (
              <option key={t} value={t}>{formatTime12(t)}</option>
            ))}
          </select>
        </div>

        {/* End Time — day boarding only. Start Time drives the lower
            bound; picking an end recomputes duration_minutes so both
            ends stay freely adjustable (defaults to 9am–5pm). */}
        {editForm.service_type === 'day_boarding' && (
          <div>
            <label className="label">End Time</label>
            <select
              className="input"
              value={(() => {
                if (!timeStr) return '';
                const [h, m] = timeStr.split(':').map(Number);
                const endTotal = h * 60 + m + editForm.duration_minutes;
                const eh = Math.floor(endTotal / 60) % 24;
                const em = endTotal % 60;
                return `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
              })()}
              onChange={e => {
                if (!timeStr) return;
                const [sh, sm] = timeStr.split(':').map(Number);
                const [eh, em] = e.target.value.split(':').map(Number);
                const duration = (eh * 60 + em) - (sh * 60 + sm);
                if (duration > 0) setEditForm((f: any) => ({ ...f, duration_minutes: duration }));
              }}
            >
              {TIME_SLOTS.filter(t => !timeStr || t > timeStr).map(t => (
                <option key={t} value={t}>{formatTime12(t)}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Schedule overlap/buffer warnings */}
      <ScheduleWarningBanner warnings={editWarnings} />

      {/* Notes */}
      <div>
        <label className="label">Notes</label>
        <textarea
          rows={2}
          className="input resize-none"
          value={editForm.notes}
          onChange={e => setEditForm((f: any) => ({ ...f, notes: e.target.value }))}
          placeholder="Any special instructions…"
        />
      </div>

      {editError && (
        <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{editError}</p>
      )}

      <div className="flex justify-end gap-3">
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
        <Button
          loading={isPending}
          disabled={editForm.dog_ids.length === 0 || !editForm.scheduled_time || !editForm.duration_minutes || (editForm.status !== 'completed' && isBefore(new Date(editForm.scheduled_time), nowPacific()))}
          onClick={onSave}
        >
          Save Changes
        </Button>
      </div>
    </div>
  );
}

// ── Today's Appointments + Map ─────────────────────────────────────────────

function TodaysAppointments({ appointments, onCheckIn, checkInPending, onSelect }: {
  appointments: any[];
  onCheckIn: (id: number, notify: boolean) => void;
  checkInPending: boolean;
  onSelect: (appt: any) => void;
}) {
  const [checkingInId, setCheckingInId] = useState<number | null>(null);

  const todayStr = format(nowPacific(), 'yyyy-MM-dd');
  const todaysAppts = appointments
    .filter((a: any) => a.scheduled_time?.startsWith(todayStr) && a.status !== 'cancelled')
    .sort((a: any, b: any) => a.scheduled_time.localeCompare(b.scheduled_time));

  if (todaysAppts.length === 0) return null;

  const hasAddresses = todaysAppts.some((a: any) => a.user?.client_profile?.address);

  return (
    <div className="space-y-4">
      <Card>
        <h2 className="text-lg font-display text-espresso mb-4">Today's Appointments</h2>
        <div className="divide-y divide-cream">
          {todaysAppts.map((appt: any, index: number) => {
            const time = format(new Date(appt.scheduled_time), 'h:mm a');
            const dogNames = appt.dogs?.map((d: any) => d.name).join(', ') || '—';
            const address = appt.user?.client_profile?.address;
            const isScheduled = appt.status === 'scheduled';
            const isCheckedIn = appt.status === 'checked_in';

            return (
              <div key={appt.id} className="flex items-center gap-3 py-3">
                {/* Order number */}
                <div className="flex-shrink-0 w-7 h-7 rounded-full bg-espresso text-cream flex items-center justify-center text-xs font-bold">
                  {index + 1}
                </div>

                {/* Left: time + dog name */}
                <button
                  className="flex-1 min-w-0 text-left hover:bg-cream/50 rounded-lg px-2 py-1 -mx-2 -my-1 transition-colors"
                  onClick={() => onSelect(appt)}
                >
                  <div className="text-sm font-semibold text-espresso">{time}</div>
                  <div className="text-sm text-taupe truncate">{dogNames}</div>
                  {isCheckedIn && <span className="text-xs text-gold font-medium">Checked in</span>}
                  {appt.status === 'completed' && <span className="text-xs text-green-600 font-medium">Completed</span>}
                </button>

                {/* Right: address + buttons */}
                <div className="flex-shrink-0 flex flex-wrap items-center justify-end gap-2 max-w-[50%] sm:max-w-none">
                  {address && (
                    <span className="text-xs text-taupe max-w-[180px] truncate hidden sm:inline" title={address}>
                      {address}
                    </span>
                  )}
                  {address && (
                    <a
                      href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-blue/10 text-blue hover:bg-blue/20 transition-colors"
                    >
                      Map
                    </a>
                  )}
                  {isScheduled && (
                    <>
                      <button
                        onClick={() => { setCheckingInId(appt.id); onCheckIn(appt.id, true); }}
                        disabled={checkInPending && checkingInId === appt.id}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-gold text-white hover:bg-gold/90 transition-colors disabled:opacity-50"
                      >
                        {checkInPending && checkingInId === appt.id ? 'Checking in…' : 'Check In'}
                      </button>
                      <button
                        onClick={() => { setCheckingInId(appt.id); onCheckIn(appt.id, false); }}
                        disabled={checkInPending && checkingInId === appt.id}
                        title="Check in without notifying the client"
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-gold text-gold hover:bg-gold/10 transition-colors disabled:opacity-50"
                      >
                        Silently
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* Map — lazy loaded on expand */}
      {hasAddresses && <RouteMap appointments={todaysAppts} />}
    </div>
  );
}

// ── Route Map (lazy-loaded) ─────────────────────────────────────────────────

function RouteMap({ appointments }: { appointments: any[] }) {
  const mapRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [mapLoaded, setMapLoaded] = useState(false);
  const [mapError, setMapError] = useState('');

  const addressAppts = appointments.filter((a: any) => a.user?.client_profile?.address);

  // Load Google Maps script only when expanded
  useEffect(() => {
    if (!expanded) return;
    const key = (import.meta as any).env?.VITE_GOOGLE_MAPS_KEY;
    if (!key) { setMapError('Google Maps API key not configured.'); return; }

    const existingScript = document.getElementById('google-maps-script');
    if (existingScript) {
      const google = (window as any).google;
      if (google?.maps) { setMapLoaded(true); return; }
      // Script tag exists but hasn't loaded yet — wait for it
      existingScript.addEventListener('load', () => setMapLoaded(true));
      existingScript.addEventListener('error', () => setMapError('Failed to load Google Maps.'));
      return;
    }

    const script = document.createElement('script');
    script.id = 'google-maps-script';
    script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=marker`;
    script.async = true;
    script.onload = () => setMapLoaded(true);
    script.onerror = () => setMapError('Failed to load Google Maps.');
    document.head.appendChild(script);
  }, [expanded]);

  // Render map when loaded
  useEffect(() => {
    if (!mapLoaded || !mapRef.current || !expanded) return;
    const google = (window as any).google;
    if (!google?.maps) return;
    if (addressAppts.length === 0) return;

    const geocoder = new google.maps.Geocoder();
    const map = new google.maps.Map(mapRef.current, {
      zoom: 11,
      center: { lat: 49.2827, lng: -122.7931 },
      mapTypeControl: false,
      streetViewControl: false,
    });

    const bounds = new google.maps.LatLngBounds();
    let resolved = 0;

    addressAppts.forEach((appt: any, index: number) => {
      const address = appt.user.client_profile.address;
      const label = String(index + 1);
      const dogNames = appt.dogs?.map((d: any) => d.name).join(', ') || 'Appointment';

      geocoder.geocode({ address }, (results: any, status: any) => {
        resolved++;
        if (status !== 'OK' || !results?.[0]) {
          if (resolved === addressAppts.length && bounds.isEmpty?.()) {
            setMapError('Could not geocode any addresses.');
          }
          return;
        }
        const pos = results[0].geometry.location;
        bounds.extend(pos);

        const marker = new google.maps.Marker({
          position: pos,
          map,
          label: { text: label, color: 'white', fontWeight: 'bold', fontSize: '14px' },
          title: `${label}. ${dogNames} — ${address}`,
        });

        const infoWindow = new google.maps.InfoWindow({
          content: `<div style="font-size:13px"><strong>${label}. ${dogNames}</strong><br>${format(new Date(appt.scheduled_time), 'h:mm a')}<br><span style="color:#666">${address}</span></div>`,
        });
        marker.addListener('click', () => infoWindow.open(map, marker));

        // Fit bounds after all geocodes complete
        if (resolved === addressAppts.length) {
          if (addressAppts.length > 1) {
            map.fitBounds(bounds, 60);
          } else {
            map.setCenter(pos);
            map.setZoom(14);
          }
        }
      });
    });
  }, [mapLoaded, expanded]);

  return (
    <Card>
      <button
        className="flex items-center justify-between w-full text-left"
        onClick={() => setExpanded(e => !e)}
      >
        <h2 className="text-lg font-display text-espresso">Route Map</h2>
        <svg
          className={`w-5 h-5 text-taupe transition-transform ${expanded ? 'rotate-180' : ''}`}
          fill="none" stroke="currentColor" viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {expanded && (
        <div className="mt-3">
          {mapError ? (
            <p className="text-xs text-red-500 text-center py-8">{mapError}</p>
          ) : !mapLoaded ? (
            <p className="text-xs text-taupe text-center py-8">Loading map...</p>
          ) : null}
          <div ref={mapRef} className={`w-full h-[400px] rounded-xl overflow-hidden ${!mapLoaded || mapError ? 'hidden' : ''}`} />
        </div>
      )}
    </Card>
  );
}

// ── Upcoming Birthdays ──────────────────────────────────────────────────────

function UpcomingBirthdays({ birthdays }: { birthdays: any[] }) {
  const navigate = useNavigate();

  // Show birthdays in the next 30 days, plus any today
  const upcoming = birthdays.filter((b: any) => {
    const days = differenceInDays(parseISO(b.next_birthday), startOfDay(new Date()));
    return days >= 0 && days <= 30;
  });

  if (upcoming.length === 0) return null;

  return (
    <Card>
      <h2 className="text-lg font-display text-espresso mb-4">Upcoming Birthdays</h2>
      <div className="divide-y divide-cream">
        {upcoming.map((b: any) => {
          const bday = parseISO(b.next_birthday);
          const days = differenceInDays(bday, startOfDay(new Date()));
          const label = days === 0 ? 'Today!' : days === 1 ? 'Tomorrow' : `in ${days} days`;

          return (
            <div key={b.id} className="flex items-center gap-3 py-3">
              <div className="flex-shrink-0 w-8 h-8 rounded-full bg-gold/20 text-gold flex items-center justify-center text-sm font-bold">
                {b.turning_age}
              </div>
              <div className="flex-1 min-w-0">
                <button
                  className="text-sm font-semibold text-espresso hover:text-gold transition-colors text-left"
                  onClick={() => navigate(`/admin/clients/${b.user_id}`)}
                >
                  {b.name}
                </button>
                <div className="text-xs text-taupe">{b.owner_name}</div>
              </div>
              <div className="flex-shrink-0 text-right">
                <div className="text-sm text-espresso">{format(bday, 'MMM d')}</div>
                <div className={`text-xs font-medium ${days === 0 ? 'text-gold' : 'text-taupe'}`}>
                  {label}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

// ── Visit History ───────────────────────────────────────────────────────────

function VisitHistory() {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(true);
  const [clientFilter, setClientFilter] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['visit-history'],
    // Pull the most recent past-dated appointments (sorted desc so recent
    // visits aren't crowded out by older ones under the page-size cap);
    // we filter out cancellations client-side so elapsed-but-uncompleted
    // visits still appear in history.
    queryFn: () => api.get('/admin/appointments', {
      params: { start: '2020-01-01', end: format(new Date(), 'yyyy-MM-dd\'T\'23:59:59'), sort: 'desc', per_page: 200 },
    }).then(r => r.data.data),
  });

  const { data: clientsData } = useQuery({
    queryKey: ['admin-clients-visit-history'],
    queryFn: () => api.get('/admin/clients').then(r => r.data.data),
  });

  const grouped = useMemo(() => {
    if (!data || data.length === 0) return [];
    const now = Date.now();
    const past = data.filter((appt: any) => {
      if (!appt.scheduled_time) return false;
      if (appt.status === 'cancelled') return false;
      if (clientFilter && String(appt.user_id) !== clientFilter) return false;
      const localStr = appt.scheduled_time.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
      return new Date(localStr).getTime() < now;
    });
    if (past.length === 0) return [];
    // Group by calendar week (Sunday start)
    const map = new Map<string, { weekStart: Date; weekEnd: Date; visits: any[] }>();
    for (const appt of past) {
      const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
      const d = new Date(localStr);
      const ws = startOfWeek(d, { weekStartsOn: 0 });
      const we = endOfWeek(d, { weekStartsOn: 0 });
      const key = format(ws, 'yyyy-MM-dd');
      if (!map.has(key)) {
        map.set(key, { weekStart: ws, weekEnd: we, visits: [] });
      }
      map.get(key)!.visits.push(appt);
    }
    // Sort weeks descending (most recent first)
    return Array.from(map.values()).sort(
      (a, b) => b.weekStart.getTime() - a.weekStart.getTime()
    );
  }, [data, clientFilter]);

  if (isLoading || !data || data.length === 0) return null;

  const serviceLabel = (type: string) => {
    if (type === 'walk_30') return '30-Minute Visit';
    if (type === 'walk_60') return '60-Minute Visit';
    if (type === 'pack_hike') return 'Group Hike';
    return type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  };

  return (
    <Card>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <button
          className="flex items-center gap-2"
          onClick={() => setExpanded(v => !v)}
        >
          <h2 className="text-lg font-display text-espresso">Visit History</h2>
          <svg
            className={`w-5 h-5 text-taupe transition-transform ${expanded ? '' : '-rotate-90'}`}
            fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
          </svg>
        </button>
        <select
          className="input text-sm w-auto"
          value={clientFilter}
          onChange={(e) => setClientFilter(e.target.value)}
          onClick={(e) => e.stopPropagation()}
        >
          <option value="">All Clients</option>
          {(clientsData ?? []).map((c: any) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      </div>

      {expanded && (
        <div className="mt-4 space-y-5">
          {grouped.length === 0 && (
            <p className="text-sm text-taupe text-center py-6">No visits found for this client.</p>
          )}
          {grouped.map(group => (
            <div key={format(group.weekStart, 'yyyy-MM-dd')}>
              <div className="text-xs font-semibold text-taupe uppercase tracking-wide mb-2 px-1">
                {format(group.weekStart, 'MMM d')} &ndash; {format(group.weekEnd, 'MMM d, yyyy')}
                <span className="ml-2 text-taupe/60 font-normal normal-case">
                  ({group.visits.length} visit{group.visits.length !== 1 ? 's' : ''})
                </span>
              </div>
              <div className="divide-y divide-cream rounded-xl border border-cream overflow-hidden">
                {group.visits.map((appt: any) => {
                  const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
                  const d = new Date(localStr);
                  const dogs = appt.dogs?.map((dog: any) => dog.name).join(', ') || '';
                  const hasReport = !!appt.visit_report;

                  return (
                    <div key={appt.id} className="flex items-center gap-3 px-4 py-3 hover:bg-cream/30 transition-colors">
                      <div className="flex-shrink-0 w-12 text-center">
                        <div className="text-xs font-bold text-espresso">{format(d, 'EEE')}</div>
                        <div className="text-lg font-bold text-gold leading-tight">{format(d, 'd')}</div>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold text-espresso">
                          <button
                            className="hover:text-gold transition-colors text-left"
                            onClick={() => navigate(`/admin/clients/${appt.user_id}`)}
                          >
                            {appt.user?.name ?? 'Unknown'}
                          </button>
                        </div>
                        <div className="text-xs text-taupe">
                          {dogs && <span>{dogs} &mdash; </span>}
                          {serviceLabel(appt.service_type)}
                        </div>
                      </div>
                      <div className="flex-shrink-0 text-right text-xs text-taupe">
                        {format(d, 'h:mm a')}
                      </div>
                      {hasReport ? (
                        <button
                          onClick={() => navigate(`/admin/report-cards/${appt.visit_report.id}`)}
                          className="flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-medium bg-green-50 text-green-700 hover:bg-green-100 transition-colors"
                        >
                          Report Card
                        </button>
                      ) : (
                        <span className="flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-medium bg-cream text-taupe">
                          No Report
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ── Scheduling Status Dashboard ─────────────────────────────────────────────

function SchedulingDashboard({ data, onSchedule }: { data: any; onSchedule: (userId: number) => void }) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(true);

  if (!data?.data || data.data.length === 0) return null;

  const clients: any[] = data.data;
  const under = clients.filter((c: any) => c.status === 'under');
  const over = clients.filter((c: any) => c.status === 'over');
  const ok = clients.filter((c: any) => c.status === 'ok');
  const paused = clients.filter((c: any) => c.status === 'paused');

  const weekLabel = data.week_start
    ? `Week of ${format(parseISO(data.week_start), 'MMM d')}`
    : 'This Week';

  return (
    <Card>
      <button
        className="flex items-center justify-between w-full text-left"
        onClick={() => setExpanded(e => !e)}
      >
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-display text-espresso">Scheduling Status</h2>
          <span className="text-xs text-taupe">{weekLabel}</span>
        </div>
        <div className="flex items-center gap-3">
          {under.length > 0 && (
            <span className="text-xs font-semibold text-red-600 bg-red-50 px-2 py-0.5 rounded-full">
              {under.length} need{under.length === 1 ? 's' : ''} scheduling
            </span>
          )}
          {over.length > 0 && (
            <span className="text-xs font-semibold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full">
              {over.length} over-scheduled
            </span>
          )}
          <svg
            className={`w-5 h-5 text-taupe transition-transform ${expanded ? 'rotate-180' : ''}`}
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {expanded && (
        <div className="mt-4 space-y-3">
          {/* Under-scheduled clients (need attention) */}
          {under.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-red-600 uppercase tracking-wide mb-2">Needs Scheduling</p>
              <div className="divide-y divide-cream">
                {under.map((c: any) => (
                  <SchedulingRow key={c.user_id} client={c} onSchedule={onSchedule} onNavigate={() => navigate(`/admin/clients/${c.user_id}`)} />
                ))}
              </div>
            </div>
          )}

          {/* Over-scheduled clients */}
          {over.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-amber-600 uppercase tracking-wide mb-2">Over-Scheduled</p>
              <div className="divide-y divide-cream">
                {over.map((c: any) => (
                  <SchedulingRow key={c.user_id} client={c} onSchedule={onSchedule} onNavigate={() => navigate(`/admin/clients/${c.user_id}`)} />
                ))}
              </div>
            </div>
          )}

          {/* On-track clients (collapsible) */}
          {ok.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-green-600 uppercase tracking-wide mb-2">On Track ({ok.length})</p>
              <div className="divide-y divide-cream">
                {ok.map((c: any) => (
                  <SchedulingRow key={c.user_id} client={c} onSchedule={onSchedule} onNavigate={() => navigate(`/admin/clients/${c.user_id}`)} />
                ))}
              </div>
            </div>
          )}

          {/* Paused clients */}
          {paused.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-taupe uppercase tracking-wide mb-2">Paused ({paused.length})</p>
              <div className="divide-y divide-cream">
                {paused.map((c: any) => (
                  <SchedulingRow key={c.user_id} client={c} onSchedule={onSchedule} onNavigate={() => navigate(`/admin/clients/${c.user_id}`)} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function SchedulingRow({ client, onSchedule, onNavigate }: { client: any; onSchedule: (userId: number) => void; onNavigate: () => void }) {
  const c = client;
  const statusColors: Record<string, string> = {
    under: 'text-red-600 bg-red-50',
    over: 'text-amber-600 bg-amber-50',
    ok: 'text-green-600 bg-green-50',
    paused: 'text-taupe bg-cream',
  };

  const dayLabels: Record<string, string> = { monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu', friday: 'Fri', saturday: 'Sat', sunday: 'Sun' };
  const timeLabels: Record<string, string> = { early_morning: 'Early Morning', morning: 'Morning', midday: 'Midday', afternoon: 'Afternoon', evening: 'Evening', morning_7_10: 'Morning', midday_11_2: 'Midday', afternoon_3_6: 'Afternoon', evening_6_9: 'Evening' };
  const prefDays = (c.preferred_days || []).map((d: string) => dayLabels[d] || d);
  const prefTimes = (c.preferred_times || []).map((t: string) => timeLabels[t] || t);

  return (
    <div className="flex items-center gap-3 py-2.5">
      <button className="flex-1 min-w-0 text-left" onClick={onNavigate}>
        <div className="text-sm font-semibold text-espresso hover:text-gold transition-colors">{c.name}</div>
        <div className="text-xs text-taupe">{c.dogs?.join(', ')}{c.plan ? ` — ${c.plan}` : ''}</div>
        {(prefDays.length > 0 || prefTimes.length > 0) && (
          <div className="text-xs text-blue-600 mt-0.5">
            {prefDays.length > 0 && <span>Preferred Days: {prefDays.join(', ')}</span>}
            {prefDays.length > 0 && prefTimes.length > 0 && <span> · </span>}
            {prefTimes.length > 0 && <span>Times: {prefTimes.join(', ')}</span>}
          </div>
        )}
      </button>
      <div className="flex items-center gap-2">
        <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${statusColors[c.status] ?? ''}`}>
          {c.scheduled}/{c.quota}
        </span>
        {c.status === 'under' && (
          <button
            onClick={() => onSchedule(c.user_id)}
            className="px-3 py-1 rounded-lg text-xs font-semibold bg-gold text-white hover:bg-gold/90 transition-colors"
          >
            Schedule
          </button>
        )}
      </div>
    </div>
  );
}
