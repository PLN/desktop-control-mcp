// Registered keyboard layouts. Others are added as data when a target needs one (§7.1).
import type { KeyLayout } from '../../../api/keys.js';
import { enUS } from './en-us.js';

export const LAYOUTS: ReadonlyMap<string, KeyLayout> = new Map([[enUS.id, enUS]]);
