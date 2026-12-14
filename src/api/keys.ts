// Key identifiers (§3.1, §7.1). DOM codes are W3C UI Events `code` values.

export type DomCode =
  // Letters
  | 'KeyA' | 'KeyB' | 'KeyC' | 'KeyD' | 'KeyE' | 'KeyF' | 'KeyG' | 'KeyH' | 'KeyI' | 'KeyJ' | 'KeyK'
  | 'KeyL' | 'KeyM' | 'KeyN' | 'KeyO' | 'KeyP' | 'KeyQ' | 'KeyR' | 'KeyS' | 'KeyT' | 'KeyU' | 'KeyV'
  | 'KeyW' | 'KeyX' | 'KeyY' | 'KeyZ'
  // Digits
  | 'Digit0' | 'Digit1' | 'Digit2' | 'Digit3' | 'Digit4' | 'Digit5' | 'Digit6' | 'Digit7' | 'Digit8'
  | 'Digit9'
  // Punctuation
  | 'Minus' | 'Equal' | 'BracketLeft' | 'BracketRight' | 'Backslash' | 'Semicolon' | 'Quote'
  | 'Backquote' | 'Comma' | 'Period' | 'Slash' | 'IntlBackslash'
  // Whitespace and editing
  | 'Enter' | 'Tab' | 'Space' | 'Backspace' | 'Escape' | 'Insert' | 'Delete' | 'Home' | 'End'
  | 'PageUp' | 'PageDown'
  // Arrows
  | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
  // Modifiers and locks
  | 'ShiftLeft' | 'ShiftRight' | 'ControlLeft' | 'ControlRight' | 'AltLeft' | 'AltRight'
  | 'MetaLeft' | 'MetaRight' | 'CapsLock' | 'NumLock' | 'ScrollLock' | 'ContextMenu'
  // System
  | 'PrintScreen' | 'Pause'
  // Function keys
  | 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7' | 'F8' | 'F9' | 'F10' | 'F11' | 'F12'
  | 'F13' | 'F14' | 'F15' | 'F16' | 'F17' | 'F18' | 'F19' | 'F20' | 'F21' | 'F22' | 'F23' | 'F24'
  // Numpad
  | 'Numpad0' | 'Numpad1' | 'Numpad2' | 'Numpad3' | 'Numpad4' | 'Numpad5' | 'Numpad6' | 'Numpad7'
  | 'Numpad8' | 'Numpad9' | 'NumpadDecimal' | 'NumpadAdd' | 'NumpadSubtract' | 'NumpadMultiply'
  | 'NumpadDivide' | 'NumpadEnter' | 'NumpadEqual'
  // Media and browser
  | 'AudioVolumeMute' | 'AudioVolumeDown' | 'AudioVolumeUp' | 'MediaPlayPause' | 'MediaStop'
  | 'MediaTrackNext' | 'MediaTrackPrevious' | 'BrowserBack' | 'BrowserForward' | 'BrowserRefresh'
  | 'BrowserHome' | 'BrowserSearch' | 'Power' | 'Sleep' | 'WakeUp';

export interface KeyLayout {
  readonly id: string;                          // "en-US"
  /** undefined: the character cannot be typed in this layout. */
  lookup(char: string): { code: DomCode; shift: boolean; altGr: boolean } | undefined;
}
