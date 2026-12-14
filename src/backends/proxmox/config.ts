// The `proxmox` block of a target (§8.2.5).
import type { ConfigContext, TlsSpec } from '../../api/backend.js';
import type { Secret } from '../../api/common.js';
import type { PowerAction } from '../../api/facets.js';
import { ConfigError } from '../../core/errors.js';
import { f, type Infer } from '../../core/schema.js';

export const POWER_ACTIONS: readonly PowerAction[] = ['on', 'shutdown', 'off', 'reset', 'reboot', 'suspend', 'resume'];
/** Guest shutdown and reboot wait for the guest; the others are immediate (§8.2.4). */
export const DEFAULT_POWER_BUDGET_MS: Readonly<Record<PowerAction, number>> = {
  on: 60_000, shutdown: 180_000, off: 60_000, reset: 60_000, reboot: 180_000, suspend: 60_000, resume: 60_000,
};
/** The shortest budget that leaves PVE's own shutdown timeout (budget − 15 s) at least one second. */
const MIN_POWER_BUDGET_MS = 20_000;

const budget = f.optional(f.int({ min: MIN_POWER_BUDGET_MS, max: 900_000 }));
const proxmoxShape = f.object({
  apiUrl: f.string({ minLength: 1, maxLength: 2048 }),
  vmid: f.int({ min: 100, max: 999_999_999 }),
  node: f.optional(f.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$' })),
  tokenId: f.string({ pattern: '^[^\\s@!=]+@[^\\s@!=]+![A-Za-z][A-Za-z0-9._-]*$' }),
  tokenSecretFile: f.optional(f.string({ minLength: 1 })),
  tokenSecretCredential: f.optional(f.string({ minLength: 1 })),
  tls: f.optional(f.unknown()),
  powerActions: f.optional(f.array(f.literal(...POWER_ACTIONS), { maxItems: POWER_ACTIONS.length })),
  powerTimeoutMs: f.optional(f.object({
    on: budget, shutdown: budget, off: budget, reset: budget, reboot: budget, suspend: budget, resume: budget,
  })),
  isoStorage: f.optional(f.string({ pattern: '^[A-Za-z][A-Za-z0-9._-]{0,99}$' })),
  cdromSlot: f.optional(f.string({ pattern: '^(ide[0-3]|sata[0-5]|scsi([0-9]|[1-2][0-9]|30))$' })),
  frameLatencyMs: f.optional(f.int({ min: 0, max: 5000 })),
});
export const proxmoxJsonSchema = proxmoxShape.jsonSchema;

export interface ProxmoxConfig {
  /** Origin only: "https://pve.example.net:8006". */
  apiUrl: string;
  host: string;
  port: number;
  vmid: number;
  node: string | null;
  tokenId: string;
  tokenSecret: Secret;
  tls: TlsSpec;
  powerActions: readonly PowerAction[];
  powerBudgetMs: Readonly<Record<PowerAction, number>>;
  isoStorage: string | null;
  cdromSlot: string;
  frameLatencyMs: number;
}

export function parseProxmoxConfig(raw: unknown, ctx: ConfigContext): ProxmoxConfig {
  const p: Infer<typeof proxmoxShape> = proxmoxShape.parse(raw, 'proxmox');
  let url: URL;
  try {
    url = new URL(p.apiUrl);
  } catch {
    throw new ConfigError(`proxmox.apiUrl: "${p.apiUrl}" is not a URL`);
  }
  if (url.protocol !== 'https:') throw new ConfigError('proxmox.apiUrl: must be an https:// URL; the PVE API has no plaintext mode');
  if (url.username || url.password) throw new ConfigError('proxmox.apiUrl: must not carry credentials; use tokenId and tokenSecretFile');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ConfigError('proxmox.apiUrl: give the origin only (https://host:8006); the /api2/json path is added by the backend');
  }
  if (p.tls === undefined) throw new ConfigError('proxmox.tls: required: { "mode": "verify" }, { "mode": "pin", "certFile": … } or { "mode": "insecure" }');
  const tls = ctx.tls(p.tls, 'proxmox.tls', false);
  if (tls.mode === 'insecure') {
    ctx.warn(`proxmox.tls is insecure: the API token and the console are sent to whoever answers at ${url.host}; VeNCrypt Plain is refused on this connection`);
  }
  if (p.tokenSecretFile && p.tokenSecretCredential) throw new ConfigError('proxmox: tokenSecretFile and tokenSecretCredential are both set; use one');
  if (!p.tokenSecretFile && !p.tokenSecretCredential) throw new ConfigError('proxmox: tokenSecretFile or tokenSecretCredential is required');
  const tokenSecret = p.tokenSecretFile
    ? ctx.secret({ file: p.tokenSecretFile }, 'proxmox.tokenSecretFile')
    : ctx.secret({ credential: p.tokenSecretCredential! }, 'proxmox.tokenSecretCredential');
  const powerBudgetMs = { ...DEFAULT_POWER_BUDGET_MS };
  for (const [k, v] of Object.entries(p.powerTimeoutMs ?? {})) {
    if (v !== undefined) powerBudgetMs[k as PowerAction] = v;
  }
  const port = url.port ? Number(url.port) : 443;
  return {
    apiUrl: url.origin,
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port,
    vmid: p.vmid,
    node: p.node ?? null,
    tokenId: p.tokenId,
    tokenSecret,
    tls,
    powerActions: p.powerActions ? POWER_ACTIONS.filter((a) => p.powerActions!.includes(a)) : POWER_ACTIONS,
    powerBudgetMs,
    isoStorage: p.isoStorage ?? null,
    cdromSlot: p.cdromSlot ?? 'ide2',
    frameLatencyMs: p.frameLatencyMs ?? 150,
  };
}
