import React from 'react';
import { Button } from '@/components/ui/Button';

interface PaginationProps {
  /** Laravel paginator response (current_page/last_page/from/to/total). */
  meta: { last_page?: number; from?: number | null; to?: number | null; total?: number } | undefined;
  page: number;
  onPageChange: (page: number) => void;
  className?: string;
}

/** Previous / Next controls for a Laravel-paginated list. Renders nothing
 *  when everything fits on one page. */
export function Pagination({ meta, page, onPageChange, className = '' }: PaginationProps) {
  const lastPage = meta?.last_page ?? 1;
  if (lastPage <= 1) return null;

  const go = (p: number) => {
    onPageChange(Math.min(lastPage, Math.max(1, p)));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className={`flex flex-wrap items-center justify-between gap-3 text-sm ${className}`}>
      <span className="text-taupe">
        Showing {meta?.from}–{meta?.to} of {meta?.total}
      </span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go(page - 1)}>
          ← Previous
        </Button>
        <span className="text-espresso px-2 whitespace-nowrap">Page {page} of {lastPage}</span>
        <Button size="sm" variant="outline" disabled={page >= lastPage} onClick={() => go(page + 1)}>
          Next →
        </Button>
      </div>
    </div>
  );
}
