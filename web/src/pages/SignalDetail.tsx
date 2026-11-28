import type { Session, SignalStatus } from '../api';
import { api } from '../api';
import { SignalReader } from '../components/SignalReader';
import { useState } from 'react';
import { signalsChanged } from './Overview';

/** Full-page view of one signal (used on phones and for direct links). */
export function SignalDetail({ session, id }: { session: Session; id: string }) {
  const [version, setVersion] = useState(0);
  async function decide(sid: string, to: SignalStatus, note?: string) {
    await api(session, `/v1/signals/${sid}`, { method: 'PATCH', body: { status: to, note } });
    signalsChanged();
    setVersion((v) => v + 1);
  }
  return (
    <div className="detail-page">
      <p className="crumb"><a href="#/signals">Signal</a></p>
      <div className="reader-card"><SignalReader session={session} id={id} decide={decide} version={version} /></div>
    </div>
  );
}
