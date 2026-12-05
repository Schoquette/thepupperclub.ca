import React, { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { Pagination } from '@/components/ui/Pagination';
import { Link } from 'react-router-dom';
import api from '@/lib/api';
import { useAuth } from '@/contexts/AuthContext';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { PageLoader } from '@/components/ui/LoadingSpinner';
import { format } from 'date-fns';

export default function AdminReportCardsPage() {
  const { user } = useAuth();
  const isTeamMember = user?.role === 'team_member';
  const [statusFilter, setStatusFilter] = useState<'all' | 'sent' | 'draft'>('all');
  const [clientFilter, setClientFilter] = useState('');
  const [page, setPage] = useState(1);
  const qc = useQueryClient();

  const dismissDue = useMutation({
    mutationFn: (appointmentId: number) =>
      api.post(`/admin/appointments/${appointmentId}/dismiss-report-card`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-report-cards-due'] }),
  });

  const { data, isLoading } = useQuery({
    queryKey: ['admin-report-cards', statusFilter, clientFilter, page],
    queryFn: () =>
      api
        .get('/admin/report-cards', {
          params: {
            ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
            // Client filter runs server-side so it covers every page, not
            // just the one loaded.
            ...(clientFilter ? { user_id: clientFilter } : {}),
            page,
          },
        })
        .then((r) => r.data),
    placeholderData: keepPreviousData,
  });

  const { data: dueData } = useQuery({
    queryKey: ['admin-report-cards-due'],
    queryFn: () => api.get('/admin/report-cards/due').then((r) => r.data),
    enabled: !isTeamMember,
  });

  const { data: clientsData } = useQuery({
    queryKey: ['admin-clients-list', isTeamMember],
    queryFn: () => api.get(isTeamMember ? '/admin/my/clients' : '/admin/clients').then((r) => r.data.data),
  });

  const dueAppointments: any[] = dueData?.data ?? [];
  const reports = data?.data ?? [];

  // Filter due appointments by client
  const filteredDue = useMemo(() => {
    if (!clientFilter) return dueAppointments;
    return dueAppointments.filter((a: any) => String(a.user_id) === clientFilter);
  }, [dueAppointments, clientFilter]);

  // Filter report cards by client
  const filteredReports = reports;

  // Group report cards by date
  const groupedReports = useMemo(() => {
    const map = new Map<string, any[]>();
    filteredReports.forEach((r: any) => {
      const dateStr = r.arrival_time
        ? new Date(r.arrival_time).toDateString()
        : r.appointment?.scheduled_time
          ? new Date(r.appointment.scheduled_time).toDateString()
          : new Date(r.created_at).toDateString();
      const existing = map.get(dateStr) ?? [];
      existing.push(r);
      map.set(dateStr, existing);
    });
    return Array.from(map.entries()).map(([dateStr, items]) => ({
      dateStr,
      date: new Date(dateStr),
      items,
    }));
  }, [filteredReports]);

  if (isLoading) return <PageLoader />;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="page-title">Report Cards</h1>
        <Link to="/admin/report-cards/new">
          <Button size="sm">+ New Report Card</Button>
        </Link>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex gap-2">
          {(['all', 'sent', 'draft'] as const).map((f) => (
            <button
              key={f}
              onClick={() => { setStatusFilter(f); setPage(1); }}
              className={`px-3 py-1.5 rounded-full text-sm font-medium capitalize transition-colors ${
                statusFilter === f
                  ? 'bg-espresso text-cream'
                  : 'bg-white text-taupe hover:text-espresso'
              }`}
            >
              {f}
            </button>
          ))}
        </div>

        <div>
          <select
            className="input text-sm"
            value={clientFilter}
            onChange={(e) => { setClientFilter(e.target.value); setPage(1); }}
          >
            <option value="">All Clients</option>
            {(clientsData ?? []).map((c: any) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Due Report Cards */}
      {filteredDue.length > 0 && (
        <div>
          <h2 className="text-xs font-semibold text-red-500 uppercase tracking-wide mb-2 px-1">
            Report Cards Due ({filteredDue.length})
          </h2>
          <Card padding="none">
            <div className="divide-y divide-cream">
              {filteredDue.map((appt: any) => {
                const localStr = appt.scheduled_time?.replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '');
                const d = new Date(localStr);
                const dogNames = appt.dogs?.map((dog: any) => dog.name).join(', ') || '';
                return (
                  <div key={appt.id} className="flex items-center gap-4 px-5 py-3 hover:bg-cream/50 transition-colors">
                    <div className="h-9 w-9 rounded-full bg-red-100 text-red-500 flex items-center justify-center text-xs font-bold flex-shrink-0">
                      {appt.user?.name?.charAt(0)}
                    </div>
                    <Link
                      to={`/admin/report-cards/new?appointment_id=${appt.id}&user_id=${appt.user_id}`}
                      className="flex-1 min-w-0"
                    >
                      <div className="text-sm font-semibold text-espresso">{appt.user?.name}</div>
                      <div className="text-xs text-taupe mt-0.5">
                        {dogNames && <span>{dogNames} — </span>}
                        {appt.service_type === 'walk_30' ? '30-Minute Visit' : appt.service_type === 'walk_60' ? '60-Minute Visit' : appt.service_type?.replace(/_/g, ' ')}
                      </div>
                    </Link>
                    <div className="text-xs text-taupe flex-shrink-0">
                      {format(d, 'MMM d, yyyy · h:mm a')}
                    </div>
                    <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-600 flex-shrink-0">
                      Due
                    </span>
                    <button
                      onClick={() => dismissDue.mutate(appt.id)}
                      className="text-taupe hover:text-espresso text-lg leading-none flex-shrink-0 ml-1"
                      title="Dismiss"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </Card>
        </div>
      )}

      {/* Existing Report Cards grouped by day */}
      {filteredReports.length === 0 ? (
        <Card>
          <p className="text-center py-8 text-taupe">No report cards found.</p>
        </Card>
      ) : (
        <div className="space-y-6">
          {groupedReports.map((group) => (
            <div key={group.dateStr}>
              <h3 className="text-xs font-semibold text-taupe uppercase tracking-wide mb-2 px-1">
                {format(group.date, 'EEEE, MMMM d, yyyy')}
              </h3>
              <Card padding="none">
                <div className="divide-y divide-cream">
                  {group.items.map((r: any) => (
                    <Link
                      key={r.id}
                      to={`/admin/report-cards/${r.id}`}
                      className="flex items-center gap-4 px-5 py-4 hover:bg-cream/50 transition-colors"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold text-espresso text-sm">
                          {r.user?.name ?? r.appointment?.user?.name ?? '—'}
                        </div>
                        <div className="text-xs text-taupe mt-0.5">
                          {r.arrival_time
                            ? format(new Date(r.arrival_time), 'h:mm a')
                            : r.appointment?.scheduled_time
                              ? format(new Date(r.appointment.scheduled_time), 'h:mm a')
                              : ''}
                          {r.appointment?.service_type && (
                            <span className="ml-1.5 text-taupe/70">
                              — {r.appointment.service_type === 'walk_30' ? '30-Minute Visit' : r.appointment.service_type === 'walk_60' ? '60-Minute Visit' : r.appointment.service_type.replace(/_/g, ' ')}
                            </span>
                          )}
                        </div>
                      </div>
                      {r.group_report_id && (
                        <span className="text-[11px] font-semibold px-2 py-1 rounded-full flex-shrink-0 bg-blue/10 text-blue">
                          Group Hike
                        </span>
                      )}
                      <span
                        className={`text-xs font-semibold px-2.5 py-1 rounded-full flex-shrink-0 ${
                          r.sent_at ? 'bg-green-50 text-green-700' : 'bg-cream text-taupe'
                        }`}
                      >
                        {r.sent_at ? 'Sent' : 'Draft'}
                      </span>
                      {r.sent_at && (
                        <span
                          className={`text-xs font-semibold px-2.5 py-1 rounded-full flex-shrink-0 ${
                            r.viewed_at ? 'bg-blue/10 text-blue' : 'bg-cream text-taupe'
                          }`}
                          title={r.viewed_at ? `Viewed ${format(new Date(r.viewed_at), 'MMM d, h:mm a')}` : 'Not yet viewed'}
                        >
                          {r.viewed_at ? 'Viewed' : 'Unviewed'}
                        </span>
                      )}
                    </Link>
                  ))}
                </div>
              </Card>
            </div>
          ))}
        </div>
      )}

      <Pagination meta={data} page={page} onPageChange={setPage} />
    </div>
  );
}
