import { z } from "zod";
import { SupportToolError } from "./connector.js";

/** What every helpdesk connector shares on the wire: one place for timeouts, errors and sign-in. */

const TIMEOUT_MS = 10_000;

/** Supplies the headers that sign a request. `fresh` asks for a new token after a 401. */
export type Auth = (fresh: boolean) => Promise<Record<string, string>>;

export class SupportHttp {
  constructor(
    /** The product's name, as it appears in messages to agents. */
    private readonly name: string,
    private readonly base: string,
    private readonly auth: Auth,
    /** True when `auth` can get a new token, so a 401 is worth one more try. */
    private readonly renewable = false,
  ) {}

  get<T extends z.ZodTypeAny>(path: string, schema: T): Promise<z.output<T> | undefined> {
    return this.request("GET", path, schema);
  }

  send<T extends z.ZodTypeAny>(method: "POST" | "PATCH", path: string, schema: T, body: unknown): Promise<z.output<T> | undefined> {
    return this.request(method, path, schema, body);
  }

  /**
   * Undefined means the tool has nothing there (404 or 204). A failure isn't retried, because a
   * note that timed out may still have been added. A 401 is the exception: nothing happened.
   */
  private async request<T extends z.ZodTypeAny>(method: string, path: string, schema: T, body?: unknown): Promise<z.output<T> | undefined> {
    let { response, data } = await this.fetch(method, path, await this.auth(false), body);
    if (response.status === 401 && this.renewable) ({ response, data } = await this.fetch(method, path, await this.auth(true), body));

    if (response.status === 404 || response.status === 204) return undefined;
    if (response.status === 401 || response.status === 403) throw new SupportToolError(`${this.name} refused the gateway's credentials for this request`);
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after"));
      throw new SupportToolError(`${this.name}'s rate limit is reached${wait > 0 ? `; try again in ${wait} s` : ""}`);
    }
    if (!response.ok) throw new SupportToolError(`${this.name} answered HTTP ${response.status}`);
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new SupportToolError(`${this.name}'s answer has an unexpected shape at ${parsed.error.issues[0]?.path.join(".") || "(root)"}`);
    }
    return parsed.data;
  }

  private async fetch(method: string, path: string, headers: Record<string, string>, body: unknown): Promise<{ response: Response; data?: unknown }> {
    return exchange(this.name, `${this.base}${path}`, {
      method,
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

async function exchange(name: string, url: string, init: RequestInit): Promise<{ response: Response; data?: unknown }> {
  try {
    // A redirect could carry the credentials to another host.
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.ok && response.status !== 204) return { response, data: await response.json() };
    await response.body?.cancel();
    return { response };
  } catch {
    throw new SupportToolError(`${name} could not be reached or gave an unreadable answer`);
  }
}

const TokenResponse = z.object({ access_token: z.string().min(1), expires_in: z.coerce.number().positive().default(1800) });

/** OAuth 2.0 access tokens, kept until shortly before they expire. */
export class OAuthTokens {
  private current?: { token: Promise<string>; until: number; asked: number };

  constructor(
    private readonly name: string,
    private readonly url: string,
    /** The grant's form fields, including the client secret. */
    private readonly form: Record<string, string>,
  ) {}

  get(fresh: boolean): Promise<string> {
    const now = Date.now();
    // Asking for a new one more than once a minute wouldn't help, and Zoho limits how many it issues.
    const usable = this.current && this.current.until > now && !(fresh && this.current.asked < now - 60_000);
    if (usable) return this.current!.token;
    const entry = { token: this.fetchToken((until) => (entry.until = until)), until: Infinity, asked: now };
    this.current = entry;
    entry.token.catch(() => {
      if (this.current === entry) this.current = undefined;
    });
    return entry.token;
  }

  private async fetchToken(setExpiry: (until: number) => void): Promise<string> {
    const { response, data } = await exchange(this.name, this.url, { method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams(this.form) });
    // Some servers answer 200 with an error instead of a token.
    const parsed = TokenResponse.safeParse(data);
    if (!response.ok || !parsed.success) throw new SupportToolError(`${this.name} refused the gateway's sign-in`);
    setExpiry(Date.now() + Math.max(parsed.data.expires_in - 60, 5) * 1000);
    return parsed.data.access_token;
  }
}
