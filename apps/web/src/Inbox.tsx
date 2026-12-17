import { useCallback, useEffect, useState } from 'react';
import { api, message } from './api';
import { ErrorBox } from './ui';

export interface Notice {
  id: string;
  templateId: string;
  title: string;
  body: string;
  /** An in-app path (/app/...) or an https link (a payment page). */
  url: string | null;
  createdAt: string;
  readAt: string | null;
}

/** How many unread messages the signed-in person has: checked on open, every minute, and when asked. */
export function useUnread(enabled: boolean): [number, () => void] {
  const [n, setN] = useState(0);
  const check = useCallback(() => {
    if (!enabled) return;
    api<{ unread: number }>('/me/notifications')
      .then((r) => setN(r.unread))
      .catch(() => undefined);
  }, [enabled]);
  useEffect(() => {
    check();
    if (!enabled) return;
    const t = setInterval(check, 60_000);
    return () => clearInterval(t);
  }, [check, enabled]);
  return [n, check];
}

/** The bell in the header, with the unread count. The count is in its name, not only the badge. */
export function Bell({ unread, onClick }: { unread: number; onClick: () => void }) {
  return (
    <button className="bell" onClick={onClick} aria-label={unread ? `Messages, ${unread} unread` : 'Messages'}>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" />
      </svg>
      {unread > 0 && <span className="bell-count">{unread > 9 ? '9+' : unread}</span>}
    </button>
  );
}

const when = (iso: string) => {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
};

/** Every message sent to the person in the app, newest first. Opening one marks it read. */
export function Inbox({ go, onRead }: { go: (p: string) => void; onRead: () => void }) {
  const [items, setItems] = useState<Notice[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api<{ items: Notice[]; unread: number }>('/me/notifications')
        .then((r) => (setItems(r.items), setError(null)))
        .catch((e) => setError(message(e))),
    [],
  );
  useEffect(() => void load(), [load]);

  const open = async (n: Notice) => {
    if (!n.readAt) {
      await api('/me/notifications/read', { body: { ids: [n.id] } }).catch(() => undefined);
      onRead();
    }
    if (n.url?.startsWith('/app/')) go(n.url);
    else if (n.url?.startsWith('https://')) window.location.href = n.url;
    else void load();
  };
  const readAll = async () => {
    await api('/me/notifications/read', { body: {} }).catch(() => undefined);
    onRead();
    void load();
  };
  const unread = items?.filter((n) => !n.readAt).length ?? 0;

  return (
    <section>
      <div className="row">
        <h1>Messages</h1>
        {unread > 0 && (
          <button className="link" onClick={() => void readAll()}>
            Mark all read
          </button>
        )}
      </div>
      <ErrorBox error={error} />
      {items && items.length === 0 && <p className="muted">No messages yet. Updates on your deliveries, payments and documents appear here.</p>}
      <div className="inbox">
        {items?.map((n) => (
          <button key={n.id} className={`inbox-item${n.readAt ? '' : ' unread'}`} onClick={() => void open(n)}>
            <span className="row">
              <strong>{n.title}</strong>
              <span className="small muted">{when(n.createdAt)}</span>
            </span>
            <span className="small">{n.body}</span>
            {!n.readAt && <span className="visually-hidden">Unread</span>}
          </button>
        ))}
      </div>
    </section>
  );
}
