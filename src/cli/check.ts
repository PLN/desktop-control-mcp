// `check [--probe]` (§11.2): validates the registry and prints the target table. With --probe it runs
// each backend's passive probe: no authentication to a desktop, no stream, no input.
import type { Registry } from '../core/registry.js';
import type { TargetRuntimeImpl } from '../core/target-runtime.js';
import { formatError } from '../core/errors.js';

export interface CheckInput {
  registry: Registry;
  runtimes: ReadonlyMap<string, TargetRuntimeImpl>;
  probe: boolean;
  probeTimeoutMs?: number;
  out: (line: string) => void;
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ').trimEnd());
}

/** Returns the exit code: 0, or 1 when a probe found a target unreachable or unusable. */
export async function runCheck(input: CheckInput): Promise<number> {
  const { registry, runtimes, out } = input;
  const rows: string[][] = [['TARGET', 'BACKEND', 'ENDPOINT', 'TRANSPORT', 'ARMED', 'CAPABILITIES']];
  for (const t of registry.targets.values()) {
    rows.push([
      t.name + (t.name === registry.default ? ' *' : ''),
      t.plugin.id,
      t.endpoint ?? '-',
      t.transport,
      t.arm.size ? [...t.arm].join(',') : '-',
      [...t.capabilities].join(','),
    ]);
  }
  for (const line of table(rows)) out(line);
  out(`${registry.targets.size} target(s); * marks the default.`);
  for (const w of registry.warnings) out(`warning: ${w}`);
  if (!input.probe) return 0;

  out('');
  let failed = 0;
  const results = await Promise.all([...runtimes.values()].map(async (rt) => {
    try {
      const p = await rt.probe(AbortSignal.timeout(input.probeTimeoutMs ?? 10_000));
      return { name: rt.name, p };
    } catch (e) {
      return { name: rt.name, e: e as Error };
    }
  }));
  for (const r of results) {
    if ('e' in r) { failed++; out(`${r.name}: probe failed: ${r.e?.message}`); continue; }
    const { p } = r;
    if (!p.reachable || p.error) {
      // Reachable with an error (not RFB, RFB older than 3.8) is not usable either.
      failed++;
      out(p.error ? formatError(p.error) : `${r.name}: unreachable`);
      continue;
    }
    const notes = p.notes?.length ? ` (${p.notes.join('; ')})` : '';
    out(`${r.name}: reachable${notes}`);
  }
  return failed ? 1 : 0;
}
