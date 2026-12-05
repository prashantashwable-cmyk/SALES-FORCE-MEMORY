import { useState, type FormEvent } from 'react';
import { post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { errorText } from '../components/ui';

/** Sign-in with optional TOTP second step. The session lives in an HttpOnly cookie set by the server. */
export function LoginPage() {
  const { me, refresh, logout } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mfaStep = !!me?.mfaPending;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (mfaStep) await post('/api/auth/mfa/verify', { code });
      else await post('/api/auth/login', { email, password });
      await refresh();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };

  return (
    <div className="auth-page">
      <section className="auth-hero">
        <div className="row"><img src="/icon.svg" alt="" width={40} height={40} /><b style={{ fontSize: 18, color: '#fff' }}>All India Elevators Company</b></div>
        <div>
          <h1>One connected record from first enquiry to every service visit.</h1>
          <p>Leads, quotations, licensed partners, installation, payments, commissions and maintenance — with approvals and an audit trail at every step.</p>
          <div className="auth-flow">{['Lead', 'Quotation', 'Licensed partner', 'Project', 'Installation', 'Payment', 'Commission', 'Maintenance'].map((s) => <span key={s}>{s}</span>)}</div>
        </div>
        <small style={{ color: '#8fa9c6' }}>Authorised users only. Activity is recorded.</small>
      </section>
      <section className="auth-form">
        <form onSubmit={submit} noValidate>
          <div>
            <h2 style={{ marginBottom: 4 }}>{mfaStep ? 'Two-step verification' : 'Sign in'}</h2>
            <div className="muted">{mfaStep ? 'Enter the 6-digit code from your authenticator app.' : 'Staff, licensed partners and customers sign in here.'}</div>
          </div>
          {error && <div className="alert bad" role="alert">{error}</div>}
          {mfaStep ? (
            <label className="field"><span>Verification code</span>
              <input className="input" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
            </label>
          ) : (<>
            <label className="field"><span>Email</span>
              <input className="input" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label className="field"><span>Password</span>
              <input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          </>)}
          <button className="btn primary" disabled={busy || (mfaStep ? code.length !== 6 : !email || !password)}>{busy && <span className="spinner" />}{mfaStep ? 'Verify' : 'Sign in'}</button>
          {mfaStep && <button type="button" className="btn ghost" onClick={() => void logout()}>Use a different account</button>}
          <div className="muted small">Forgotten your password? Ask your administrator to reset it — resets are recorded in the audit log.</div>
        </form>
      </section>
    </div>
  );
}
