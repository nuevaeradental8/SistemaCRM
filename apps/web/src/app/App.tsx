import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { ToastProvider } from '../components/ui';
import { ForgotPage, InvitationPage, LoginPage, ResetPage } from '../features/auth/pages';
import { HomePage } from '../features/placeholder';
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
const OrdersPage = lazy(() => import('../features/orders/OrdersPage').then((m) => ({ default: m.OrdersPage })));
const MyRunPage = lazy(() => import('../features/orders/OrdersPage').then((m) => ({ default: m.MyRunPage })));
const QuotesPage = lazy(() => import('../features/orders/QuotesPage').then((m) => ({ default: m.QuotesPage })));
const DeliverySettingsPage = lazy(() => import('../features/settings/DeliveryPage').then((m) => ({ default: m.DeliveryPage })));
const PosPage = lazy(() => import('../features/pos/PosPage').then((m) => ({ default: m.PosPage })));
const InvoicesPage = lazy(() => import('../features/billing/InvoicesPage').then((m) => ({ default: m.InvoicesPage })));
const ArcaSettingsPage = lazy(() => import('../features/settings/ArcaPage').then((m) => ({ default: m.ArcaPage })));
const ReplenishmentPage = lazy(() => import('../features/purchasing/ReplenishmentPage').then((m) => ({ default: m.ReplenishmentPage })));
const AgentSettingsPage = lazy(() => import('../features/settings/AgentPage').then((m) => ({ default: m.AgentPage })));
const RemitosPage = lazy(() => import('../features/billing/RemitosPage').then((m) => ({ default: m.RemitosPage })));
const WhatsappPage = lazy(() => import('../features/whatsapp/WhatsappPage').then((m) => ({ default: m.WhatsappPage })));
const DataPage = lazy(() => import('../features/settings/DataPage').then((m) => ({ default: m.DataPage })));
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

/** El repartidor (sin confirmar pedidos) ve "Mi tanda" en lugar del tablero. */
function OrdersRoute() {
  const { can } = useAuth();
  if (can('orders.confirm')) return <OrdersPage />;
  return <Navigate to={can('orders.deliver') ? '/tandas' : '/inicio'} replace />;
}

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
                    <Route path="/whatsapp" element={<RequirePermission perm="whatsapp.reply"><WhatsappPage /></RequirePermission>} />
                    <Route path="/whatsapp/:id" element={<RequirePermission perm="whatsapp.reply"><WhatsappPage /></RequirePermission>} />
                    <Route path="/pedidos" element={<OrdersRoute />} />
                    <Route path="/pedidos/presupuestos" element={<RequirePermission perm="quotes.manage"><QuotesPage /></RequirePermission>} />
                    <Route path="/pedidos/presupuestos/:id" element={<RequirePermission perm="quotes.manage"><QuotesPage /></RequirePermission>} />
                    <Route path="/tandas" element={<RequirePermission perm="orders.deliver"><MyRunPage /></RequirePermission>} />
                    <Route path="/inventario" element={<Navigate to="/inventario/productos" replace />} />
                    <Route path="/inventario/productos" element={<ProductsPage />} />
                    <Route path="/inventario/distribuidores" element={<DistributorsPage />} />
                    <Route path="/clientes" element={<RequirePermission perm="customers.view"><CustomersPage /></RequirePermission>} />
                    <Route path="/clientes/:id" element={<RequirePermission perm="customers.view"><CustomersPage /></RequirePermission>} />
                    <Route path="/inventario/reposicion" element={<ReplenishmentPage />} />
                    <Route path="/mostrador" element={<RequirePermission perm="pos.sell"><PosPage /></RequirePermission>} />
                    <Route path="/facturacion/remitos" element={<RequirePermission perm="orders.dispatch"><RemitosPage /></RequirePermission>} />
                    <Route path="/facturacion/remitos/:id" element={<RequirePermission perm="orders.dispatch"><RemitosPage /></RequirePermission>} />
                    <Route path="/facturacion/facturas" element={<RequirePermission perm="invoices.issue"><InvoicesPage /></RequirePermission>} />
                    <Route path="/facturacion/facturas/:id" element={<RequirePermission perm="invoices.issue"><InvoicesPage /></RequirePermission>} />
                    <Route path="/facturacion/cobranzas" element={<RequirePermission perm="payments.register"><CollectionsPage /></RequirePermission>} />
                    <Route path="/facturacion/manual" element={<RequirePermission perm="account.adjust"><AdjustmentsPage /></RequirePermission>} />
                    <Route path="/cuenta" element={<AccountPage />} />
                    <Route path="/configuracion" element={<Navigate to="/configuracion/negocio" replace />} />
                    <Route path="/configuracion/negocio" element={<RequirePermission perm="settings.manage"><BusinessPage /></RequirePermission>} />
                    <Route path="/configuracion/ventas" element={<RequirePermission perm="settings.manage"><SalesSettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/agente" element={<RequirePermission perm="settings.agent"><AgentSettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/arca" element={<RequirePermission perm="settings.manage"><ArcaSettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/reparto" element={<RequirePermission perm="settings.manage"><DeliverySettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/usuarios" element={<RequirePermission perm="users.manage"><UsersPage /></RequirePermission>} />
                    <Route path="/configuracion/inventario" element={<RequirePermission perm="settings.manage"><InventorySettingsPage /></RequirePermission>} />
                    <Route path="/configuracion/avisos" element={<RequirePermission perm="settings.manage"><NotificationsPage /></RequirePermission>} />
                    <Route path="/configuracion/auditoria" element={<RequirePermission perm="audit.view"><AuditPage /></RequirePermission>} />
                    <Route path="/configuracion/datos" element={<RequirePermission perm="settings.manage"><DataPage /></RequirePermission>} />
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
