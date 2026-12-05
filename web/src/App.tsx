import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { Shell } from './components/layout';
import { Empty, Loading, PageHeader } from './components/ui';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';

function NotFound() {
  return <><PageHeader title="Page not found" /><Empty title="There is nothing at this address.">Check the link, or use the navigation on the left.</Empty></>;
}

function Home() {
  const { kind, can } = useAuth();
  if (kind === 'partner') return <Navigate to="/partner" replace />;
  if (kind === 'customer') return <Navigate to="/portal" replace />;
  if (!can('dashboard.view')) return <Navigate to="/field" replace />;
  return <DashboardPage />;
}

export function App() {
  const { me, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <div style={{ padding: 40 }}><Loading /></div>;
  if (!me || me.mfaPending) return <LoginPage key={loc.key} />;
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Home />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
