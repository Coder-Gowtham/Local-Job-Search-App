import './oauth'; // must be first: removes Google's sign-in code from the address bar
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AuthGate } from './components/AuthGate';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>{(logout) => <App onLogout={logout} />}</AuthGate>
  </StrictMode>,
);
