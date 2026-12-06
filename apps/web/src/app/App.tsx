import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { ToastProvider } from '../components/ui';
import { ForgotPage, InvitationPage, LoginPage, ResetPage } from '../features/auth/pages';
import { HomePage, Placeholder } from '../features/placeholder';
import { AuthProvider, useAuth } from './auth';
import { ReauthProvider } from './guards';
import { Layout } from './Layout';
import { RealtimeProvider } from './realtime';
import { PriceLookupProvider } from '../features/price-lookup/PriceLookup';

// 12.4.7: carga inicial liviana, cada sección se carga al entrar.
const AccountPage = lazy(() => import('../features/account/AccountPage').then((m) => ({ default: m.AccountPage })));
const BusinessPage = lazy(() => import('../features/settings/BusinessPage').then((m) => ({ default: m.BusinessPage })));
const UsersPage = lazy(() => import('../features/settings/UsersPage').then((m) => ({ default: m.UsersPage })));
const NotificationsPage = lazy(() => import('../features/settings/NotificationsPage').then((m) => ({ default: m.NotificationsPage })));
const ProductsPage = lazy(() => import('../features/inventory/ProductsPage').then((m) => ({ default: m.ProductsPage })));
const DistributorsPage = lazy(() => import('../features/inventory/DistributorsPage').then((m) => ({ default: m.DistributorsPage })));
const InventorySettingsPage = lazy(() => import('../features/settings/InventoryPage').then((m) => ({ default: m.InventoryPage })));
const CustomersPage = lazy(() => import('../features/customers/CustomersPage').then((m) => ({ default: m.CustomersPage })));
const CollectionsPage = lazy(() => import('../features/billing/AccountPages').then((m) => ({ default: m.CollectionsPage })));
const AdjustmentsPage = lazy(() => import('../features/billing/AccountPages').then((m) => ({ default: m.AdjustmentsPage })));
const SalesSettingsPage = lazy(() => import('../features/settings/SalesPage').then((m) => ({ default: m.SalesPage })));
const AuditPage = lazy(() => import('../features/settings/AuditPage').then((m) => ({ default: m.AuditPage })));

function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <div className="auth-page muted">Cargando…</div>;
  if (status === 'anon') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return children;
}

function RequirePermission({ perm, children }: { perm: string; children: ReactNode }) {
  const { can } = useAuth();
  return can(perm) ? children : <Navigate to="/inicio" replace />;
}

const PLACEHOLDERS = [
  '/pedidos',
  '/pedidos/presupuestos',
  '/tandas',
  '/whatsapp',
  '/mostrador',
  '/inventario/reposicion',
  '/facturacion/remitos',
];

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <ReauthProvider>
            <RealtimeProvider>
              <PriceLookupProvider>
              <Suspense fallback={<div className="auth-page muted">Cargando…</div>}>
                <Routes>
                  <Route path="/login" element={<LoginPage />} />
                  <Route path="/olvide" element={<ForgotPage />} />
                  <Route path="/restablecer" element={<ResetPage />} />
                  <Route path="/invitacion" element={<InvitationPage />} />
                  <Route
                    element={
                      <RequireAuth>
                        <Layout />
                      </RequireAuth>
                    }
                  >
                    <Route path="/inicio" element={<HomePage />} />
                    {PLACEHOLDERS.map((p) => (
                      <Route key={p} path={p} element={<Placeholder />} />
                    ))}
                    <Route path="/inventario" element={<Navigate to="/inventario/productos" replace />} />
                    <Route path="/inventario/productos" element={<ProductsPage />} />
                    <Route path="/inventario/distribuidores" element={<DistributorsPage />} />
                    <Route path="/clientes" element={<RequirePermission perm="customers.view"><CustomersPage /></RequirePermission>} />
                    <Route path="/clientes/:id" element={<RequirePermission perm="customers.view"><CustomersPage /></RequirePermission>} />
                    <Route path="/facturacion/cobranzas" element={<RequirePermission perm="payments.register"><CollectionsPage /></RequirePermission>} />
                    <Route path="/facturacion/manual" element={<RequirePermission perm="account.adjust"><AdjustmentsPage /></RequirePermission>} />
                    <Route path="/cuenta" element={<AccountPage />} />
                    <Route path="/configuracion" element={<Navigate to="/configuracion/negocio" replace />} />
                    <Route path="/configuracion/negocio" element={<RequirePermission perm="settings.manage"><BusinessPage /></RequirePermission>} />
                    <Route path="/configuracion/ventas" element={<RequirePermission perm="settings.manage"><SalesSettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/usuarios" element={<RequirePermission perm="users.manage"><UsersPage /></RequirePermission>} />
                    <Route path="/configuracion/inventario" element={<RequirePermission perm="settings.manage"><InventorySettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/avisos" element={<RequirePermission perm="settings.manage"><NotificationsPage /></RequirePermission>} />
                    <Route path="/configuracion/auditoria" element={<RequirePermission perm="audit.view"><AuditPage /></RequirePermission>} />
                  </Route>
                  <Route path="*" element={<Navigate to="/inicio" replace />} />
                </Routes>
              </Suspense>
              </PriceLookupProvider>
            </RealtimeProvider>
          </ReauthProvider>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
