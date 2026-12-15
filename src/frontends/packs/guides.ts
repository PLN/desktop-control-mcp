// The `guides` pack (§9.2, D10): short how-to texts as MCP prompts, and for clients without prompt
// support one tool, desktop_guide { topic? }. Topics are chosen for the fleet at hand.
import type { FleetView, PromptDefinition, PromptResult, ToolDefinition, ToolPack } from '../../api/frontend.js';
import { err } from '../../core/errors.js';
import { f, type Infer } from '../../core/schema.js';

interface Guide {
  name: string;
  description: string;
  applies(fleet: FleetView): boolean;
  body(fleet: FleetView): string;
}

const anyTarget = (fleet: FleetView, pred: (t: FleetView['targets'][number]) => boolean) => fleet.targets.some(pred);
const ocrLine = (fleet: FleetView, yes: string, no: string) => (fleet.ocr.available ? yes : no);

const GUIDES: readonly Guide[] = [
  {
    name: 'getting-started',
    description: 'First steps: targets, status, screenshots and input',
    applies: () => true,
    body: (fleet) => [
      `Targets on this server: ${fleet.targets.map((t) => t.name).join(', ')} (default ${fleet.defaultTarget}).`,
      '1. desktop_targets lists them with their capabilities and which gates (input, clipboard, power, media) are armed for you.',
      '2. desktop_status says whether a target is usable right now, and if not, why. It sends nothing.',
      '3. desktop_screenshot shows a display. Every image comes with a frameId; coordinates you give later are pixels of such an image.',
      '4. desktop_mouse_click, desktop_type and desktop_key act. Results say "sent": what arrived is what the next screenshot shows. Add observe: true to get that screenshot in the same call.',
      ocrLine(fleet, '5. desktop_read_text reads the screen as text; desktop_click_text clicks words by their text.', '5. Text recognition is not available here: read the screen from screenshots.'),
      '6. Errors say what happened and, at most once, what to call next. Follow that "Next:" line.',
    ].join('\n'),
  },
  {
    name: 'coordinates-and-displays',
    description: 'Image pixels, frameIds, displays and zooming in',
    applies: () => true,
    body: () => [
      'Coordinates are always pixels of an image this server returned, never screen pixels. A screenshot may be scaled down; the server maps your pixels back.',
      'Each image has a frameId. Without frameId, coordinates refer to your latest screenshot of that target. With several images in play, pass the frameId you are looking at.',
      'A target with several monitors has named displays (desktop_status lists them). desktop_screenshot { display: "right" } shows one; "all" shows the whole framebuffer.',
      'To see small text, zoom: desktop_screenshot { region: { x, y, width, height } } with a rectangle of your latest screenshot. The result is a new frameId whose pixels you can click directly.',
      'When the screen changes size, older frameIds become stale (FRAME_STALE): take a new screenshot.',
    ].join('\n'),
  },
  {
    name: 'find-and-click',
    description: 'Finding something on screen and clicking it reliably',
    applies: () => true,
    body: (fleet) => [
      ocrLine(fleet,
        'For a button or link with a label, desktop_click_text { text: "Save" } finds and clicks it. When the words appear more than once, the error lists each match with its centre; pass nth, or click a centre with desktop_mouse_click and the frameId given.',
        'Text recognition is not available here: find the element in a screenshot, then click its pixel.'),
      'For anything else, take a screenshot, then desktop_mouse_click { x, y, frameId } at the centre of the element. Zoom into a region first when it is small.',
      'Add observe: true to the click to see the result without another call.',
      'If a click lands beside its target, the click result says how certain the position was; zoom in and click the centre of the element, not its edge.',
    ].join('\n'),
  },
  {
    name: 'fill-a-form',
    description: 'Typing into fields, tabbing between them and submitting',
    applies: () => true,
    body: (fleet) => [
      'Click into the first field (desktop_mouse_click, or desktop_click_text on its label' + (fleet.ocr.available ? '' : ' where text recognition is available') + ').',
      'desktop_type { text } types; the whole text is checked first, so nothing is sent when a character cannot be typed on the target\'s keyboard layout.',
      'desktop_key { key: "Tab" } moves to the next field; desktop_key { key: "Enter" } submits.',
      anyTarget(fleet, (t) => t.capabilities.has('clipboard.write'))
        ? 'For long text, desktop_paste puts it on the clipboard and presses Ctrl+V in one step; it is faster and does not depend on the keyboard layout.'
        : '',
      'Check the form with observe: true on the last step, or desktop_wait_for { text: "…" } for the confirmation.',
    ].filter(Boolean).join('\n'),
  },
  {
    name: 'wait-instead-of-sleeping',
    description: 'Waiting for the screen instead of sleeping and looking',
    applies: () => true,
    body: (fleet) => [
      'Never sleep and take screenshots in a loop. desktop_wait_for waits for one condition and says what it saw:',
      ocrLine(fleet, '- text: "Login" until the words appear; gone: "Loading" until they go away.', '- text and gone need text recognition, which this server does not have.'),
      '- changed: true until the picture differs from the first look (good after starting something).',
      '- picture: true until the display shows a picture (after a reboot or wake).',
      'timeoutMs defaults to 10000 and may be up to 120000. On timeout the error carries the last observation, and the call may simply be repeated.',
      'Give display or region to watch only part of the screen; a blinking clock elsewhere then does not count as a change.',
    ].join('\n'),
  },
  {
    name: 'relative-pointer-targets',
    description: 'Targets whose pointer moves relatively',
    applies: (fleet) => anyTarget(fleet, (t) => t.capabilities.has('pointer.relative')),
    body: () => [
      'Some targets move the pointer by relative steps, like a physical mouse (a VM without a USB tablet, firmware and installers). The server then watches the cursor: before a click it jogs the pointer a little and back, and compares screenshots to see where the cursor really is. A verified click takes about 1 to 2.5 s.',
      'desktop_pointer_locate finds a cursor that was moved away or is off screen (at most 40 s). desktop_pointer_calibrate measures how far a step goes; a drag (desktop_mouse_drag) on such a target needs it first.',
      'A click is refused (POINTER_NOT_CONVERGED) rather than sent to the wrong place. cause "hotspot_uncertain": the cursor is a hand or another shape whose tip is uncertain by a few pixels; repeat the click with the tolerancePx the error names if the element is large enough. cause "residual": the pointer did not get there; calibrate and try again.',
      'POINTER_NOT_FOUND means the cursor never showed: an application may hide it, the display may draw it in a hardware plane, or input may not reach the machine. desktop_status shows what the server knows.',
      'desktop_mouse_move { dx, dy } moves by pixels of your latest screenshot; strictRelative: true sends raw device counts.',
    ].join('\n'),
  },
  {
    name: 'kvm-pointer-and-stream',
    description: 'KVM appliances (PiKVM): calibration, pointer mode and the stream session',
    applies: (fleet) => anyTarget(fleet, (t) => t.capabilities.has('pointer.calibratable') || t.capabilities.has('pointer.switchable')),
    body: () => [
      'A KVM appliance sends a USB mouse to the machine. In absolute mode its range may not match the captured picture (scalers, overscan, and above all a host with several monitors, where it spans the whole desktop). desktop_status shows absoluteMap "uncalibrated" until desktop_pointer_calibrate has measured it; until then a click assumes the range matches the picture.',
      'After calibration a point the device cannot reach is refused (POINTER_ABSOLUTE_UNAVAILABLE, cause "outside_device_range") instead of clicking somewhere else. A resize, a reconnect or a mode switch forgets the calibration.',
      'desktop_pointer_mode switches between absolute and relative. It is disruptive: the host sees a new USB mouse, and the pointer position is forgotten. Use relative for software that reads raw mouse movement or firmware without tablet support; absolute otherwise.',
      'The appliance captures the screen only while this server keeps a stream session open; the first screenshot opens it and it closes when unused. Opening or closing it makes the appliance release all keys and buttons, so it is refused (INPUT_HELD) while a key or button is held: release first.',
      'No picture with "display_asleep": the host has the keyboard attached; desktop_screenshot { wake: true } presses one harmless key. "host_off": the host sees no keyboard or mouse; nothing is sent.',
    ].join('\n'),
  },
  {
    name: 'bios-and-boot-menus',
    description: 'Firmware setup and boot menus before an operating system runs',
    applies: (fleet) => anyTarget(fleet, (t) => t.capabilities.has('power')),
    body: () => [
      'Firmware screens appear for seconds only. Turn the machine on with desktop_power, then press the setup key (often F2, Del or Esc) repeatedly with desktop_key while watching with desktop_wait_for { changed: true }.',
      'Firmware menus have no pointer: use arrow keys, Enter and Esc.',
      'The screen size changes between firmware and the operating system: take a new screenshot after each change.',
      'On a Proxmox VM, keys reach the firmware as scancodes of a physical keyboard; Esc during the first seconds opens the boot menu of both SeaBIOS and OVMF.',
      'Pointer mode can change during boot (firmware and installers often use a relative mouse). A relative pointer is moved to a point by watching the cursor: each move and click then takes a second or two, desktop_pointer_locate finds a lost cursor, and where no cursor is drawn (most firmware menus) use the keyboard.',
    ].join('\n'),
  },
  {
    name: 'power-and-media',
    description: 'Power actions and virtual media',
    applies: (fleet) => anyTarget(fleet, (t) => t.capabilities.has('power') || t.capabilities.has('media')),
    body: () => [
      'desktop_power acts on the machine itself. off and reset are destructive and need confirm set to the target name.',
      'desktop_media_mount attaches an image as a virtual drive and reports what the remote side reads back; desktop_media_eject removes it.',
      'Power and media state is part of desktop_status. Power actions wait for the machine and report the state it is in afterwards, which may not be the one asked for.',
      'To boot an installer: desktop_media_list, desktop_media_mount, then desktop_power reset (or on) and pick the drive in the boot menu.',
      'A paused VM shows a frozen picture and ignores input; desktop_status and every input result say so. Resume it with desktop_power resume.',
    ].join('\n'),
  },
];

function topics(fleet: FleetView): readonly Guide[] {
  return GUIDES.filter((g) => g.applies(fleet));
}

function render(g: Guide, fleet: FleetView): PromptResult {
  return { description: g.description, messages: [{ role: 'user', content: { type: 'text', text: g.body(fleet) } }] };
}

const guideArgs = f.object({
  topic: f.optional(f.string({ maxLength: 64, description: 'A topic name; omit to list the topics' })),
});
const desktopGuide: ToolDefinition<Infer<typeof guideArgs>> = {
  name: 'desktop_guide',
  description: 'Short how-to guides for this server: getting started, coordinates and displays, finding and clicking, forms, waiting. Without a topic it lists them.',
  input: guideArgs, scope: 'fleet', needs: [], gates: [], stateless: true, readOnly: true,
  sendsInput: () => false,
  async run(a, call) {
    const fleet = call.fleet.view;
    const list = topics(fleet);
    if (a.topic === undefined) {
      return {
        text: `Guides (desktop_guide { topic }):\n${list.map((g) => `- ${g.name}: ${g.description}`).join('\n')}`,
        structured: { topics: list.map((g) => ({ name: g.name, description: g.description })) },
      };
    }
    const g = list.find((x) => x.name === a.topic);
    if (!g) {
      throw err('INVALID_ARGUMENT', `there is no guide "${a.topic}" (guides: ${list.map((x) => x.name).join(', ')})`, {
        cause: 'out_of_range', next: [{ tool: 'desktop_guide', args: {} }],
      });
    }
    const text = g.body(fleet);
    return { text, structured: { topic: g.name, text } };
  },
};

export const guidesPack: ToolPack = {
  id: 'guides',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopGuide] as ToolDefinition[],
  prompts: (fleet): readonly PromptDefinition[] => topics(fleet).map((g) => ({
    name: g.name, description: g.description, render: (_args, view) => render(g, view),
  })),
};
