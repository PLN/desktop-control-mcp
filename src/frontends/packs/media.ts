// The `media` tool pack (§9.2): virtual CD-ROM and USB images, mounted through the management side.
import type { ToolDefinition, ToolPack } from '../../api/frontend.js';
import type { MediaState } from '../../api/facets.js';
import { f, type Infer } from '../../core/schema.js';
import { need, target } from './common.js';

/** Mount and eject, read-back included (§11.1). */
const MEDIA_TIMEOUT_MS = 60_000;

const listArgs = f.object({ target });
const desktopMediaList: ToolDefinition<Infer<typeof listArgs>> = {
  name: 'desktop_media_list',
  description: 'The images that can be mounted on the target, and what is mounted now.',
  input: listArgs, scope: 'target', needs: ['media'], gates: ['media'], stateless: false, readOnly: true,
  sendsInput: () => false,
  async run(_a, call) {
    const t = need(call.target);
    // The state first: reading it follows a migrated VM to its node, whose storage is then listed.
    const state = await t.media.state(call.signal);
    const images = await t.media.list(call.signal);
    const lines = images.map((m) => `- ${m.id}${m.bytes !== undefined ? ` (${Math.round(m.bytes / 1048576)} MiB)` : ''}`);
    return {
      text: `${t.name}: ${describe(state)}. ${images.length} image${images.length === 1 ? '' : 's'} can be mounted${images.length ? ':\n' : '.'}${lines.join('\n')}`,
      structured: { target: t.name, images, state },
    };
  },
};

const mountArgs = f.object({
  target,
  image: f.string({ minLength: 1, maxLength: 512, description: 'An image id from desktop_media_list' }),
  mode: f.optional(f.literal('cdrom', 'flash')),
  readOnly: f.optional(f.boolean()),
});
const desktopMediaMount: ToolDefinition<Infer<typeof mountArgs>> = {
  name: 'desktop_media_mount',
  description: 'Mount an image from desktop_media_list. The answer is the state read back from the target afterwards.',
  input: mountArgs, scope: 'target', needs: ['media'], gates: ['media'], stateless: false, readOnly: false,
  sendsInput: () => false,
  timeoutMs: () => MEDIA_TIMEOUT_MS,
  async run(a, call) {
    const t = need(call.target);
    const s = await t.media.mount(a.image, {
      ...(a.mode !== undefined ? { mode: a.mode } : {}),
      ...(a.readOnly !== undefined ? { readOnly: a.readOnly } : {}),
    }, call.signal);
    return { text: `${t.name}: ${describe(s)}.`, structured: { target: t.name, state: s } };
  },
};

const ejectArgs = f.object({ target });
const desktopMediaEject: ToolDefinition<Infer<typeof ejectArgs>> = {
  name: 'desktop_media_eject',
  description: 'Eject the mounted image. The answer is the state read back from the target afterwards.',
  input: ejectArgs, scope: 'target', needs: ['media'], gates: ['media'], stateless: false, readOnly: false,
  sendsInput: () => false,
  timeoutMs: () => MEDIA_TIMEOUT_MS,
  async run(_a, call) {
    const t = need(call.target);
    const s = await t.media.eject(call.signal);
    return { text: `${t.name}: ${describe(s)}.`, structured: { target: t.name, state: s } };
  },
};

function describe(s: MediaState): string {
  if (!s.image) return `${s.slot} is empty`;
  const name = `${s.image.name}${s.image.id !== s.image.name ? ` (${s.image.id})` : ''}`;
  // A drive that is not connected holds nothing the machine can see, whatever image is still selected.
  return s.connected ? `${s.slot} holds ${name}` : `${s.slot} is disconnected (last selected: ${name})`;
}

export const mediaPack: ToolPack = {
  id: 'media',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopMediaList, desktopMediaMount, desktopMediaEject] as ToolDefinition[],
};
