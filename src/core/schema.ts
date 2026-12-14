// One field definition, two outputs: the published JSON Schema and the strict parser (§3.3).
// Tool arguments and the target registry both use it, so their schema and validation cannot drift.
import type { JsonSchema } from '../api/common.js';
import type { Shape } from '../api/frontend.js';
import { err } from './errors.js';

export type { Shape };
export type Infer<S> = S extends Shape<infer A> ? A : never;

export interface OptionalShape<A> extends Shape<A | undefined> { readonly optional: true }

type OptionalKeys<F> = { [K in keyof F]: F[K] extends { optional: true } ? K : never }[keyof F];
type RequiredKeys<F> = Exclude<keyof F, OptionalKeys<F>>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type ObjectOf<F extends Record<string, Shape<unknown>>> = Simplify<
  { [K in RequiredKeys<F>]: Infer<F[K]> } & { [K in OptionalKeys<F>]?: Exclude<Infer<F[K]>, undefined> }
>;

function at(path: string | undefined, key?: string | number): string {
  if (key === undefined) return path || 'value';
  if (typeof key === 'number') return `${path || 'value'}[${key}]`;
  return path ? `${path}.${key}` : key;
}

function invalid(path: string | undefined, cause: string, msg: string): never {
  throw err('INVALID_ARGUMENT', `invalid argument ${at(path)}: ${msg}`, { cause, details: { field: at(path) } });
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

interface Common { description?: string }

function string(opts: Common & { pattern?: string; minLength?: number; maxLength?: number } = {}): Shape<string> {
  const re = opts.pattern !== undefined ? new RegExp(opts.pattern) : null;
  const jsonSchema: JsonSchema = { type: 'string' };
  if (opts.description) jsonSchema.description = opts.description;
  if (opts.pattern !== undefined) jsonSchema.pattern = opts.pattern;
  if (opts.minLength !== undefined) jsonSchema.minLength = opts.minLength;
  if (opts.maxLength !== undefined) jsonSchema.maxLength = opts.maxLength;
  return {
    jsonSchema,
    parse(raw, path) {
      if (typeof raw !== 'string') invalid(path, 'invalid_type', `expected a string, got ${typeName(raw)}`);
      if (opts.minLength !== undefined && raw.length < opts.minLength) invalid(path, 'out_of_range', `at least ${opts.minLength} characters`);
      if (opts.maxLength !== undefined && raw.length > opts.maxLength) invalid(path, 'out_of_range', `at most ${opts.maxLength} characters`);
      if (re && !re.test(raw)) invalid(path, 'invalid_value', `does not match ${opts.pattern}`);
      return raw;
    },
  };
}

function numeric(integer: boolean, opts: Common & { min?: number; max?: number }): Shape<number> {
  const jsonSchema: JsonSchema = { type: integer ? 'integer' : 'number' };
  if (opts.description) jsonSchema.description = opts.description;
  if (opts.min !== undefined) jsonSchema.minimum = opts.min;
  if (opts.max !== undefined) jsonSchema.maximum = opts.max;
  return {
    jsonSchema,
    parse(raw, path) {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) invalid(path, 'invalid_type', `expected a number, got ${typeName(raw)}`);
      if (integer && !Number.isInteger(raw)) invalid(path, 'invalid_type', 'expected an integer');
      if (opts.min !== undefined && raw < opts.min) invalid(path, 'out_of_range', `must be at least ${opts.min}`);
      if (opts.max !== undefined && raw > opts.max) invalid(path, 'out_of_range', `must be at most ${opts.max}`);
      return raw;
    },
  };
}

function boolean(opts: Common = {}): Shape<boolean> {
  const jsonSchema: JsonSchema = { type: 'boolean' };
  if (opts.description) jsonSchema.description = opts.description;
  return {
    jsonSchema,
    parse(raw, path) {
      if (typeof raw !== 'boolean') invalid(path, 'invalid_type', `expected true or false, got ${typeName(raw)}`);
      return raw;
    },
  };
}

function literal<const V extends string | number | boolean>(...values: V[]): Shape<V> {
  const jsonSchema: JsonSchema = { enum: values };
  return {
    jsonSchema,
    parse(raw, path) {
      if (!values.includes(raw as V)) invalid(path, 'invalid_value', `must be one of ${values.map((v) => JSON.stringify(v)).join(', ')}`);
      return raw as V;
    },
  };
}

function array<A>(item: Shape<A>, opts: Common & { minItems?: number; maxItems?: number } = {}): Shape<A[]> {
  const jsonSchema: JsonSchema = { type: 'array', items: item.jsonSchema };
  if (opts.description) jsonSchema.description = opts.description;
  if (opts.minItems !== undefined) jsonSchema.minItems = opts.minItems;
  if (opts.maxItems !== undefined) jsonSchema.maxItems = opts.maxItems;
  return {
    jsonSchema,
    parse(raw, path) {
      if (!Array.isArray(raw)) invalid(path, 'invalid_type', `expected an array, got ${typeName(raw)}`);
      if (opts.minItems !== undefined && raw.length < opts.minItems) invalid(path, 'out_of_range', `at least ${opts.minItems} entries`);
      if (opts.maxItems !== undefined && raw.length > opts.maxItems) invalid(path, 'out_of_range', `at most ${opts.maxItems} entries`);
      return raw.map((v, i) => item.parse(v, at(path, i)));
    },
  };
}

function optional<A>(shape: Shape<A>): OptionalShape<A> {
  return {
    jsonSchema: shape.jsonSchema,
    optional: true,
    parse(raw, path) {
      return raw === undefined ? undefined : shape.parse(raw, path);
    },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function object<F extends Record<string, Shape<any>>>(fields: F, opts: Common = {}): Shape<ObjectOf<F>> {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [k, s] of Object.entries(fields)) {
    properties[k] = s.jsonSchema;
    if (!s.optional) required.push(k);
  }
  const jsonSchema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) jsonSchema.required = required;
  if (opts.description) jsonSchema.description = opts.description;
  return {
    jsonSchema,
    parse(raw, path) {
      if (!isPlainObject(raw)) invalid(path, 'invalid_type', `expected an object, got ${typeName(raw)}`);
      for (const k of Object.keys(raw)) {
        if (!Object.prototype.hasOwnProperty.call(fields, k)) {
          invalid(at(path, k), 'unknown_field', `unknown field (known: ${Object.keys(fields).join(', ') || 'none'})`);
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k, s] of Object.entries(fields)) {
        const v = raw[k];
        if (v === undefined) {
          if (!s.optional) invalid(at(path, k), 'missing_field', 'is required');
          continue;
        }
        out[k] = s.parse(v, at(path, k));
      }
      return out as ObjectOf<F>;
    },
  };
}

/** A map with free keys, all values of one shape (the registry's `targets`). */
function record<A>(value: Shape<A>, opts: Common & { keyPattern?: string; keyHint?: string } = {}): Shape<Record<string, A>> {
  const re = opts.keyPattern ? new RegExp(opts.keyPattern) : null;
  const jsonSchema: JsonSchema = { type: 'object', additionalProperties: value.jsonSchema };
  if (opts.keyPattern) jsonSchema.propertyNames = { pattern: opts.keyPattern };
  if (opts.description) jsonSchema.description = opts.description;
  return {
    jsonSchema,
    parse(raw, path) {
      if (!isPlainObject(raw)) invalid(path, 'invalid_type', `expected an object, got ${typeName(raw)}`);
      const out: Record<string, A> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (re && !re.test(k)) invalid(at(path, k), 'invalid_value', `name ${JSON.stringify(k)} must match ${opts.keyPattern}${opts.keyHint ? ` (${opts.keyHint})` : ''}`);
        out[k] = value.parse(v, at(path, k));
      }
      return out;
    },
  };
}

/** The first alternative that parses wins. */
function oneOf<S extends Shape<any>[]>(...shapes: S): Shape<Infer<S[number]>> {
  return {
    jsonSchema: { anyOf: shapes.map((s) => s.jsonSchema) },
    parse(raw, path) {
      const messages: string[] = [];
      for (const s of shapes) {
        try {
          return s.parse(raw, path);
        } catch (e) {
          messages.push(e instanceof Error ? e.message : String(e));
        }
      }
      return invalid(path, 'invalid_value', `matches none of the accepted forms (${messages.join('; ')})`);
    },
  };
}

/** Any JSON value; a later stage validates it (a backend block, parsed by its plugin). */
function unknown(opts: Common = {}): Shape<unknown> {
  const jsonSchema: JsonSchema = {};
  if (opts.description) jsonSchema.description = opts.description;
  return { jsonSchema, parse: (raw) => raw };
}

/** Adds a description to a shape's schema. */
function describe<A, S extends Shape<A>>(shape: S, description: string): S {
  return { ...shape, jsonSchema: { ...shape.jsonSchema, description } };
}

export const f = { string, int: (o: Common & { min?: number; max?: number } = {}) => numeric(true, o), number: (o: Common & { min?: number; max?: number } = {}) => numeric(false, o), boolean, literal, array, optional, object, record, oneOf, unknown, describe };
