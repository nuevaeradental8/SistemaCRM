import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { ROLE_LABELS, UI_ACCENTS, type UiAccent, type UiFontSize, type UiTheme } from '@ned/shared';
import { Icon, Logo, type IconName } from '../components/icons';
import { Modal, Sheet, useToast, errorText } from '../components/ui';
import { api } from '../lib/api';
import { fmtTime } from '../lib/format';
import { applyAppearance, useAuth } from './auth';
import { LockScreen, useInactivity } from './guards';
import { can, SECTIONS, sectionFor, SETTINGS_TABS, type Tab } from './nav';
import { useSync } from './realtime';
import { usePriceLookup } from '../features/price-lookup/PriceLookup';

// ---------- Botón flotante (acción principal de cada pantalla en celular, 12.4.3) ----------

interface Fab {
  label: string;
  onClick: () => void;
}
const FabCtx = createContext<(f: Fab | null) => void>(() => {});
export function useFab(fab: Fab | null) {
  const set = useContext(FabCtx);
  useEffect(() => {
    set(fab);
    return () => set(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [set, fab?.label]);
}

export const ACCENT_LABELS: Record<UiAccent, [string, string]> = {
  petroleo: ['Petróleo', '#0E6B74'],
  azul: ['Azul', '#2A5BA8'],
  violeta: ['Violeta', '#6B46C1'],
  verde: ['Verde', '#2F7D4A'],
  bordo: ['Bordó', '#9B2C48'],
};

/** Encabezado de sección con pestañas (en celular las pestañas son chips deslizables). */
export function SectionHeader({ title, tabs, actions }: { title: string; tabs?: Tab[]; actions?: ReactNode }) {
  return (
    <>
      <div className="head sechead">
        <div>
          <h1>{title}</h1>
        </div>
        {actions}
      </div>
      {tabs && tabs.length > 1 && (
        <nav className="tabs" aria-label={`Pestañas de ${title}`}>
          {tabs.map((t) => (
            <NavLink key={t.to} to={t.to} end>
              {t.label}
            </NavLink>
          ))}
        </nav>
      )}
    </>
  );
}

export function Layout() {
  const { me, locked, can: has } = useAuth();
  const { pathname } = useLocation();
  const sync = useSync();
  const [fab, setFab] = useState<Fab | null>(null);
  const [more, setMore] = useState(false);
  const [userDialog, setUserDialog] = useState(false);
  const lookup = usePriceLookup();
  useInactivity();
  useEffect(() => setMore(false), [pathname]);

  if (!me) return null;
  const perms = me.effectivePermissions;
  const visible = SECTIONS.filter((s) => can(perms, s.anyOf));
  const section = sectionFor(pathname);
  const isAdmin = has('settings.manage');

  // Barra inferior: Inicio, Pedidos, Mostrador o Tandas (según el rol), Clientes y Más (12.4.3).
  const visibleIds = new Set(visible.map((s) => s.id));
  const bottom: { id: string; label: string; to: string; icon: IconName }[] = [
    { id: 'inicio', label: 'Inicio', to: '/inicio', icon: 'inicio' },
  ];
  if (visibleIds.has('pedidos') && me.role !== 'reparto') bottom.push({ id: 'pedidos', label: 'Pedidos', to: '/pedidos', icon: 'pedidos' });
  if (visibleIds.has('mostrador')) bottom.push({ id: 'mostrador', label: 'Mostrador', to: '/mostrador', icon: 'mostrador' });
  else if (has('orders.deliver')) bottom.push({ id: 'tandas', label: 'Mi tanda', to: '/tandas', icon: 'tandas' });
  if (visibleIds.has('clientes')) bottom.push({ id: 'clientes', label: 'Clientes', to: '/clientes', icon: 'clientes' });
  const inBottom = bottom.some((b) => b.id === section.id);

  return (
    <FabCtx.Provider value={setFab}>
      <div className="shell">
        <aside className="rail" aria-label="Menú">
          <div className="brand">
            <Logo />
            <div>
              <b>Nueva Era Dental</b>
              <small>CRM · Insumos odontológicos</small>
            </div>
          </div>
          <div className="stack" style={{ gap: 8 }}>
            <button className="userchip" onClick={() => setUserDialog(true)} aria-label={`Usuario: ${me.name}`}>
              <span className="av">{me.name[0]}</span>
              <span>
                <b>{me.name}</b>
                <small>{ROLE_LABELS[me.role]}</small>
              </span>
            </button>
            <button className="btn" onClick={lookup}>
              Consultar precio <span className="kbd">F2</span>
            </button>
          </div>
          <nav className="nav" aria-label="Secciones">
            {visible.map((s) =>
              // El repartidor no ve el tablero: en su lugar, "Mi tanda".
              s.id === 'pedidos' && !has('orders.confirm') ? (
                <NavLink key="tandas" to="/tandas" className={() => (section.id === 'tandas' ? 'active' : '')}>
                  Mi tanda
                </NavLink>
              ) : (
                <NavLink key={s.id} to={s.to} className={() => (section.id === s.id ? 'active' : '')}>
                  {s.label}
                </NavLink>
              ),
            )}
            {isAdmin && (
              <NavLink to="/configuracion/negocio" className={() => (section.id === 'configuracion' ? 'active' : '')}>
                Configuración
              </NavLink>
            )}
          </nav>
          <div className="rail-foot">
            <SyncStatus />
          </div>
        </aside>

        {/* Celular: encabezado con título, lupa y usuario */}
        <header className="mhead">
          <div className="mh-l">
            <Logo size={26} />
            <b>{section.label}</b>
          </div>
          <div className="mh-r">
            <button className="iconbtn" onClick={lookup} aria-label="Consultar precio">
              <Icon name="lupa" />
            </button>
            <button className="av" onClick={() => setUserDialog(true)} aria-label={`Usuario: ${me.name}`}>
              {me.name[0]}
            </button>
          </div>
        </header>

        <main id="main">
          {!sync.online && <div className="banner bad" role="status">Sin conexión. Podés mirar, pero no guardar cambios hasta que vuelva internet.</div>}
          {sync.online && !sync.connected && sync.lastSync && (
            <div className="banner warn" role="status">Se cortó la sincronización con la nube. Reintentando…</div>
          )}
          <Outlet />
        </main>

        {fab && (
          <button className="fab" onClick={fab.onClick} data-write>
            <Icon name="plus" size={20} />
            <span>{fab.label}</span>
          </button>
        )}

        <nav className="bnav" aria-label="Accesos" style={{ gridTemplateColumns: `repeat(${bottom.length + 1}, 1fr)` }}>
          {bottom.map((b) => (
            <NavLink key={b.id} to={b.to} className={() => (section.id === b.id ? 'active' : '')}>
              <Icon name={b.icon} />
              <span>{b.label}</span>
            </NavLink>
          ))}
          <button onClick={() => setMore(true)} className={inBottom ? '' : 'active'} aria-haspopup="dialog">
            <Icon name="mas" />
            <span>Más</span>
          </button>
        </nav>
      </div>

      {more && (
        <Sheet label="Más secciones" onClose={() => setMore(false)}>
          {visible
            .filter((s) => s.tabs)
            .map((s) => (
              <div key={s.id}>
                <div className="h3s">{s.label}</div>
                <div className="more-l">
                  {s.tabs!.map((t) => (
                    <NavLink key={t.to} to={t.to} end>
                      {t.label}
                    </NavLink>
                  ))}
                </div>
              </div>
            ))}
          {isAdmin && (
            <div>
              <div className="h3s">Configuración</div>
              <div className="more-l">
                {SETTINGS_TABS.map((t) => (
                  <NavLink key={t.to} to={t.to}>
                    {t.label}
                  </NavLink>
                ))}
              </div>
            </div>
          )}
          <div>
            <div className="h3s">Cuenta</div>
            <div className="more-l">
              <NavLink to="/cuenta">Mi cuenta</NavLink>
              <button onClick={() => setUserDialog(true)}>Usuario y apariencia</button>
            </div>
          </div>
          <div className="row muted">
            <SyncStatus />
          </div>
        </Sheet>
      )}
      {userDialog && <UserDialog onClose={() => setUserDialog(false)} />}
      {locked && <LockScreen />}
    </FabCtx.Provider>
  );
}

function SyncStatus() {
  const s = useSync();
  const { me } = useAuth();
  if (!s.online) return <span><span className="dot off" />Sin conexión</span>;
  const others = s.users.filter((u) => u.id !== me?.id).map((u) => u.name);
  return s.connected ? (
    <span>
      <span className="dot" />
      En la nube · sincronizado {s.lastSync ? fmtTime(s.lastSync) : ''}
      {others.length > 0 && <span className="presence" style={{ display: 'block', paddingLeft: 14 }}>También conectados: {others.join(', ')}</span>}
    </span>
  ) : (
    <span><span className="dot off" />Conectando…</span>
  );
}

/** "Usuario y apariencia": color de la interfaz, tema, mi cuenta, bloquear y cerrar sesión. */
function UserDialog({ onClose }: { onClose: () => void }) {
  const { me, reloadMe, logout, lock } = useAuth();
  const toast = useToast();
  if (!me) return null;
  const save = async (p: { uiAccent?: UiAccent; uiTheme?: UiTheme; uiFontSize?: UiFontSize }) => {
    applyAppearance(p.uiAccent ?? me.uiAccent, p.uiTheme ?? me.uiTheme, p.uiFontSize ?? me.uiFontSize); // se ve al instante
    try {
      await api('/me/preferences', { method: 'PATCH', body: p });
      await reloadMe();
    } catch (e) {
      toast(errorText(e), true);
      applyAppearance(me.uiAccent, me.uiTheme, me.uiFontSize);
    }
  };
  return (
    <Modal
      title="Usuario y apariencia"
      onClose={onClose}
      footer={
        <button className="btn pri" onClick={onClose}>
          Listo
        </button>
      }
    >
      <div className="row">
        <span className="av">{me.name[0]}</span>
        <div>
          <b>{me.name}</b>
          <div className="muted">
            {ROLE_LABELS[me.role]} · {me.email}
          </div>
        </div>
      </div>
      <div>
        <div className="h3s">Color de la interfaz</div>
        <div className="swatches">
          {UI_ACCENTS.map((k) => (
            <button key={k} className="sw" style={{ ['--c' as string]: ACCENT_LABELS[k][1] }} aria-pressed={me.uiAccent === k} onClick={() => void save({ uiAccent: k })}>
              <span />
              {ACCENT_LABELS[k][0]}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="h3s">Tema</div>
        <div className="seg" role="group" aria-label="Tema">
          {(
            [
              ['system', 'Automático'],
              ['light', 'Claro'],
              ['dark', 'Oscuro'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} aria-pressed={me.uiTheme === k} onClick={() => void save({ uiTheme: k })}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="h3s">Tamaño de la letra</div>
        <div className="seg" role="group" aria-label="Tamaño de la letra">
          {(
            [
              ['chica', 'Chica'],
              ['normal', 'Normal'],
              ['grande', 'Grande'],
              ['muy_grande', 'Muy grande'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} aria-pressed={me.uiFontSize === k} onClick={() => void save({ uiFontSize: k })}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="more-l">
        <NavLink to="/cuenta" onClick={onClose}>
          Mi cuenta: contraseña, PIN y sesiones
        </NavLink>
        <button
          onClick={() => {
            onClose();
            void lock();
          }}
        >
          Bloquear pantalla
        </button>
        <button onClick={() => void logout()}>Cerrar sesión</button>
      </div>
    </Modal>
  );
}
