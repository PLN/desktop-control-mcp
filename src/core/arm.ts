// Arm gates (§10.4): armed = session ceiling ∩ target flags. Listing and refusal.
import type { Capability } from '../api/backend.js';
import type { Gate } from '../api/common.js';
import type { FleetView, Requirement, Session, ToolDefinition } from '../api/frontend.js';
import { ConfigError, err } from './errors.js';

export const ALL_GATES: readonly Gate[] = ['input', 'clipboard', 'media', 'power'];

const FLAG: Record<Gate, string> = { input: 'armInput', clipboard: 'armClipboard', media: 'armMedia', power: 'armPower' };
const CEILING_VAR: Record<string, string> = { 'mcp-stdio': 'DCM_STDIO_ARM', 'mcp-http': 'DCM_HTTP_ARM', cli: 'DCM_CLI_ARM' };

export function armedGates(ceiling: ReadonlySet<Gate>, targetFlags: ReadonlySet<Gate>): Set<Gate> {
  return new Set(ALL_GATES.filter((g) => ceiling.has(g) && targetFlags.has(g)));
}

/** Parses a comma-separated gate list ("input,clipboard"). Unset: the default; empty: none. */
export function parseCeiling(value: string | undefined, fallback: readonly Gate[], variable: string): Set<Gate> {
  if (value === undefined) return new Set(fallback);
  const out = new Set<Gate>();
  for (const part of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!(ALL_GATES as readonly string[]).includes(part)) {
      throw new ConfigError(`${variable}: unknown gate "${part}" (gates: ${ALL_GATES.join(', ')})`);
    }
    out.add(part as Gate);
  }
  return out;
}

export function satisfies(req: Requirement, caps: ReadonlySet<Capability>, ocr: boolean): boolean {
  if (typeof req === 'object') return req.anyOf.some((r) => satisfies(r, caps, ocr));
  if (req === 'ocr') return ocr;
  return caps.has(req);
}

export function satisfiesAll(needs: readonly Requirement[], caps: ReadonlySet<Capability>, ocr: boolean): boolean {
  return needs.every((r) => satisfies(r, caps, ocr));
}

/** A tool is listed when at least one target satisfies its needs and is armed for all its gates. */
export function isListed(tool: ToolDefinition, fleet: FleetView, session: Session): boolean {
  if (tool.scope === 'fleet' && tool.needs.length === 0 && tool.gates.length === 0) return true;
  return fleet.targets.some((t) =>
    satisfiesAll(tool.needs, t.capabilities, fleet.ocr.available)
    && tool.gates.every((g) => session.ceiling.has(g) && t.arm.has(g)));
}

/** DISARMED before anything else; the cause says which layer refused, the text names the setting. */
export function checkGates(target: string, targetFlags: ReadonlySet<Gate>, session: Session, gates: readonly Gate[], argGates: readonly Gate[], args: unknown): void {
  const check = (g: Gate, viaArg: boolean) => {
    const what = viaArg ? `${describeArg(args, g)} needs ${g}, which` : g;
    if (!targetFlags.has(g)) {
      throw err('DISARMED', `${what} is not armed: set ${FLAG[g]} on the target`, { target, cause: 'target_flag', input: 'not_sent', details: { gate: g, setting: FLAG[g] } });
    }
    if (!session.ceiling.has(g)) {
      const variable = CEILING_VAR[session.transport] ?? 'the transport ceiling';
      throw err('DISARMED', `${what} is not armed for this session: add ${g} to ${variable}`, { target, cause: 'session_ceiling', input: 'not_sent', details: { gate: g, setting: variable } });
    }
  };
  for (const g of gates) check(g, false);
  for (const g of argGates) if (!gates.includes(g)) check(g, true);
}

function describeArg(args: unknown, _gate: Gate): string {
  if (args && typeof args === 'object' && 'wake' in args) return 'wake';
  return 'this argument';
}
