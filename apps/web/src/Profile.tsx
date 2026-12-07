import { brand } from '@project/domain';
import { useEffect, useState } from 'react';
import { BvnPanel } from './Bvn';
import { Documents } from './Documents';
import { pushState, turnOffPush, turnOnPush, type PushState } from './push';
import { ErrorBox, useAction } from './ui';
import { PayoutAccount, useRider } from './Rider';

const RIDER_STATUS = {
  pending: { label: 'Being checked', tone: 'neutral' },
  active: { label: 'Active', tone: 'good' },
  suspended: { label: 'Paused', tone: 'bad' },
} as const;

export function ProfileTab({ me, onSignOut }: { me: { fullName: string | null; phone: string | null }; onSignOut: () => void }) {
  const { rider } = useRider();
  return (
    <section>
      <h1>Profile</h1>
      <div className="panel">
        <div className="label">Name</div>
        <div>{me.fullName}</div>
        <div className="label" style={{ marginTop: 12 }}>
          Phone
        </div>
        <div>{me.phone}</div>
        <div className="small muted" style={{ marginTop: 8 }}>
          Your name must match your ID. Call us to change it.
        </div>
      </div>
      {rider && (
        <div className="panel">
          <div className="row">
            <h2 style={{ margin: 0 }}>Rider {rider.reference}</h2>
            <span className={`badge ${RIDER_STATUS[rider.status].tone}`}>{RIDER_STATUS[rider.status].label}</span>
          </div>
          <div className="small muted">{rider.kind === 'financed' ? `Riding a financed bike (${rider.financeReference})` : 'Riding your own motorcycle'}</div>
          {rider.statusNote && <div className="small">{rider.statusNote}</div>}
        </div>
      )}
      <Notifications rider={!!rider && rider.status === 'active'} />
      {rider && <PayoutAccount />}
      <BvnPanel />
      <Documents />
      <div className="panel">
        <h2>Help</h2>
        <div className="small">
          Call <a href={`tel:${brand.supportPhone}`}>{brand.supportPhone}</a> or email <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a>.
        </div>
      </div>
      <button className="secondary" onClick={onSignOut}>
        Sign out
      </button>
    </section>
  );
}

/** Turn phone notifications on or off for this device. */
export function Notifications({ rider }: { rider: boolean }) {
  const [state, setState] = useState<PushState | null>(null);
  const a = useAction();
  useEffect(() => {
    void pushState().then(setState).catch(() => setState('unsupported'));
  }, []);
  if (state === null) return null;
  return (
    <div className="panel">
      <h2>Notifications</h2>
      <p className="small muted">{rider ? 'New jobs near you, your deliveries, and payments.' : 'Your deliveries and payments.'}</p>
      {state === 'on' && (
        <div className="row">
          <span className="small">On for this phone.</span>
          <button className="link" disabled={a.busy} onClick={() => void a.run(async () => (await turnOffPush(), setState('off')))}>
            Turn off
          </button>
        </div>
      )}
      {state === 'off' && (
        <button className="secondary" disabled={a.busy} onClick={() => void a.run(async () => (await turnOnPush(), setState('on')))}>
          Turn on notifications
        </button>
      )}
      {state === 'blocked' && <p className="small">Notifications are blocked for this site. Allow them in your browser settings, then come back.</p>}
      {state === 'needs-install' && <p className="small">On iPhone, first add this app to your Home Screen (Share, then Add to Home Screen), then open it from there.</p>}
      {state === 'unsupported' && <p className="small muted">This phone's browser cannot show notifications.</p>}
      <ErrorBox error={a.error} />
    </div>
  );
}
