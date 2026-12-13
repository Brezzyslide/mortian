import { useCallback, useEffect, useState } from 'react';
import { api, message, uploadFile } from './api';
import { position } from './Rider';
import { shrinkImage } from './shrink';
import { date, ErrorBox, useAction } from './ui';

type ItemKey =
  | 'profile'
  | 'drivers_licence'
  | 'vehicle'
  | 'motorcycle_insurance'
  | 'vehicle_licence'
  | 'roadworthiness'
  | 'bike_front'
  | 'bike_left'
  | 'bike_right'
  | 'bike_tyres'
  | 'bike_with_rider';

interface Item {
  key: ItemKey;
  required: boolean;
  state: 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired' | 'refresh_due';
  ok: boolean;
  expiresOn: string | null;
  note: string | null;
}
interface Onboarding {
  kind: 'own_bike' | 'financed';
  profile: Record<string, unknown> | null;
  vehicle: { plate: string; make: string; model: string; year: number; colour: string; hasBox: boolean } | null;
  items: Item[];
  complete: boolean;
}

const LABEL: Record<ItemKey, string> = {
  profile: 'Your details',
  drivers_licence: "Driver's licence",
  vehicle: 'Your bike',
  motorcycle_insurance: 'Bike insurance (third party)',
  vehicle_licence: 'Vehicle licence',
  roadworthiness: 'Roadworthiness certificate (optional)',
  bike_front: 'Photo: front, plate readable',
  bike_left: 'Photo: left side',
  bike_right: 'Photo: right side',
  bike_tyres: 'Photo: tyres',
  bike_with_rider: 'Photo: you with the bike',
};
const STATE: Record<Item['state'], { text: string; tone: string }> = {
  missing: { text: 'To do', tone: 'neutral' },
  submitted: { text: 'Being checked', tone: 'neutral' },
  rejected: { text: 'Redo', tone: 'bad' },
  accepted: { text: 'Done', tone: 'good' },
  expired: { text: 'Expired', tone: 'bad' },
  refresh_due: { text: 'Retake soon', tone: 'warn' },
};
const PAPERS: Partial<Record<ItemKey, { number: boolean; hint: string }>> = {
  drivers_licence: { number: true, hint: 'It must cover motorcycles.' },
  motorcycle_insurance: { number: true, hint: 'The certificate for this bike. Enter the policy number.' },
  vehicle_licence: { number: true, hint: 'The licence for this bike, or proof you own it.' },
  roadworthiness: { number: false, hint: 'Optional. It does not stop you riding.' },
};
const PHOTO_HINT: Partial<Record<ItemKey, string>> = {
  bike_front: 'Stand in front of the bike. The plate number must be readable.',
  bike_left: 'The whole left side of the bike.',
  bike_right: 'The whole right side of the bike.',
  bike_tyres: 'Close enough to see the tread on both tyres.',
  bike_with_rider: 'Ask someone to take you standing beside the bike.',
};

/** What a rider still has to do. Shown until every item is done; kept visible after for renewals. */
export function RiderOnboarding({ onChanged }: { onChanged?: () => void }) {
  const [data, setData] = useState<Onboarding | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ItemKey | null>(null);
  const load = useCallback(() => {
    api<Onboarding>('/me/rider/onboarding')
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(message(e)));
  }, []);
  useEffect(load, [load]);
  const done = () => {
    setOpen(null);
    load();
    onChanged?.();
  };

  if (error) return <ErrorBox error={error} />;
  if (!data) return <p className="muted">Loading…</p>;
  const todo = data.items.filter((i) => i.required && i.state !== 'accepted' && i.state !== 'submitted').length;
  return (
    <div className="panel">
      <h2>{data.complete ? 'Your rider documents' : 'Finish your rider application'}</h2>
      {!data.complete && (
        <p className="small">
          {todo === 0 ? 'Everything is sent. We will text you when you are approved.' : `${todo} thing${todo === 1 ? '' : 's'} left to do. You can stop and come back any time.`}
        </p>
      )}
      <ul className="checklist">
        {data.items.map((i) => (
          <li key={i.key}>
            <button type="button" className="link row" onClick={() => setOpen(open === i.key ? null : i.key)} aria-expanded={open === i.key}>
              <span>{LABEL[i.key]}</span>
              <span className={`badge ${STATE[i.state].tone}`}>{STATE[i.state].text}</span>
            </button>
            {i.expiresOn && <p className="small muted">Valid until {date(i.expiresOn)}</p>}
            {i.note && <p className="small error">{i.note}</p>}
            {open === i.key && (
              <div className="step">
                {i.key === 'profile' && <ProfileStep current={data.profile} onDone={done} />}
                {i.key === 'vehicle' && <VehicleStep current={data.vehicle} onDone={done} />}
                {PAPERS[i.key] && <PaperStep kind={i.key} {...PAPERS[i.key]!} onDone={done} />}
                {PHOTO_HINT[i.key] && <PhotoStep kind={i.key} hint={PHOTO_HINT[i.key]!} onDone={done} />}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function ProfileStep({ current, onDone }: { current: Record<string, unknown> | null; onDone: () => void }) {
  const c = current ?? {};
  const [f, setF] = useState({
    addressLine: str(c.addressLine),
    area: str(c.area),
    landmark: str(c.landmark),
    lga: str(c.lga),
    state: str(c.state) || 'Nasarawa',
    yearsRiding: typeof c.yearsRiding === 'number' ? String(c.yearsRiding) : '',
    dispatchBefore: c.dispatchBefore === true,
    dispatchWith: str(c.dispatchWith),
    androidPhone: c.androidPhone !== false,
    gName: str(c.guarantorName),
    gPhone: str(c.guarantorPhone),
    gRel: str(c.guarantorRelationship),
    gAddress: str(c.guarantorAddress),
    eName: str(c.emergencyName),
    ePhone: str(c.emergencyPhone),
    eRel: str(c.emergencyRelationship),
    terms: false,
    location: false,
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target instanceof HTMLInputElement && e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          await api('/me/rider/profile', {
            method: 'PUT',
            body: {
              addressLine: f.addressLine,
              area: f.area,
              landmark: f.landmark,
              lga: f.lga,
              state: f.state,
              yearsRiding: Number(f.yearsRiding),
              dispatchBefore: f.dispatchBefore,
              dispatchWith: f.dispatchBefore && f.dispatchWith.trim() ? f.dispatchWith : null,
              androidPhone: f.androidPhone,
              guarantor: { name: f.gName, phone: f.gPhone, relationship: f.gRel, address: f.gAddress },
              emergency: { name: f.eName, phone: f.ePhone, relationship: f.eRel },
              acceptTerms: f.terms,
              acceptLocation: f.location,
            },
          });
          onDone();
        });
      }}
    >
      <h3>Where you live</h3>
      <label>
        Street and house number
        <input value={f.addressLine} onChange={set('addressLine')} required />
      </label>
      <label>
        Area
        <input value={f.area} onChange={set('area')} placeholder="e.g. Mararaba" required />
      </label>
      <label>
        Landmark
        <input value={f.landmark} onChange={set('landmark')} placeholder="e.g. opposite the mosque" required />
      </label>
      <label>
        Local government area
        <input value={f.lga} onChange={set('lga')} placeholder="e.g. Karu" required />
      </label>
      <label>
        State
        <input value={f.state} onChange={set('state')} required />
      </label>
      <h3>Riding</h3>
      <label>
        Years riding a motorcycle
        <input inputMode="numeric" value={f.yearsRiding} onChange={(e) => setF({ ...f, yearsRiding: e.target.value.replace(/\D/g, '').slice(0, 2) })} required />
      </label>
      <label className="radio">
        <input type="checkbox" checked={f.dispatchBefore} onChange={set('dispatchBefore')} /> I have done dispatch work before
      </label>
      {f.dispatchBefore && (
        <label>
          Who with
          <input value={f.dispatchWith} onChange={set('dispatchWith')} placeholder="Company or yourself" />
        </label>
      )}
      <label className="radio">
        <input type="checkbox" checked={f.androidPhone} onChange={set('androidPhone')} /> This phone can stay on with location for a whole shift
      </label>
      <h3>Guarantor</h3>
      <p className="small muted">Someone who knows you well and will vouch for you. Not you.</p>
      <label>
        Full name
        <input value={f.gName} onChange={set('gName')} required />
      </label>
      <label>
        Phone
        <input type="tel" value={f.gPhone} onChange={set('gPhone')} placeholder="080..." required />
      </label>
      <label>
        How you know them
        <input value={f.gRel} onChange={set('gRel')} placeholder="e.g. uncle, employer" required />
      </label>
      <label>
        Their address
        <input value={f.gAddress} onChange={set('gAddress')} required />
      </label>
      <h3>Emergency contact</h3>
      <label>
        Full name
        <input value={f.eName} onChange={set('eName')} required />
      </label>
      <label>
        Phone
        <input type="tel" value={f.ePhone} onChange={set('ePhone')} placeholder="080..." required />
      </label>
      <label>
        Relationship
        <input value={f.eRel} onChange={set('eRel')} required />
      </label>
      <h3>Agreements</h3>
      <label className="radio">
        <input type="checkbox" checked={f.terms} onChange={set('terms')} /> I accept the rider terms: the commission, handing in cash I collect, and how I treat customers
      </label>
      <label className="radio">
        <input type="checkbox" checked={f.location} onChange={set('location')} /> I agree my location is shared while I am online, and only then
      </label>
      <button disabled={a.busy || !f.terms || !f.location}>{a.busy ? 'Saving…' : 'Save my details'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

function VehicleStep({ current, onDone }: { current: Onboarding['vehicle']; onDone: () => void }) {
  const [f, setF] = useState({
    plate: current?.plate ?? '',
    make: current?.make ?? '',
    model: current?.model ?? '',
    year: current ? String(current.year) : '',
    colour: current?.colour ?? '',
    hasBox: current?.hasBox ?? false,
  });
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void a.run(async () => {
          await api('/me/rider/vehicle', { method: 'PUT', body: { ...f, year: Number(f.year) } });
          onDone();
        });
      }}
    >
      <label>
        Plate number
        <input value={f.plate} onChange={(e) => setF({ ...f, plate: e.target.value.toUpperCase() })} placeholder="e.g. KRU 123 AB" required />
      </label>
      <label>
        Make
        <input value={f.make} onChange={(e) => setF({ ...f, make: e.target.value })} placeholder="e.g. Bajaj" required />
      </label>
      <label>
        Model
        <input value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} placeholder="e.g. Boxer" required />
      </label>
      <label>
        Year
        <input inputMode="numeric" value={f.year} onChange={(e) => setF({ ...f, year: e.target.value.replace(/\D/g, '').slice(0, 4) })} required />
      </label>
      <label>
        Colour
        <input value={f.colour} onChange={(e) => setF({ ...f, colour: e.target.value })} required />
      </label>
      <label className="radio">
        <input type="checkbox" checked={f.hasBox} onChange={(e) => setF({ ...f, hasBox: e.target.checked })} /> It has a delivery box
      </label>
      <button disabled={a.busy}>{a.busy ? 'Saving…' : 'Save bike'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

function PaperStep({ kind, number, hint, onDone }: { kind: ItemKey; number: boolean; hint: string; onDone: () => void }) {
  const [num, setNum] = useState('');
  const [name, setName] = useState('');
  // A licence is also an ID: staff compare the name printed on it with the rider's.
  const printedName = kind === 'drivers_licence';
  const [expires, setExpires] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const a = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!file) return;
        void a.run(async () => {
          await uploadFile(`/me/documents?kind=${kind}`, await shrinkImage(file), {
            'x-document-expires': expires,
            ...(number ? { 'x-document-number': num } : {}),
            ...(printedName ? { 'x-document-name': encodeURIComponent(name) } : {}),
          });
          onDone();
        });
      }}
    >
      <p className="small muted">{hint}</p>
      {number && (
        <label>
          Number on the document
          <input value={num} onChange={(e) => setNum(e.target.value.toUpperCase())} autoComplete="off" required />
        </label>
      )}
      {printedName && (
        <label>
          Your name exactly as printed on it
          <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" required />
        </label>
      )}
      <label>
        Expiry date
        <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} required />
      </label>
      <label>
        Photo or PDF of the document
        <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required />
      </label>
      <button disabled={a.busy || !file}>{a.busy ? 'Sending…' : 'Send'}</button>
      <ErrorBox error={a.error} />
    </form>
  );
}

/**
 * A bike photo is taken here, with the camera, now. The phone's camera is opened directly
 * (capture), the file's own time is used as when it was taken, and the location is read at the
 * same moment; the API refuses a photo older than 15 minutes or without a location.
 */
function PhotoStep({ kind, hint, onDone }: { kind: ItemKey; hint: string; onDone: () => void }) {
  const a = useAction();
  return (
    <div>
      <p className="small">{hint}</p>
      <label className="button">
        {a.busy ? 'Sending…' : 'Take photo'}
        <input
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          disabled={a.busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            void a.run(async () => {
              const at = await position();
              await uploadFile(`/me/documents?kind=${kind}`, await shrinkImage(file), {
                // A photo just taken has a file time of now; one picked from the gallery does not, and is refused.
                'x-capture-at': new Date(file.lastModified || Date.now()).toISOString(),
                'x-capture-lat': String(at.lat),
                'x-capture-lng': String(at.lng),
              });
              onDone();
            });
          }}
        />
      </label>
      <ErrorBox error={a.error} />
    </div>
  );
}
