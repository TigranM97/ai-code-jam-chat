import type { ReactNode } from 'react';
import type { z } from 'zod';
import { ApiRequestError } from './api';

export type Fields = Record<string, string>;

/** Client-side check with a shared schema; returns per-field messages or null. */
export function validate(schema: z.ZodType, values: unknown): Fields | null {
  const result = schema.safeParse(values);
  if (result.success) return null;
  const fields: Fields = {};
  for (const issue of result.error.issues) fields[issue.path.join('.') || '_'] ??= issue.message;
  return fields;
}

/** Splits an API error into a form-level message and per-field messages. */
export function errorsFrom(err: unknown): { form?: string; fields: Fields } {
  if (err instanceof ApiRequestError) {
    return err.body.fields ? { fields: err.body.fields } : { form: err.body.error, fields: {} };
  }
  return err ? { form: 'Something went wrong. Try again.', fields: {} } : { fields: {} };
}

export function Field(props: {
  label: string;
  name: string;
  type?: string;
  autoComplete?: string;
  error?: string;
  defaultValue?: string;
  multiline?: boolean;
  maxLength?: number;
  onChange?: (value: string) => void;
  /** Extra content under the input, e.g. hints; referenced by aria-describedby. */
  hint?: ReactNode;
}) {
  const id = `f-${props.name}`;
  const describedBy = [props.hint ? `${id}-hint` : '', props.error ? `${id}-err` : '']
    .filter(Boolean)
    .join(' ');
  const common = {
    id,
    name: props.name,
    defaultValue: props.defaultValue,
    maxLength: props.maxLength,
    'aria-invalid': props.error ? true : undefined,
    'aria-describedby': describedBy || undefined,
  };
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      {props.multiline ? (
        <textarea
          {...common}
          rows={3}
          onChange={props.onChange ? (e) => props.onChange?.(e.target.value) : undefined}
        />
      ) : (
        <input
          {...common}
          type={props.type ?? 'text'}
          autoComplete={props.autoComplete}
          onChange={props.onChange ? (e) => props.onChange?.(e.target.value) : undefined}
        />
      )}
      {props.hint && <div id={`${id}-hint`}>{props.hint}</div>}
      {props.error && (
        <div id={`${id}-err`} className="field-error">
          {props.error}
        </div>
      )}
    </div>
  );
}
