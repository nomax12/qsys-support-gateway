import { readFileSync } from "node:fs";
import { z } from "zod";
import type { TenantMap } from "../tenancy/tenantMap.js";
import type { SupportConnector, SupportProvider } from "./connector.js";
import { freshservice } from "./freshservice.js";
import { serviceNow } from "./serviceNow.js";
import { zohoDesk } from "./zohoDesk.js";

/** Every helpdesk the gateway can connect to. */
const PROVIDERS = [freshservice, zohoDesk, serviceNow] as unknown as readonly SupportProvider[];

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

const connectionSchema = (provider: SupportProvider) =>
  z
    .object({
      ...provider.settings,
      system: z.literal(provider.system),
      instance: z
        .string()
        .transform((s) => s.trim().toLowerCase())
        .pipe(z.string().regex(provider.instance.pattern, `must look like ${provider.instance.example}`)),
      /** A fake helpdesk on this machine, for development. */
      testUrl: z.string().regex(LOOPBACK_URL, "loopback http:// only").optional(),
    })
    .strict();

const FileSchema = z.object({ connections: z.array(z.object({ system: z.string() }).passthrough()).min(1) }).strict();

/** Build the connectors from the support file. Throws with a readable message on any problem. */
export function loadConnectors(path: string, env: NodeJS.ProcessEnv, tenants: TenantMap): SupportConnector[] {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot read support file ${path}: ${(err as Error).message}`);
  }
  const file = check(FileSchema, data, path, "");
  const seen = new Set<string>();
  return file.connections.map((raw, i) => {
    const provider = PROVIDERS.find((p) => p.system === raw.system);
    if (!provider) throw new Error(`invalid support file ${path}: connections.${i}.system: must be one of ${PROVIDERS.map((p) => p.system).join(", ")}`);
    const { system: _, instance, testUrl, ...settings } = check(connectionSchema(provider), raw, path, `connections.${i}.`);
    if (seen.has(instance)) throw new Error(`${path}: ${instance} is listed twice`);
    seen.add(instance);
    if (!tenants.hasSupport(provider.system, instance)) throw new Error(`${path}: no tenant in the tenant map uses ${instance}`);
    const secret = (name: string) => {
      const value = env[name]?.trim();
      if (!value) throw new Error(`${path}: the environment variable ${name} is not set`);
      return value;
    };
    return provider.create({ instance, settings, secret, testUrl });
  });
}

function check<T extends z.ZodTypeAny>(schema: T, data: unknown, path: string, at: string): z.output<T> {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  // Zod messages can quote the value or an unknown key, which might be a secret in the wrong place.
  const detail = parsed.error.issues.map((i) => `${at}${i.path.join(".") || "(root)"}: ${i.code === "invalid_string" ? i.message : i.code}`).join("; ");
  throw new Error(`invalid support file ${path}: ${detail}`);
}
