// The `clipboard` tool pack (§9.2): the remote clipboard, and pasting through it.
import type { ToolDefinition, ToolPack } from '../../api/frontend.js';
import { f, type Infer } from '../../core/schema.js';
import { need, observe, OBSERVE_HINT, observeAfter, target } from './common.js';

const lossy = f.optional(f.boolean({ description: 'Replace characters the target\'s clipboard cannot carry with "?" instead of refusing' }));
const TEXT_MAX = 1_000_000;

const getArgs = f.object({ target });
const desktopClipboardGet: ToolDefinition<Infer<typeof getArgs>> = {
  name: 'desktop_clipboard_get',
  description: 'The remote clipboard text. On VNC this is the last text the server announced while connected; servers announce it only when it changes.',
  input: getArgs, scope: 'target', needs: ['clipboard.read'], gates: ['clipboard'], stateless: false, readOnly: true,
  sendsInput: () => false,
  async run(_a, call) {
    const t = need(call.target);
    const r = await t.clipboard.get(call.signal);
    if (!r) {
      return {
        text: `${t.name}: no clipboard text has been received yet. The remote side announces its clipboard only when it changes: copy something there, then ask again.`,
        structured: { target: t.name, text: null },
      };
    }
    return {
      text: `${t.name}: the clipboard holds ${r.text.length} characters, received ${Math.round(r.ageMs / 1000)} s ago:\n${r.text}`,
      structured: { target: t.name, text: r.text, ageMs: r.ageMs },
    };
  },
};

const setArgs = f.object({ target, text: f.string({ maxLength: TEXT_MAX }), lossy });
const desktopClipboardSet: ToolDefinition<Infer<typeof setArgs>> = {
  name: 'desktop_clipboard_set',
  description: 'Set the remote clipboard text. It does not paste: use desktop_paste for that.',
  input: setArgs, scope: 'target', needs: ['clipboard.write'], gates: ['clipboard'], stateless: false, readOnly: false,
  // Inside the InputGate, so it cannot land between another session's set and paste key (§9.2).
  sendsInput: () => true,
  // Clipboard text combines with no held key or button.
  allowHeldByOthers: true,
  async run(a, call) {
    const t = need(call.target);
    const r = await t.clipboard.set(a.text, { lossy: a.lossy ?? false }, call.signal);
    const note = r.replaced ? ` ${r.replaced} characters the clipboard cannot carry were replaced with "?".` : '';
    return { text: `${t.name}: set the clipboard to ${a.text.length} characters.${note}`, structured: { target: t.name, chars: a.text.length, replaced: r.replaced } };
  },
};

const pasteArgs = f.object({
  target, text: f.string({ maxLength: TEXT_MAX }),
  pasteKey: f.optional(f.string({ minLength: 1, maxLength: 64, description: 'The paste combination; default "Ctrl+V"' })),
  lossy, observe,
});
const desktopPaste: ToolDefinition<Infer<typeof pasteArgs>> = {
  name: 'desktop_paste',
  description: `Put text on the remote clipboard and press the paste key, as one step no other input can interrupt. Faster than typing for long text and independent of the keyboard layout. ${OBSERVE_HINT}`,
  input: pasteArgs, scope: 'target', needs: ['clipboard.write', 'keyboard'], gates: ['clipboard', 'input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(a, call) {
    const t = need(call.target);
    const pasteKey = a.pasteKey ?? 'Ctrl+V';
    const r = await t.clipboard.paste(a.text, { lossy: a.lossy ?? false, pasteKey }, call.signal);
    const note = r.replaced ? ` ${r.replaced} characters the clipboard cannot carry were replaced with "?".` : '';
    return observeAfter(a.observe, t, call, {
      text: `${t.name}: set the clipboard to ${a.text.length} characters and sent ${pasteKey}.${note}`,
      structured: { target: t.name, chars: a.text.length, pasteKey, replaced: r.replaced },
    });
  },
};

export const clipboardPack: ToolPack = {
  id: 'clipboard',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopClipboardGet, desktopClipboardSet, desktopPaste] as ToolDefinition[],
};
