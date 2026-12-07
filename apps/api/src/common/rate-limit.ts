import { AppError } from './errors';

/**
 * Límite de pedidos por ventana deslizante, en memoria.
 * ponytail: un solo proceso de API en un VPS (sección 18). Con más de una réplica, mover los contadores a Mongo.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Registra un intento y lanza RATE_LIMITED si se pasó del límite. */
  hit(key: string, message = 'Demasiados intentos. Esperá unos minutos y volvé a probar.') {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      throw new AppError('RATE_LIMITED', 429, message, { retryAfterMs: list[0]! + this.windowMs - now });
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.sweep(now);
  }

  reset(key: string) {
    this.hits.delete(key);
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (!v.some((t) => t > now - this.windowMs)) this.hits.delete(k);
  }
}

const MIN = 60_000;

/** Límites de 16.6. */
export const limits = {
  loginPerAccount: new RateLimiter(5, 15 * MIN),
  loginPerIp: new RateLimiter(20, 15 * MIN),
  forgotPassword: new RateLimiter(3, 60 * MIN),
  pinPerIp: new RateLimiter(20, 15 * MIN),
  apiPerUser: new RateLimiter(300, MIN),
  anonPerIp: new RateLimiter(60, MIN),
  webhook: new RateLimiter(600, MIN),
  playground: new RateLimiter(30, MIN),
};

/** Solo para tests. */
export function resetAllLimits() {
  for (const l of Object.values(limits)) (l as unknown as { hits: Map<string, number[]> }).hits.clear();
}
