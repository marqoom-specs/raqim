// The small pieces every screen is built from.
import { Check, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { type ButtonHTMLAttributes, type ReactNode, useId } from 'react';
import type { CheckedField, FieldId, NameField } from '../standard/file-name';
import { useI18n } from './i18n';

export function Button({
  kind = 'plain',
  size,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'plain' | 'primary' | 'quiet'; size?: 'small' }) {
  return (
    <button type="button" className="button" data-kind={kind} data-size={size} {...rest}>
      {children}
    </button>
  );
}

interface ToggleOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
}

/** The docs' pill toggle: a few choices, one chosen, a thumb that travels between them. */
export function Toggle<T extends string>({
  options,
  value,
  onChange,
  label,
  size,
  direction,
}: {
  options: readonly ToggleOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  label: string;
  size?: 'field';
  /** Set when the options keep one order in both languages, like EN and ع. */
  direction?: 'ltr';
}) {
  const { language } = useI18n();
  const index = options.findIndex((option) => option.value === value);
  const rtl = direction !== 'ltr' && language === 'ar';
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings a legend and a box of its own; this is a row of buttons with a name
    <div className="toggle" role="group" aria-label={label} data-size={size} dir={direction}>
      {index >= 0 && (
        <span
          className="toggle-thumb"
          aria-hidden
          style={{
            width: `calc((100% - 0.25rem) / ${options.length})`,
            transform: `translateX(${(rtl ? -1 : 1) * index * 100}%)`,
          }}
        />
      )}
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          aria-label={option.title}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  children,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" aria-checked={checked} checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="switch-track" aria-hidden />
      <span>
        {children}
        {hint && <span className="hint block">{hint}</span>}
      </span>
    </label>
  );
}

/** A labelled field. `children` gets the id the label points at. */
export function Field({
  label,
  hint,
  span,
  children,
}: {
  label: string;
  hint?: ReactNode;
  span?: 'all' | 'two' | undefined;
  children: (ids: { id: string; describedBy: string | undefined }) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="field" data-span={span}>
      <label htmlFor={id}>{label}</label>
      {children({ id, describedBy: hint ? hintId : undefined })}
      {hint && (
        <p className="hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}

export type Level = 'ok' | 'warning' | 'error' | 'info' | 'plain';

export function Tag({ level = 'plain', children, title }: { level?: Level; children: ReactNode; title?: string | undefined }) {
  return (
    <span className="tag" data-level={level} title={title}>
      {level === 'ok' && <Check size={12} aria-hidden />}
      {children}
    </span>
  );
}

/** `done` is for work that finished; `gold` points something out; `stop` is for what went wrong. */
export function Notice({ tone, children }: { tone?: 'gold' | 'stop' | 'done'; children: ReactNode }) {
  const Icon = tone === 'stop' ? TriangleAlert : tone === 'done' ? CircleCheck : Info;
  return (
    <p
      className="notice"
      data-tone={tone === 'done' ? 'gold' : tone}
      role={tone === 'stop' ? 'alert' : tone === 'done' ? 'status' : undefined}
    >
      <Icon size={16} aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/**
 * A file name as plain text that breaks between its fields, never inside one.
 * A name with no `_` in it breaks wherever it has to.
 */
export function NameText({ name }: { name: string }) {
  const fields = name.split('_');
  if (fields.length === 1)
    return (
      <span className="code name-text" data-loose>
        {name}
      </span>
    );
  return (
    <span className="code name-text">
      {fields.map((field, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the fields of one name can repeat, and their order is the name
        <span key={`${index}:${field}`}>
          {field}
          {index < fields.length - 1 && '_'}
        </span>
      ))}
    </span>
  );
}

/** One field of a name as it is drawn: known, not known yet, pointed at, or wrong. */
export type FieldState = 'known' | 'empty' | 'active' | 'wrong';

export interface DrawnField extends NameField {
  state: FieldState;
}

/** The fields that stay on one line together: the producer with its year sits in one field already; the extension follows the surah. */
function groups(fields: readonly DrawnField[]): DrawnField[][] {
  const out: DrawnField[][] = [];
  for (const field of fields) {
    const last = out.at(-1);
    if (field.id === 'extension' && last) last.push(field);
    else out.push([field]);
  }
  return out;
}

/**
 * A file name drawn field by field, as the standard's own figure draws it. It
 * reads left to right in both languages, like the name itself.
 */
export function FileName({
  fields,
  size,
  lay = false,
  onPoint,
  label,
}: {
  fields: readonly DrawnField[];
  size?: 'large' | 'small';
  /** Lays the fields down one after another, once. */
  lay?: boolean;
  /** Called with the field under the pointer or the keyboard focus. */
  onPoint?: (id: FieldId) => void;
  label?: string;
}) {
  const drawn = groups(fields);
  return (
    <p className="fname" data-size={size} data-lay={lay} dir="ltr">
      {/* A screen reader is given the name whole; the fields are for the eye. */}
      {label && <span className="sr-only">{label}</span>}
      {drawn.map((group, index) => (
        <span key={group.map((field) => field.id).join('+')} style={{ '--at': index }} aria-hidden={label ? true : undefined}>
          {group.map((field) =>
            onPoint ? (
              <button
                key={field.id}
                type="button"
                className="fname-field"
                onPointerEnter={() => onPoint(field.id)}
                onFocus={() => onPoint(field.id)}
                onClick={() => onPoint(field.id)}
              >
                <code data-state={field.state}>{field.text}</code>
              </button>
            ) : (
              <code key={field.id} data-state={field.state}>
                {field.text}
              </code>
            ),
          )}
          {index < drawn.length - 1 && <i>_</i>}
        </span>
      ))}
    </p>
  );
}

export const drawChecked = (fields: readonly CheckedField[]): DrawnField[] =>
  fields.map((field) => ({ ...field, state: field.ok ? 'known' : 'wrong' }));
