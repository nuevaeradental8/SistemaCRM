import { Link, useLocation } from 'react-router';
import { useAuth } from '../app/auth';
import { SectionHeader } from '../app/Layout';
import { can, SECTIONS, sectionFor } from '../app/nav';
import { Empty } from '../components/ui';

/** Secciones de las etapas siguientes: la ruta ya existe, el contenido llega en su etapa (sección 13). */
export function Placeholder() {
  const { pathname } = useLocation();
  const s = sectionFor(pathname);
  const stage = 'stage' in s ? s.stage : 4;
  const tab = s.tabs?.find((t) => t.to === pathname);
  return (
    <>
      <SectionHeader title={s.label} tabs={s.tabs} />
      <div className="panel">
        <Empty title={tab?.label ?? s.label}>
          <span>Esta pantalla se construye en la Etapa {stage}.</span>
        </Empty>
      </div>
    </>
  );
}

const QUICK = [
  { to: '/pedidos', label: 'Cargar pedido', sub: 'Manual o desde presupuesto', section: 'pedidos' },
  { to: '/mostrador', label: 'Venta en mostrador', sub: 'Con lector de códigos', section: 'mostrador' },
  { to: '/facturacion/cobranzas', label: 'Registrar pago', sub: 'Transferencia, efectivo, cheque', section: 'facturacion' },
  { to: '/inventario/reposicion', label: 'Cargar mercadería', sub: 'Desde foto o PDF del remito', section: 'inventario' },
  { to: '/pedidos/presupuestos', label: 'Nuevo presupuesto', sub: 'Se envía con membrete', section: 'pedidos' },
];

export function HomePage() {
  const { me } = useAuth();
  const perms = me?.effectivePermissions ?? [];
  const quick = QUICK.filter((q) => can(perms, SECTIONS.find((s) => s.id === q.section)!.anyOf));
  return (
    <>
      <SectionHeader title="Inicio" sub="Lo que hay que atender hoy y accesos rápidos a las tareas de todos los días." />
      {quick.length > 0 && (
        <div className="quick">
          {quick.map((q) => (
            <Link key={q.label} to={q.to}>
              <b>{q.label}</b>
              <small>{q.sub}</small>
            </Link>
          ))}
        </div>
      )}
      <div className="panel">
        <div className="panel-h">
          <h2>Para atender</h2>
        </div>
        <Empty title="Todavía no hay nada para atender">
          <span>La lista se completa a medida que se suman pedidos, stock y cobranzas (Etapa 9).</span>
        </Empty>
      </div>
    </>
  );
}
