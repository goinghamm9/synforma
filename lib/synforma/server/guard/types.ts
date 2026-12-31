/** Why a guard turned a request away. The route turns it into a JSON reply; `error` is safe to show. */
export interface Refusal {
  status: 403 | 429 | 503;
  error: string;
  /** Set on every 429; also sent as the Retry-After header. */
  retryAfterSeconds?: number;
}
