import { XMLParser } from 'fast-xml-parser';
import forge from 'node-forge';
import { config } from '../../common/config';

// 9.1 Cliente de ARCA: WSAA (token y firma) y WSFEv1 (último número, CAE y consulta), por SOAP con fetch.
// ponytail: sobres XML armados a mano para 5 operaciones; una librería SOAP agrega mucho para tan poco.

export type ArcaEnv = 'homologacion' | 'produccion';
const URLS: Record<ArcaEnv, { wsaa: string; wsfe: string }> = {
  homologacion: { wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx' },
  produccion: { wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx' },
};
const urls = (env: ArcaEnv) => ({ wsaa: config().ARCA_WSAA_URL ?? URLS[env].wsaa, wsfe: config().ARCA_WSFE_URL ?? URLS[env].wsfe });

/** Error de red o timeout: no se sabe si ARCA recibió el pedido (9.3.6). */
export class ArcaNetworkError extends Error {}
/** ARCA respondió con un error (credenciales, formato, numeración). */
export class ArcaError extends Error {
  constructor(
    message: string,
    readonly errors: { code: string; msg: string }[] = [],
  ) {
    super(message);
  }
}

const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false, trimValues: true });
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const list = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

async function soap(url: string, action: string, body: string): Promise<Record<string, unknown>> {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: action },
      body: envelope,
      signal: AbortSignal.timeout(config().ARCA_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ArcaNetworkError(`No hubo respuesta de ARCA (${(e as Error).name === 'TimeoutError' ? 'tiempo agotado' : (e as Error).message}).`);
  }
  const text = await res.text().catch(() => '');
  const parsed = parser.parse(text) as { Envelope?: { Body?: Record<string, unknown> } };
  const bodyOut = parsed.Envelope?.Body;
  if (!bodyOut) throw new ArcaNetworkError(`Respuesta inválida de ARCA (HTTP ${res.status}).`);
  const fault = bodyOut.Fault as { faultstring?: string } | undefined;
  if (fault) throw new ArcaError(`ARCA rechazó el pedido: ${fault.faultstring ?? 'error SOAP'}`);
  return bodyOut;
}

// ---------- WSAA ----------

export interface Credentials {
  token: string;
  sign: string;
  expiresAt: Date;
}

/** TRA firmado en CMS (PKCS#7) con el certificado y la clave del negocio. */
export function signTra(certPem: string, keyPem: string, service = 'wsfe', now = new Date()) {
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tra = `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header><uniqueId>${Math.floor(now.getTime() / 1000)}</uniqueId><generationTime>${iso(new Date(now.getTime() - 600_000))}</generationTime><expirationTime>${iso(new Date(now.getTime() + 600_000))}</expirationTime></header><service>${service}</service></loginTicketRequest>`;
  const cert = forge.pki.certificateFromPem(certPem);
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, 'utf8');
  p7.addCertificate(cert);
  p7.addSigner({
    key: forge.pki.privateKeyFromPem(keyPem),
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256!,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType!, value: forge.pki.oids.data! },
      { type: forge.pki.oids.messageDigest! },
      { type: forge.pki.oids.signingTime!, value: now as unknown as string },
    ],
  });
  p7.sign();
  return forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());
}

export async function login(env: ArcaEnv, certPem: string, keyPem: string): Promise<Credentials> {
  const out = await soap(urls(env).wsaa, '', `<wsaa:loginCms><wsaa:in0>${signTra(certPem, keyPem)}</wsaa:in0></wsaa:loginCms>`);
  const ret = (out.loginCmsResponse as { loginCmsReturn?: string } | undefined)?.loginCmsReturn;
  if (!ret) throw new ArcaError('WSAA no devolvió credenciales.');
  const t = parser.parse(ret) as { loginTicketResponse?: { header?: { expirationTime?: string }; credentials?: { token?: string; sign?: string } } };
  const c = t.loginTicketResponse;
  if (!c?.credentials?.token || !c.credentials.sign) throw new ArcaError('WSAA no devolvió token y firma.');
  return { token: c.credentials.token, sign: c.credentials.sign, expiresAt: new Date(c.header?.expirationTime ?? Date.now() + 11 * 3_600_000) };
}

// ---------- WSFEv1 ----------

const NS = 'http://ar.gov.afip.dif.FEV1/';
const auth = (c: Credentials, cuit: string) => `<ar:Auth><ar:Token>${esc(c.token)}</ar:Token><ar:Sign>${esc(c.sign)}</ar:Sign><ar:Cuit>${cuit}</ar:Cuit></ar:Auth>`;
type Errs = { Err?: { Code: string; Msg: string } | { Code: string; Msg: string }[] };
const errorsOf = (r: { Errors?: Errs }) => list(r.Errors?.Err).map((e) => ({ code: String(e.Code), msg: String(e.Msg) }));

export async function dummy(env: ArcaEnv) {
  const out = await soap(urls(env).wsfe, `${NS}FEDummy`, '<ar:FEDummy/>');
  const r = (out.FEDummyResponse as { FEDummyResult?: Record<string, string> }).FEDummyResult ?? {};
  return { appServer: r.AppServer ?? '?', dbServer: r.DbServer ?? '?', authServer: r.AuthServer ?? '?' };
}

export async function lastAuthorized(env: ArcaEnv, c: Credentials, cuit: string, pointOfSale: number, cbteTipo: number): Promise<number> {
  const out = await soap(urls(env).wsfe, `${NS}FECompUltimoAutorizado`, `<ar:FECompUltimoAutorizado>${auth(c, cuit)}<ar:PtoVta>${pointOfSale}</ar:PtoVta><ar:CbteTipo>${cbteTipo}</ar:CbteTipo></ar:FECompUltimoAutorizado>`);
  const r = (out.FECompUltimoAutorizadoResponse as { FECompUltimoAutorizadoResult: { CbteNro?: string; Errors?: Errs } }).FECompUltimoAutorizadoResult;
  const errs = errorsOf(r);
  if (errs.length) throw new ArcaError(`ARCA: ${errs.map((e) => `${e.code} ${e.msg}`).join('; ')}`, errs);
  return Number(r.CbteNro ?? 0);
}

export interface CaeRequest {
  pointOfSale: number;
  cbteTipo: number;
  number: number;
  date: string; // YYYYMMDD
  docTipo: number;
  docNro: string;
  condIvaId: number;
  netCents: number;
  vatCents: number;
  totalCents: number;
  vat: { id: number; baseCents: number; vatCents: number }[];
  associated?: { cbteTipo: number; pointOfSale: number; number: number; cuit: string; date: string } | null;
}
export type CaeResult = { result: 'A'; cae: string; caeExpiry: string; observations: string[] } | { result: 'R'; observations: string[] };

const amt = (c: number) => (c / 100).toFixed(2);

export async function requestCae(env: ArcaEnv, c: Credentials, cuit: string, r: CaeRequest): Promise<CaeResult> {
  const iva = r.vat.map((v) => `<ar:AlicIva><ar:Id>${v.id}</ar:Id><ar:BaseImp>${amt(v.baseCents)}</ar:BaseImp><ar:Importe>${amt(v.vatCents)}</ar:Importe></ar:AlicIva>`).join('');
  const assoc = r.associated
    ? `<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>${r.associated.cbteTipo}</ar:Tipo><ar:PtoVta>${r.associated.pointOfSale}</ar:PtoVta><ar:Nro>${r.associated.number}</ar:Nro><ar:Cuit>${r.associated.cuit}</ar:Cuit><ar:CbteFch>${r.associated.date}</ar:CbteFch></ar:CbteAsoc></ar:CbtesAsoc>`
    : '';
  const det = `<ar:FECAEDetRequest><ar:Concepto>1</ar:Concepto><ar:DocTipo>${r.docTipo}</ar:DocTipo><ar:DocNro>${r.docNro}</ar:DocNro><ar:CbteDesde>${r.number}</ar:CbteDesde><ar:CbteHasta>${r.number}</ar:CbteHasta><ar:CbteFch>${r.date}</ar:CbteFch><ar:ImpTotal>${amt(r.totalCents)}</ar:ImpTotal><ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>${amt(r.netCents)}</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>${amt(r.vatCents)}</ar:ImpIVA><ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>${r.condIvaId}</ar:CondicionIVAReceptorId>${assoc}<ar:Iva>${iva}</ar:Iva></ar:FECAEDetRequest>`;
  const out = await soap(
    urls(env).wsfe,
    `${NS}FECAESolicitar`,
    `<ar:FECAESolicitar>${auth(c, cuit)}<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${r.pointOfSale}</ar:PtoVta><ar:CbteTipo>${r.cbteTipo}</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq>${det}</ar:FeDetReq></ar:FeCAEReq></ar:FECAESolicitar>`,
  );
  type Obs = { Obs?: { Code: string; Msg: string } | { Code: string; Msg: string }[] };
  const res = (out.FECAESolicitarResponse as { FECAESolicitarResult: { FeDetResp?: { FECAEDetResponse?: { Resultado?: string; CAE?: string; CAEFchVto?: string; Observaciones?: Obs } }; Errors?: Errs } }).FECAESolicitarResult;
  const d = res.FeDetResp?.FECAEDetResponse;
  const observations = [...list(d?.Observaciones?.Obs).map((o) => `${o.Code}: ${o.Msg}`), ...errorsOf(res).map((e) => `${e.code}: ${e.msg}`)];
  if (d?.Resultado === 'A' && d.CAE) return { result: 'A', cae: String(d.CAE), caeExpiry: String(d.CAEFchVto), observations };
  return { result: 'R', observations: observations.length ? observations : ['ARCA rechazó el comprobante sin detalle.'] };
}

/** 9.3.6: ¿ARCA ya autorizó ese número? null si no existe. */
export async function consult(env: ArcaEnv, c: Credentials, cuit: string, pointOfSale: number, cbteTipo: number, number: number) {
  const out = await soap(
    urls(env).wsfe,
    `${NS}FECompConsultar`,
    `<ar:FECompConsultar>${auth(c, cuit)}<ar:FeCompConsReq><ar:CbteTipo>${cbteTipo}</ar:CbteTipo><ar:CbteNro>${number}</ar:CbteNro><ar:PtoVta>${pointOfSale}</ar:PtoVta></ar:FeCompConsReq></ar:FECompConsultar>`,
  );
  const r = (out.FECompConsultarResponse as { FECompConsultarResult: { ResultGet?: Record<string, string>; Errors?: Errs } }).FECompConsultarResult;
  const g = r.ResultGet;
  if (!g?.CodAutorizacion) return null;
  return { cae: String(g.CodAutorizacion), caeExpiry: String(g.FchVto), totalCents: Math.round(Number(g.ImpTotal) * 100), docNro: String(g.DocNro), date: String(g.CbteFch) };
}
