// The `power` tool pack (§9.2): power actions through the management side (PVE API, ATX).
import type { ToolDefinition, ToolPack } from '../../api/frontend.js';
import type { PowerAction, PowerReading } from '../../api/facets.js';
import { err } from '../../core/errors.js';
import { f, type Infer } from '../../core/schema.js';
import { need, target } from './common.js';

/** Actions that cut the machine off without asking its operating system: they need confirm (§9.2). */
const HARD: ReadonlySet<PowerAction> = new Set<PowerAction>(['off', 'reset']);

const powerArgs = f.object({
  target,
  action: f.literal('on', 'shutdown', 'off', 'reset', 'reboot', 'suspend', 'resume'),
  confirm: f.optional(f.string({ maxLength: 64, description: 'The target\'s name; required for off and reset, which do not ask the operating system' })),
});
const desktopPower: ToolDefinition<Infer<typeof powerArgs>> = {
  name: 'desktop_power',
  description: 'Power the target on, shut it down, reboot, suspend or resume it, or cut it off hard (off, reset: '
    + 'pass confirm with the target\'s name). Waits until the action has finished and reports the state the '
    + 'machine is in then, which may differ from the one asked for.',
  input: powerArgs, scope: 'target', needs: ['power'], gates: ['power'], stateless: false, readOnly: false, destructive: true,
  sendsInput: () => false,
  // The action's own budget is the deadline (§8.2.4, §11.1).
  timeoutMs: (a, t) => (t ? t.power.budgetMs(a.action) : 60_000),
  preflight(a, call) {
    const t = need(call.target);
    t.power.check(a.action);
    if (HARD.has(a.action) && a.confirm !== t.name) {
      throw err('INVALID_ARGUMENT', `${a.action} cuts the machine off without shutting its operating system down; pass confirm: "${t.name}" to do it`, {
        target: t.name, cause: 'confirm_required', input: 'not_sent',
      });
    }
  },
  async run(a, call) {
    const t = need(call.target);
    const r = await t.power.perform(a.action, call.signal);
    return {
      text: `${t.name}: ${a.action} finished; the machine is now ${describe(r)}.`,
      structured: { target: t.name, action: a.action, state: r.state, ...(r.detail ? { detail: r.detail } : {}) },
    };
  },
};

function describe(r: PowerReading): string {
  return r.detail ? `${r.state} (${r.detail})` : r.state;
}

export const powerPack: ToolPack = {
  id: 'power',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopPower] as ToolDefinition[],
};
