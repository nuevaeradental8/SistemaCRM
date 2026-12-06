import {
  ADJUSTMENT_KINDS,
  formatARS,
  IVA_CONDITIONS,
  parseARS,
  PAYMENT_METHODS,
  PREFERRED_PAYMENTS,
  type AdjustmentKind,
} from '@ned/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../../app/auth';
import { errorText, Field, Modal, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { useCustomers, type Customer } from './api';

const TZ = 'America/Argentina/Buenos_Aires';
const todayAR = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const newKey = () => crypto.randomUUID();
const centsText = (c: number) => (c / 100).toFixed(2).replace('.', ',').replace(',00', '');

/** Refresca todo lo que depende de la cuenta corriente (el websocket también lo hace en las otras computadoras). */
export function useAccountRefresh() {
  const qc = useQueryClient();
  return () =>
    Promise.all(['customers', 'customer', 'customers-summary', 'ledger', 'payments', 'adjustments'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

function MoneyField({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: ReactNode }) {
  const cents = value.trim() ? parseARS(value) : null;
  return (
    <Field label={label} error={value.trim() && (cents === null || cents <= 0) ? 'Monto inválido' : null} hint={hint ?? (cents ? formatARS(cents) : undefined)}>
      <input type="text" inputMode="decimal" placeholder="0,00" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function CustomerSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const list = useCustomers({});
  return (
    <Field label="Cliente">
      <select value={value} onChange={(e) => onChange(e.target.value)} required>
        <option value="">Elegí un cliente</option>
        {list.data?.items.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} · saldo {formatARS(c.balanceCents)}
          </option>
        ))}
      </select>
    </Field>
  );
}

// ---------- Cliente ----------

export function CustomerModal({ customer, onClose, onSaved }: { customer?: Customer; onClose: () => void; onSaved?: (c: Customer) => void }) {
  const toast = useToast();
  const refresh = useAccountRefresh();
  const [f, setF] = useState({
    name: customer?.name ?? '',
    cuit: customer?.cuit ?? '',
    ivaCondition: customer?.ivaCondition ?? 'Monotributo',
    phone: customer?.phone ?? '',
    email: customer?.email ?? '',
    deliveryAddress: customer?.deliveryAddress ?? '',
    notes: customer?.notes ?? '',
    member: customer?.circulo.member ?? false,
    license: customer?.circulo.license ?? '',
    preferredPayment: customer?.preferredPayment ?? 'transferencia',
    active: customer?.active ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const { member, license, active, ...rest } = f;
    const body = { ...rest, circulo: { member, license }, ...(customer && { active, version: customer.version }) };
    try {
      const saved = await api<Customer>(customer ? `/customers/${customer.id}` : '/customers', { method: customer ? 'PATCH' : 'POST', body });
      await refresh();
      toast(saved.warnings?.[0] ?? (customer ? 'Cliente actualizado' : `Cliente ${saved.name} agregado`), !!saved.warnings?.length);
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={customer ? `Editar ${customer.name}` : 'Nuevo cliente'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="cust" disabled={!f.name.trim() || busy} data-write>
            {customer ? 'Guardar cambios' : 'Agregar cliente'}
          </button>
        </>
      }
    >
      <form id="cust" className="formgrid" onSubmit={submit}>
        <Field label="Nombre o razón social" className="full">
          <input type="text" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Dra. Ana Pérez / Clínica Norte SRL" required />
        </Field>
        <Field label="CUIT">
          <input type="text" inputMode="numeric" value={f.cuit} onChange={(e) => set({ cuit: e.target.value })} placeholder="27-12345678-9" />
        </Field>
        <Field label="Condición frente al IVA">
          <select value={f.ivaCondition} onChange={(e) => set({ ivaCondition: e.target.value })}>
            {IVA_CONDITIONS.filter((c) => c !== 'Consumidor Final').map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </Field>
        <Field label="WhatsApp">
          <input type="tel" inputMode="tel" value={f.phone} onChange={(e) => set({ phone: e.target.value })} placeholder="+54 9 223 512-3344" />
        </Field>
        <Field label="Email">
          <input type="email" inputMode="email" value={f.email} onChange={(e) => set({ email: e.target.value })} />
        </Field>
        <Field label="Dirección de entrega" className="full">
          <input type="text" value={f.deliveryAddress} onChange={(e) => set({ deliveryAddress: e.target.value })} />
        </Field>
        <label className="check">
          <input type="checkbox" checked={f.member} onChange={(e) => set({ member: e.target.checked, ...(!e.target.checked && f.preferredPayment === 'circulo' && { preferredPayment: 'transferencia' }) })} />
          Socio del Círculo Odontológico
        </label>
        {f.member ? (
          <Field label="Matrícula">
            <input type="text" value={f.license} onChange={(e) => set({ license: e.target.value })} placeholder="MP 4512" />
          </Field>
        ) : (
          <span />
        )}
        <Field label="Medio de pago habitual">
          <select value={f.preferredPayment} onChange={(e) => set({ preferredPayment: e.target.value })}>
            {PREFERRED_PAYMENTS.filter(([k]) => k !== 'circulo' || f.member).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        {!customer && <p className="sub">El tope de cuenta corriente empieza en el valor por defecto de Configuración. Lo cambia quien autoriza topes.</p>}
        <Field label="Notas" className="full">
          <textarea rows={2} value={f.notes} onChange={(e) => set({ notes: e.target.value })} />
        </Field>
        {customer && (
          <label className="check full">
            <input type="checkbox" checked={f.active} onChange={(e) => set({ active: e.target.checked })} />
            Activo
          </label>
        )}
        {error && (
          <div className="banner bad full" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

// ---------- Tope ----------

export function CreditLimitModal({ customer, onClose }: { customer: Customer; onClose: () => void }) {
  const toast = useToast();
  const refresh = useAccountRefresh();
  const [value, setValue] = useState(centsText(customer.creditLimitCents));
  const [error, setError] = useState<string | null>(null);
  const cents = value.trim() === '' || value.trim() === '0' ? 0 : parseARS(value);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (cents === null || cents < 0) return;
    try {
      await api(`/customers/${customer.id}/credit-limit`, { method: 'PATCH', body: { creditLimitCents: cents } });
      await refresh();
      toast(`Tope de ${customer.name}: ${formatARS(cents)}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title="Tope de cuenta corriente"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="climit" disabled={cents === null || cents < 0} data-write>
            Guardar tope
          </button>
        </>
      }
    >
      <form id="climit" className="stack" onSubmit={submit}>
        <p className="sub">
          {customer.name} debe hoy <b>{formatARS(customer.balanceCents)}</b>. Con tope $0 no tiene cuenta corriente habilitada.
        </p>
        <Field label="Tope de venta en cuenta corriente (ARS)" hint={cents !== null ? formatARS(cents) : undefined} error={cents === null ? 'Monto inválido' : null}>
          <input type="text" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        {cents !== null && cents < customer.balanceCents && <div className="alert p-bad">Queda por debajo del saldo actual: el cliente va a figurar "supera el tope".</div>}
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

// ---------- Cobro ----------

export function PaymentModal({ customerId, onClose, onSaved, amountCents, reference }: { customerId?: string; onClose: () => void; onSaved?: (paymentId: string) => void | Promise<void>; amountCents?: number; reference?: string }) {
  const toast = useToast();
  const refresh = useAccountRefresh();
  const [key, setKey] = useState(newKey);
  const [f, setF] = useState({ customerId: customerId ?? '', amount: amountCents ? String(amountCents / 100).replace('.', ',') : '', method: 'transferencia', reference: reference ?? '', date: todayAR() });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useCustomers({});
  const c = list.data?.items.find((x) => x.id === f.customerId);
  const cents = parseARS(f.amount);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!cents || cents <= 0 || !f.customerId) return;
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ id: string; number: string; balanceAfterCents: number }>('/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: { customerId: f.customerId, amountCents: cents, method: f.method, reference: f.reference, ...(f.date !== todayAR() && { date: f.date }) },
      });
      await refresh();
      toast(`Cobro ${r.number} de ${formatARS(cents)} registrado · saldo ${formatARS(r.balanceAfterCents)}`);
      setKey(newKey());
      await onSaved?.(r.id);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Registrar cobro"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="pay" disabled={!cents || cents <= 0 || !f.customerId || busy} data-write>
            Registrar cobro
          </button>
        </>
      }
    >
      <form id="pay" className="formgrid" onSubmit={submit}>
        {customerId ? (
          <Field label="Cliente">
            <input type="text" value={c?.name ?? ''} readOnly />
          </Field>
        ) : (
          <CustomerSelect value={f.customerId} onChange={(id) => setF({ ...f, customerId: id })} />
        )}
        <MoneyField label="Monto (ARS)" value={f.amount} onChange={(v) => setF({ ...f, amount: v })} />
        <Field label="Medio de cobro">
          <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
            {PAYMENT_METHODS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Fecha">
          <input type="date" value={f.date} max={todayAR()} onChange={(e) => setF({ ...f, date: e.target.value })} />
        </Field>
        <Field label="Referencia" className="full">
          <input type="text" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} placeholder="N° de operación, banco o cheque" />
        </Field>
        {c && (
          <div className="alert p-mute full">
            Deuda de {c.name}: <b>{formatARS(Math.max(0, c.balanceCents))}</b>
            {c.credit.overdueCents > 0 && <span style={{ color: 'var(--bad)' }}> · vencido {formatARS(c.credit.overdueCents)}</span>}. El cobro queda a cuenta y baja el saldo.
          </div>
        )}
        {error && (
          <div className="banner bad full" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

// ---------- Movimiento manual (6.9) ----------

const KIND_HELP: Record<AdjustmentKind, string> = {
  monto_pendiente: 'Nota de débito interna: suma un monto pendiente a la cuenta corriente (un saldo anterior o un cargo acordado). Respeta el tope.',
  descuento: 'Nota de crédito interna: baja el saldo del cliente por una bonificación. No entra a la caja.',
  acreditacion: 'Nota de crédito interna: baja el saldo por una devolución o dinero acreditado a favor. No entra a la caja.',
};

interface Exceeded {
  balance: number;
  total: number;
  limit: number;
  excess: number;
}

/** Monto pendiente, descuento o acreditación. En una ventana (con `onDone`) el botón va en el pie; si no, al final del formulario. */
export function AdjustmentForm({ customerId, onDone, id = 'adj' }: { customerId?: string; onDone?: () => void; id?: string }) {
  const { can } = useAuth();
  const toast = useToast();
  const refresh = useAccountRefresh();
  const [key, setKey] = useState(newKey);
  const [f, setF] = useState<{ customerId: string; kind: AdjustmentKind; amount: string; concept: string }>({ customerId: customerId ?? '', kind: 'monto_pendiente', amount: '', concept: '' });
  const [error, setError] = useState<string | null>(null);
  const [exceeded, setExceeded] = useState<Exceeded | null>(null);
  const [busy, setBusy] = useState(false);
  const cents = parseARS(f.amount);
  const valid = !!cents && cents > 0 && !!f.customerId && !!f.concept.trim();
  const send = async (override = false) => {
    if (!valid) return;
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ number: string; balanceAfterCents: number }>('/account-adjustments', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: { customerId: f.customerId, kind: f.kind, amountCents: cents, concept: f.concept.trim(), ...(override && { override: true }) },
      });
      await refresh();
      const label = ADJUSTMENT_KINDS.find(([k]) => k === f.kind)![1];
      toast(`${label} ${r.number} de ${formatARS(cents!)} registrado · saldo ${formatARS(r.balanceAfterCents)}`);
      setKey(newKey());
      setExceeded(null);
      setF((x) => ({ ...x, amount: '', concept: '' }));
      onDone?.();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CREDIT_LIMIT_EXCEEDED') setExceeded(err.details as Exceeded);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      id={id}
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="seg compact" role="group" aria-label="Tipo de movimiento">
        {ADJUSTMENT_KINDS.map(([k, l]) => (
          <button key={k} type="button" aria-pressed={f.kind === k} onClick={() => (setF({ ...f, kind: k }), setExceeded(null), setError(null))}>
            {k === 'monto_pendiente' ? 'Monto pendiente' : l}
          </button>
        ))}
      </div>
      <p className="sub" style={{ margin: 0 }}>
        {KIND_HELP[f.kind]}
      </p>
      {!customerId && <CustomerSelect value={f.customerId} onChange={(cid) => (setF({ ...f, customerId: cid }), setExceeded(null))} />}
      <Field label="Concepto">
        <input
          type="text"
          value={f.concept}
          onChange={(e) => setF({ ...f, concept: e.target.value })}
          placeholder={f.kind === 'monto_pendiente' ? 'Saldo anterior al sistema, flete…' : 'Bonificación por volumen, devolución…'}
        />
      </Field>
      <MoneyField label="Monto (ARS)" value={f.amount} onChange={(v) => (setF({ ...f, amount: v }), setExceeded(null))} />
      {exceeded ? (
        <div className="alert p-bad" role="alert">
          <b>Supera el tope de cuenta corriente.</b> Saldo actual {formatARS(exceeded.balance)} + este monto {formatARS(exceeded.total)} = {formatARS(exceeded.balance + exceeded.total)}, y el tope es {formatARS(exceeded.limit)}. Excede por{' '}
          {formatARS(exceeded.excess)}.
          {can('credit.override') && (
            <div className="row" style={{ marginTop: 8 }}>
              <button type="button" className="btn sm pri" onClick={() => void send(true)} disabled={busy} data-write>
                Autorizar y registrar
              </button>
            </div>
          )}
        </div>
      ) : (
        error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )
      )}
      {!onDone ? (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn pri" disabled={!valid || busy} data-write>
            {f.kind === 'monto_pendiente' ? 'Registrar monto pendiente' : 'Registrar nota de crédito'}
          </button>
        </div>
      ) : null}
    </form>
  );
}

export function AdjustmentModal({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  return (
    <Modal
      title="Movimiento manual"
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="adj-modal" data-write>
            Registrar
          </button>
        </>
      }
    >
      <AdjustmentForm customerId={customerId} onDone={onClose} id="adj-modal" />
    </Modal>
  );
}

// ---------- Anulación ----------

export function VoidModal({ doc, path, onClose }: { doc: { id: string; number: string; amountCents: number; customerName: string }; path: 'payments' | 'account-adjustments'; onClose: () => void }) {
  const toast = useToast();
  const refresh = useAccountRefresh();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/${path}/${doc.id}/void`, { method: 'POST', body: { reason } });
      await refresh();
      toast(`${doc.number} anulado`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <Modal
      title={`Anular ${doc.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn pri" form="void" disabled={reason.trim().length < 3} data-write>
            Anular
          </button>
        </>
      }
    >
      <form id="void" className="stack" onSubmit={submit}>
        <p className="sub">
          {doc.customerName} · {formatARS(doc.amountCents)}. Se agrega un asiento que lo compensa en la cuenta corriente; el original queda en el libro.
        </p>
        <Field label="Motivo">
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Cargado dos veces, monto equivocado…" />
        </Field>
        {error && (
          <div className="banner bad" role="alert">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}
