import { brand } from '@project/domain';
import { BvnPanel } from './Bvn';
import { Documents } from './Documents';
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
