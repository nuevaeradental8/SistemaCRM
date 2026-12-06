import { XMLParser } from 'fast-xml-parser';
import forge from 'node-forge';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// Simulador de ARCA (WSAA + WSFEv1) para los tests de integración y los E2E: no depende de internet ni de un
// certificado de homologación. Responde como ARCA y permite provocar fallas:
// - `timeout`: autoriza el comprobante pero no responde a tiempo (9.3.6: el reintento no tiene que duplicarlo);
// - `reject`: rechaza el próximo comprobante con una observación;
// - `down`: no responde nada.
// Control por HTTP para Playwright: POST /__sim/fail-next {"mode":"timeout"} y GET /__sim/state.

const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false });
type Mode = 'timeout' | 'reject' | 'down';

export interface ArcaSim {
  url: string;
  server: Server;
  /** Comprobantes autorizados por clave `pv:tipo:nro`. */
  authorized: Map<string, { cae: string; total: string; docNro: string; date: string }>;
  failNext: (mode: Mode) => void;
  calls: string[];
  close: () => Promise<void>;
}

export async function startArcaSim(port = 0, delayMs = 5_000): Promise<ArcaSim> {
  const authorized = new Map<string, { cae: string; total: string; docNro: string; date: string }>();
  const last = new Map<string, number>();
  const pending: Mode[] = [];
  const calls: string[] = [];
  let caeSeq = 76_000_000_000_000;

  const xml = (body: string) =>
    `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${body}</soap:Body></soap:Envelope>`;
  const tomorrow = () => new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (body: string, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'text/xml; charset=utf-8' });
        res.end(xml(body));
      };
      if (req.url === '/__sim/fail-next' && req.method === 'POST') {
        pending.push((JSON.parse(raw || '{}') as { mode: Mode }).mode);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"ok":true}');
      }
      if (req.url === '/__sim/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ authorized: [...authorized.keys()], calls }));
      }
      const body = (parser.parse(raw) as { Envelope?: { Body?: Record<string, Record<string, unknown>> } }).Envelope?.Body ?? {};
      const op = Object.keys(body)[0] ?? '';
      calls.push(op);
      const b = body[op] ?? {};
      if (op === 'loginCms') {
        const ticket = `<?xml version="1.0" encoding="UTF-8"?><loginTicketResponse version="1.0"><header><expirationTime>${new Date(Date.now() + 12 * 3_600_000).toISOString()}</expirationTime></header><credentials><token>sim-token</token><sign>sim-sign</sign></credentials></loginTicketResponse>`;
        return send(`<loginCmsResponse><loginCmsReturn>${ticket.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</loginCmsReturn></loginCmsResponse>`);
      }
      if (op === 'FEDummy') return send('<FEDummyResponse><FEDummyResult><AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer></FEDummyResult></FEDummyResponse>');
      if (op === 'FECompUltimoAutorizado') {
        const n = last.get(`${b.PtoVta}:${b.CbteTipo}`) ?? 0;
        return send(`<FECompUltimoAutorizadoResponse><FECompUltimoAutorizadoResult><PtoVta>${b.PtoVta}</PtoVta><CbteTipo>${b.CbteTipo}</CbteTipo><CbteNro>${n}</CbteNro></FECompUltimoAutorizadoResult></FECompUltimoAutorizadoResponse>`);
      }
      if (op === 'FECAESolicitar') {
        const mode = pending.shift();
        if (mode === 'down') return res.destroy();
        const cab = ((b.FeCAEReq as Record<string, unknown>).FeCabReq ?? {}) as Record<string, string>;
        const det = (((b.FeCAEReq as Record<string, unknown>).FeDetReq as Record<string, unknown>).FECAEDetRequest ?? {}) as Record<string, string>;
        const key = `${cab.PtoVta}:${cab.CbteTipo}`;
        const expected = (last.get(key) ?? 0) + 1;
        if (Number(det.CbteDesde) !== expected) {
          return send(`<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>R</Resultado></FeCabResp><Errors><Err><Code>10016</Code><Msg>El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.</Msg></Err></Errors></FECAESolicitarResult></FECAESolicitarResponse>`);
        }
        if (mode === 'reject') {
          return send(`<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>R</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><Resultado>R</Resultado><Observaciones><Obs><Code>10015</Code><Msg>Factura B con documento del receptor inválido (simulado).</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`);
        }
        const cae = String(++caeSeq);
        last.set(key, expected);
        authorized.set(`${key}:${expected}`, { cae, total: det.ImpTotal!, docNro: det.DocNro!, date: det.CbteFch! });
        const answer = () => send(`<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>A</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><Resultado>A</Resultado><CAE>${cae}</CAE><CAEFchVto>${tomorrow()}</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`);
        if (mode === 'timeout') return void setTimeout(() => (res.writableEnded ? undefined : answer()), delayMs);
        return answer();
      }
      if (op === 'FECompConsultar') {
        const r = (b.FeCompConsReq ?? {}) as Record<string, string>;
        const a = authorized.get(`${r.PtoVta}:${r.CbteTipo}:${r.CbteNro}`);
        if (!a) return send('<FECompConsultarResponse><FECompConsultarResult><Errors><Err><Code>602</Code><Msg>No existen datos en nuestros registros para los parametros ingresados.</Msg></Err></Errors></FECompConsultarResult></FECompConsultarResponse>');
        return send(`<FECompConsultarResponse><FECompConsultarResult><ResultGet><CbteDesde>${r.CbteNro}</CbteDesde><CbteFch>${a.date}</CbteFch><DocNro>${a.docNro}</DocNro><ImpTotal>${a.total}</ImpTotal><CodAutorizacion>${a.cae}</CodAutorizacion><FchVto>${tomorrow()}</FchVto><Resultado>A</Resultado></ResultGet></FECompConsultarResult></FECompConsultarResponse>`);
      }
      send('<soap:Fault><faultstring>Operación desconocida (simulador)</faultstring></soap:Fault>', 500);
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    server,
    authorized,
    calls,
    failNext: (m) => pending.push(m),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Certificado y clave autofirmados para el simulador (no verifica la firma). */
export function selfSignedCert(cuit = '20123456786') {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  const attrs = [{ name: 'commonName', value: 'ned-test' }, { name: 'organizationName', value: 'Nueva Era Dental (prueba)' }, { name: 'serialNumber', value: `CUIT ${cuit}` }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), keyPem: forge.pki.privateKeyToPem(keys.privateKey) };
}
