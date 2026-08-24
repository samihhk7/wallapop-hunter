import React, { useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import App from './renderer/App.tsx'
import ErrorBoundary from './renderer/ErrorBoundary.tsx'
import AuthScreen from './components/auth/AuthScreen.tsx'
import { supabase } from './lib/supabase.ts'
import type { Session } from '@supabase/supabase-js'
import './index.css'

function Root() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
    });
    return () => subscription.unsubscribe();
  }, []);

  if (session === undefined) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center">
        <div className="text-slate-400 text-sm">Loading...</div>
      </div>
    );
  }

  if (!session) return <AuthScreen />;

  return (
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
)
