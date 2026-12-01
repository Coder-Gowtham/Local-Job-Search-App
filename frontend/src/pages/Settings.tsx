import { useEffect, useState } from 'react';
import { api } from '../api';
import { ChangePassword } from '../components/AuthGate';

export function SettingsPage({ onSaved }: { onSaved: () => void }) {
  const [minutes, setMinutes] = useState<number | ''>('');
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    api<{ syncIntervalMinutes: number }>('GET', '/settings').then((s) => setMinutes(s.syncIntervalMinutes));
  }, []);

  return (
    <div className="page">
      <h1>Settings</h1>
      <div className="card form narrow">
        <label>
          Sync interval (minutes)
          <input type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value ? Number(e.target.value) : '')} />
        </label>
        <span className="muted small">
          Boards are synced at backend startup and then on this interval, whether or not this tab is open — as long as Docker is running and
          the laptop is awake and online. Keep it ≥ 5 minutes to be polite to the providers.
        </span>
        <div className="row-gap">
          <button
            className="primary"
            disabled={!minutes}
            onClick={async () => {
              try {
                await api('PUT', '/settings', { syncIntervalMinutes: minutes });
                setMsg('Saved — next sync rescheduled.');
                onSaved();
              } catch (e) {
                setMsg((e as Error).message);
              }
            }}
          >
            Save
          </button>
          {msg && <span className="small muted">{msg}</span>}
        </div>
      </div>
      <ChangePassword />
    </div>
  );
}
