// The `keep-awake` tool pack (§6.6): one tool that keeps a target's display from sleeping.
import type { ToolDefinition, ToolPack } from '../../api/frontend.js';
import type { KeepAwakeState } from '../../api/services.js';
import { f, type Infer } from '../../core/schema.js';
import { need, target } from './common.js';

const args = f.object({
  target,
  enabled: f.boolean({ description: 'true starts (or changes) keep-awake on the target, false stops it' }),
  mode: f.optional(f.literal('mouse', 'keyboard', 'mixed')),
  quadrant: f.optional(f.literal('top-left', 'top-right', 'bottom-left', 'bottom-right')),
  intervalSeconds: f.optional(f.int({ min: 10, max: 3600, description: 'Act after this long without input; default 60' })),
  suspendSeconds: f.optional(f.int({ min: 5, max: 600, description: 'Stay quiet this long after any input call; default 30' })),
});

function describe(name: string, s: KeepAwakeState): string {
  if (!s.enabled) return `${name}: keep-awake is off${s.actions ? ` (it acted ${s.actions} times)` : ''}.`;
  const o = s.options!;
  const how = o.mode === 'keyboard' ? 'the F15 key' : o.mode === 'mouse' ? `a small mouse move in the ${o.quadrant} quadrant` : `F15 and a small mouse move (${o.quadrant}) in turn`;
  let text = `${name}: keep-awake is on: ${how} after ${o.intervalSeconds} s without input, quiet for ${o.suspendSeconds} s after any input call. It holds the connection open until stopped.`;
  if (s.clock === 'own-input') text += '\nThe target reports no idle time: only this server\'s own input counts, so a person working there is not seen.';
  return text;
}

const desktopKeepAwake: ToolDefinition<Infer<typeof args>> = {
  name: 'desktop_keep_awake',
  description: 'Keep a target\'s display from sleeping: after intervalSeconds without input, send one harmless input (a tiny mouse move or F15). Lasts until enabled: false or a server restart.',
  input: args, scope: 'target', needs: [{ anyOf: ['keyboard', 'pointer'] }], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => false,
  async run(a, call) {
    const t = need(call.target);
    if (!a.enabled) {
      const s = t.keepAwake.stop();
      return { text: describe(t.name, s), structured: { target: t.name, keepAwake: s } };
    }
    const prev = t.keepAwake.state().options;
    const canMouse = t.capabilities.has('pointer');
    const s = t.keepAwake.start({
      mode: a.mode ?? prev?.mode ?? (canMouse ? 'mouse' : 'keyboard'),
      quadrant: a.quadrant ?? prev?.quadrant ?? 'bottom-right',
      intervalSeconds: a.intervalSeconds ?? prev?.intervalSeconds ?? 60,
      suspendSeconds: a.suspendSeconds ?? prev?.suspendSeconds ?? 30,
    });
    return { text: describe(t.name, s), structured: { target: t.name, keepAwake: s } };
  },
};

export const keepAwakePack: ToolPack = {
  id: 'keep-awake',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopKeepAwake] as ToolDefinition[],
};
