// The plugin contract, exported for build-time composition (§3.4). apiVersion is 1 for all of it.
export type * from './geometry.js';
export type * from './common.js';
export type * from './keys.js';
export type * from './facets.js';
export type * from './backend.js';
export type * from './frontend.js';
export type * from './services.js';
export type { ErrorCode, ErrorBody, NextStep } from './errors.js';
export { ControlError } from './errors.js';

export const API_VERSION = 1 as const;
