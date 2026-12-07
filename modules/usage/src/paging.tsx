import { Button } from "@pi-spore/ui";
import { useState } from "react";

const PAGE_SIZE = 10;

function Pager({
  page,
  last,
  total,
  setPage,
}: {
  page: number;
  last: number;
  total: number;
  setPage: (page: number) => void;
}) {
  if (total <= PAGE_SIZE) return null;
  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-muted">
      <span>
        Rows {page * PAGE_SIZE + 1} to {Math.min(total, (page + 1) * PAGE_SIZE)} of {total}
      </span>
      <Button disabled={page === 0} onClick={() => setPage(page - 1)}>
        Previous
      </Button>
      <Button disabled={page >= last} onClick={() => setPage(page + 1)}>
        Next
      </Button>
    </div>
  );
}

/** Pages rows in the browser. New data can leave the page empty, so a page past the end shows the last page. */
export function usePage<T>(rows: readonly T[]) {
  const [page, setPage] = useState(0);
  const last = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1);
  const shown = Math.min(page, last);
  return {
    rows: rows.slice(shown * PAGE_SIZE, (shown + 1) * PAGE_SIZE),
    pager: <Pager page={shown} last={last} total={rows.length} setPage={setPage} />,
    reset: () => setPage(0),
  };
}
