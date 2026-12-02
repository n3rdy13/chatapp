import { useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';

export function Login() {
  const { login } = useApp();
  const [mode, setMode] = useState<'signin' | 'setup'>('signin');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setWorking(true);
    setError(null);
    try {
      if (mode === 'setup') await api.setup(name.trim(), password, setupKey);
      await login(name, password);
    } catch (e) {
      setError(errorText(e));
    }
    setWorking(false);
  };

  const canSubmit = name.trim() && password && (mode === 'signin' || (setupKey && password.length >= 8));

  return (
    <div className="login">
      <div className="login-card">
        <h1 className="brand">Story</h1>
        <p className="hint">{mode === 'signin' ? 'Sign in to keep the story going.' : 'Create one of the two accounts.'}</p>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit && !working) void submit();
          }}
        >
          <label className="field">
            <span>Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="username"
            />
          </label>
          <label className="field">
            <span>Password{mode === 'setup' && ' (8 or more characters)'}</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
            />
          </label>
          {mode === 'setup' && (
            <label className="field">
              <span>Setup key (the SETUP_KEY set on the server)</span>
              <input type="password" value={setupKey} onChange={(e) => setSetupKey(e.target.value)} autoComplete="off" />
            </label>
          )}
          {error && <p className="form-error">{error}</p>}
          <button type="submit" className="primary" disabled={!canSubmit || working}>
            {working ? 'One moment…' : mode === 'signin' ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <button
          type="button"
          className="text-btn small"
          onClick={() => {
            setMode(mode === 'signin' ? 'setup' : 'signin');
            setError(null);
          }}
        >
          {mode === 'signin' ? 'First time? Create an account' : 'Already have an account? Sign in'}
        </button>
      </div>
    </div>
  );
}
