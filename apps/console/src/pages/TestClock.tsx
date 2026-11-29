import { api, ApiError } from '../api';
import { ErrorBox, Notice, Page, useAction, useLoad } from '../components/ui';

interface Clock {
  today: string;
  realToday: string;
  offsetDays: number;
}

/**
 * Local testing only: move "today" forward to see instalments fall due, arrears, notices and
 * repossession review without waiting. Every skipped day runs the nightly job, as the
 * scheduler would. Forward only; `pnpm local:reset` starts again from the real date.
 */
export function TestClock() {
  const { data, error, reload } = useLoad(() => api<Clock>('/admin/dev/clock'));
  const move = useAction();
  const off = error instanceof ApiError && error.status === 404;
  const advance = (days: number) =>
    move.run(() => api('/admin/dev/clock/advance', { body: { days } })).then((ok) => ok && reload());

  return (
    <Page title="Test clock">
      {off ? (
        <p className="muted">The test clock only exists when running locally (pnpm local).</p>
      ) : (
        <>
          <Notice>
            Moves the date that loans, arrears and payments use. It only goes forward. Sign-in and signing links keep real time. To go back to today, reset the local data (pnpm local:reset).
          </Notice>
          <ErrorBox error={error} />
          {data && (
            <div className="panel">
              <p style={{ fontSize: 20, margin: '0 0 6px' }}>
                Today is <strong>{data.today}</strong>
              </p>
              <p className="muted" style={{ marginTop: 0 }}>
                {data.offsetDays === 0 ? 'Same as the real date.' : `${data.offsetDays} days ahead of the real date (${data.realToday}).`}
              </p>
              <div className="row">
                {[1, 7, 14, 30].map((d) => (
                  <button key={d} className="secondary" disabled={move.busy} onClick={() => void advance(d)}>
                    +{d} day{d > 1 ? 's' : ''}
                  </button>
                ))}
              </div>
              <p className="muted">Each move runs the nightly job for every day skipped: instalments fall due, penalties accrue, notices go to Sandbox SMS.</p>
            </div>
          )}
          <ErrorBox error={move.error} />
        </>
      )}
    </Page>
  );
}
