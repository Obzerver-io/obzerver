// Form controls in the shadcn/ui style (Radix primitives + react-day-picker), themed for the dashboard.
// Select and Input take the same props as <select> and <input> (value, onChange with e.target.value, <option>
// children), so call sites keep their logic.
import { Children, Fragment, forwardRef, isValidElement, useEffect, useRef, useState, type ChangeEvent, type InputHTMLAttributes, type ReactElement, type ReactNode, type TextareaHTMLAttributes } from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { DayPicker, type DayPickerProps } from 'react-day-picker';
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from 'lucide-react';

const cn = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

// ---------------------------------------------------------------- Select

type Item = { value: string; label: ReactNode; text: string; disabled?: boolean };
type Group = { label?: string; items: Item[] };
const EMPTY = '__obz_empty__'; // Radix items can't have the value ""
const enc = (v: string) => (v === '' ? EMPTY : v);
const dec = (v: string) => (v === EMPTY ? '' : v);
const textOf = (n: ReactNode): string => (n == null || typeof n === 'boolean' ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : isValidElement(n) ? textOf((n.props as { children?: ReactNode }).children) : '');

/** The <option>s and <optgroup>s among the children, through fragments and arrays. */
function groupsOf(children: ReactNode): Group[] {
  const groups: Group[] = [{ items: [] }];
  const walk = (nodes: ReactNode, into: Group) => Children.forEach(nodes, (n) => {
    if (!isValidElement(n)) return;
    const el = n as ReactElement<{ children?: ReactNode; value?: string | number; disabled?: boolean; label?: string }>;
    if (el.type === Fragment) return walk(el.props.children, into);
    if (el.type === 'optgroup') { const g: Group = { label: el.props.label, items: [] }; groups.push(g); return walk(el.props.children, g); }
    if (el.type === 'option') {
      const text = textOf(el.props.children);
      into.items.push({ value: el.props.value != null ? String(el.props.value) : text, label: el.props.children, text, disabled: el.props.disabled });
    }
  });
  walk(children, groups[0]);
  return groups.filter((g) => g.items.length);
}

type SelectProps = {
  value?: string | number;
  onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
  title?: string;
  id?: string;
  'aria-label'?: string;
};

/** A drop-in for <select>: same value/onChange/<option> API, rendered as a shadcn Select. */
export function Select({ value, onChange, children, className, disabled, placeholder = '—', title, id, 'aria-label': ariaLabel }: SelectProps) {
  const groups = groupsOf(children);
  const v = value == null ? '' : String(value);
  const known = groups.some((g) => g.items.some((i) => i.value === v));
  return (
    <SelectPrimitive.Root value={known ? enc(v) : ''} disabled={disabled}
      onValueChange={(x) => { const value = dec(x); onChange?.({ target: { value }, currentTarget: { value } }); }}>
      <SelectPrimitive.Trigger id={id} title={title} aria-label={ariaLabel}
        className={cn('select inline-flex items-center justify-between gap-1.5 text-left cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed data-[placeholder]:text-mute', className)}>
        <span className="truncate min-w-0"><SelectPrimitive.Value placeholder={placeholder} /></span>
        <SelectPrimitive.Icon asChild><ChevronDown size={13} className="shrink-0 text-mute" /></SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content position="popper" sideOffset={4}
          className="z-[200] min-w-[var(--radix-select-trigger-width)] max-h-[min(360px,var(--radix-select-content-available-height))] overflow-hidden rounded-lg border border-line2 shadow-2xl text-[12.5px] text-ink data-[state=open]:animate-[fadeIn_.12s_ease-out]"
          style={{ background: 'rgba(22,22,29,.99)' }}>
          <SelectPrimitive.ScrollUpButton className="flex justify-center py-1 text-mute"><ChevronUp size={13} /></SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport className="p-1">
            {groups.map((g, gi) => (
              <SelectPrimitive.Group key={gi}>
                {g.label && <SelectPrimitive.Label className="px-2 pt-2 pb-1 text-[10.5px] uppercase tracking-wider text-mute">{g.label}</SelectPrimitive.Label>}
                {g.items.map((it) => (
                  <SelectPrimitive.Item key={it.value} value={enc(it.value)} disabled={it.disabled} textValue={it.text}
                    className="relative flex items-center gap-2 rounded-md pl-2 pr-7 py-1.5 cursor-pointer select-none outline-none data-[highlighted]:bg-[#25252f] data-[disabled]:opacity-40 data-[disabled]:cursor-default data-[state=checked]:text-white">
                    <SelectPrimitive.ItemText>{it.label}</SelectPrimitive.ItemText>
                    <SelectPrimitive.ItemIndicator className="absolute right-2 inline-flex text-brand"><Check size={13} /></SelectPrimitive.ItemIndicator>
                  </SelectPrimitive.Item>
                ))}
              </SelectPrimitive.Group>
            ))}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className="flex justify-center py-1 text-mute"><ChevronDown size={13} /></SelectPrimitive.ScrollDownButton>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

// ---------------------------------------------------------------- Input with a clear button

/** Classes that place the field in its container; they go on the wrapper, so the field fills it. */
const OUTER = /^(?:!?(?:w|min-w|max-w|basis|grow|shrink|flex|col-span|row-span|self|justify-self|order|m|mx|my|mt|mb|ml|mr|-m|-mt|-mb|-ml|-mr)(?:-|$))/;
const splitClasses = (className = '') => {
  const outer: string[] = [], inner: string[] = [];
  for (const c of className.split(/\s+/).filter(Boolean)) (OUTER.test(c) ? outer : inner).push(c);
  return { outer, inner };
};

/** Sets a field's value the way typing does, so React's onChange runs with e.target.value === ''. */
function clearNative(el: HTMLInputElement | HTMLTextAreaElement) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, '');
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

type ClearProps = {
  /** Runs after the value is cleared, e.g. to re-run a search that is applied on Enter. */
  onClear?: () => void;
  /** Where the × sits, when something else already uses the right edge (default right-2). */
  clearClassName?: string;
  /** Turn the × off for this field. */
  clearable?: boolean;
};

function useClear<T extends HTMLInputElement | HTMLTextAreaElement>(value: unknown, defaultValue: unknown, ref: React.ForwardedRef<T>) {
  const own = useRef<T | null>(null);
  const controlled = value !== undefined;
  const [len, setLen] = useState(() => String(defaultValue ?? '').length);
  useEffect(() => { if (controlled) setLen(String(value ?? '').length); }, [value, controlled]);
  const setRef = (el: T | null) => { own.current = el; if (typeof ref === 'function') ref(el); else if (ref) ref.current = el; };
  return { own, len, setLen, setRef };
}

const ClearButton = ({ onClick, className }: { onClick: () => void; className?: string }) => (
  <button type="button" tabIndex={-1} aria-label="Clear" title="Clear" onMouseDown={(e) => e.preventDefault()} onClick={onClick}
    className={cn('absolute top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-[18px] h-[18px] rounded-full text-mute hover:text-ink hover:bg-[#2a2a35]', className ?? 'right-2')}>
    <X size={12} />
  </button>
);

const NO_CLEAR = new Set(['checkbox', 'radio', 'range', 'file', 'hidden', 'color', 'submit', 'button', 'reset', 'image']);

/** A drop-in for text-like <input>s, with a × that clears the value whenever there is one. */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & ClearProps>(function Input(
  { className, onClear, clearClassName, clearable = true, onInput, ...props }, ref) {
  const { own, len, setLen, setRef } = useClear<HTMLInputElement>(props.value, props.defaultValue, ref);
  if (NO_CLEAR.has(props.type ?? 'text')) return <input ref={ref} className={className} onInput={onInput} {...props} />;
  const { outer, inner } = splitClasses(className);
  const show = clearable && len > 0 && !props.disabled && !props.readOnly;
  const hasPr = inner.some((c) => /^!?pr-/.test(c));
  const fills = outer.some((c) => /^!?(?:w-|flex|grow|basis|col-span)/.test(c));
  return (
    <span className={cn('relative', fills ? 'block' : 'inline-block', ...outer)}>
      <input ref={setRef} className={cn(...inner, 'w-full', !hasPr && 'pr-7')} {...props}
        onInput={(e) => { setLen(e.currentTarget.value.length); onInput?.(e); }} />
      {show && <ClearButton className={clearClassName} onClick={() => { const el = own.current; if (!el) return; clearNative(el); setLen(0); el.focus(); onClear?.(); }} />}
    </span>
  );
});

/** A <textarea> with the same clear button, top right. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & ClearProps>(function Textarea(
  { className, onClear, clearClassName, clearable = true, onInput, ...props }, ref) {
  const { own, len, setLen, setRef } = useClear<HTMLTextAreaElement>(props.value, props.defaultValue, ref);
  const { outer, inner } = splitClasses(className);
  const show = clearable && len > 0 && !props.disabled && !props.readOnly;
  return (
    <span className={cn('relative block', ...outer)}>
      <textarea ref={setRef} className={cn(...inner, 'w-full', '!pr-8')} {...props}
        onInput={(e) => { setLen(e.currentTarget.value.length); onInput?.(e); }} />
      {show && <ClearButton className={clearClassName ?? 'right-2 !top-[17px]'} onClick={() => { const el = own.current; if (!el) return; clearNative(el); setLen(0); el.focus(); onClear?.(); }} />}
    </span>
  );
});

export type InputChange = ChangeEvent<HTMLInputElement>;

// ---------------------------------------------------------------- Combobox

export type ComboOption = { value: string; label?: string | null };

/**
 * A text input with suggestions: type anything, or pick from the list (filtered by what's typed; arrows and
 * Enter work). The value is always the input's text, so a value that isn't listed is still allowed.
 */
export function Combobox({ value, onChange, options, placeholder, className, loading, empty = 'No matches. The typed value is used as is.' }: {
  value: string; onChange: (v: string) => void; options: ComboOption[]; placeholder?: string; className?: string; loading?: boolean; empty?: string;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false);
  const [hi, setHi] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const q = value.trim().toLowerCase();
  const shown = typed && q ? options.filter((o) => o.value.toLowerCase().includes(q) || (o.label ?? '').toLowerCase().includes(q)) : options;
  useEffect(() => { setHi(0); }, [value, open]);
  useEffect(() => { listRef.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' }); }, [hi]);
  const pick = (v: string) => { onChange(v); setOpen(false); setTyped(false); };
  return (
    <PopoverPrimitive.Root open={open && (shown.length > 0 || !!loading || (typed && !!q))} onOpenChange={setOpen}>
      <PopoverPrimitive.Anchor asChild>
        <span className={cn('relative block', className)}>
          <Input className="input mono w-full !pr-12" value={value} placeholder={placeholder} autoComplete="off" spellCheck={false}
            role="combobox" aria-expanded={open} aria-autocomplete="list"
            onChange={(e) => { onChange(e.target.value); setTyped(true); setOpen(true); }}
            onFocus={() => { setTyped(false); setOpen(true); }} onClick={() => setOpen(true)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, shown.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
              else if (e.key === 'Enter' && open && shown[hi]) { e.preventDefault(); pick(shown[hi].value); }
              else if (e.key === 'Escape') setOpen(false);
            }}
            clearClassName="right-7" />
          <button type="button" tabIndex={-1} aria-label="Show models" onMouseDown={(e) => e.preventDefault()} onClick={() => { setTyped(false); setOpen((o) => !o); }}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-mute hover:text-ink"><ChevronDown size={14} /></button>
        </span>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content align="start" sideOffset={4} onOpenAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => { if ((e.target as HTMLElement).closest?.('[role=combobox]')) e.preventDefault(); }}
          className="z-[200] rounded-lg border border-line2 shadow-2xl p-1 outline-none text-ink w-[var(--radix-popover-trigger-width)] min-w-[var(--radix-popper-anchor-width)]"
          style={{ background: 'rgba(22,22,29,.99)' }}>
          <div ref={listRef} role="listbox" className="max-h-64 overflow-y-auto">
            {loading && !shown.length && <div className="px-2.5 py-2 text-[12px] text-mute">Loading models…</div>}
            {!loading && !shown.length && <div className="px-2.5 py-2 text-[12px] text-mute">{empty}</div>}
            {shown.map((o, i) => (
              <div key={o.value} data-i={i} role="option" aria-selected={o.value === value}
                onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setHi(i)} onClick={() => pick(o.value)}
                className={cn('flex items-center gap-2 rounded-md px-2.5 py-1.5 cursor-pointer text-[12.5px]', i === hi && 'bg-[#24242e]')}>
                <span className="w-3.5 shrink-0">{o.value === value && <Check size={13} />}</span>
                <span className="mono truncate">{o.value}</span>
                {o.label && o.label !== o.value && <span className="text-mute truncate ml-auto pl-3 text-[11.5px]">{o.label}</span>}
              </div>
            ))}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// ---------------------------------------------------------------- Popover, Calendar, date pickers

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export function PopoverContent({ className, children, align = 'start', ...props }: PopoverPrimitive.PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content align={align} sideOffset={4} {...props}
        className={cn('z-[200] rounded-lg border border-line2 shadow-2xl p-3 outline-none text-ink', className)} style={{ background: 'rgba(22,22,29,.99)' }}>
        {children}
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  );
}

/** shadcn's Calendar: react-day-picker with the dashboard's colors. */
export function Calendar({ classNames, ...props }: DayPickerProps) {
  return (
    <DayPicker showOutsideDays {...props as object}
      className="text-[12.5px] select-none"
      classNames={{
        months: 'relative flex flex-col gap-3',
        month: 'flex flex-col gap-2',
        month_caption: 'flex items-center justify-center h-7 font-medium',
        caption_label: 'text-[13px]',
        nav: 'absolute inset-x-0 top-0 flex items-center justify-between z-10',
        button_previous: 'inline-flex items-center justify-center w-7 h-7 rounded-md text-ink2 hover:bg-[#25252f] hover:text-ink disabled:opacity-30',
        button_next: 'inline-flex items-center justify-center w-7 h-7 rounded-md text-ink2 hover:bg-[#25252f] hover:text-ink disabled:opacity-30',
        month_grid: 'border-collapse',
        weekdays: 'flex',
        weekday: 'w-8 text-[11px] font-normal text-mute',
        week: 'flex mt-1',
        day: 'w-8 h-8 p-0 text-center',
        day_button: 'w-8 h-8 rounded-md hover:bg-[#25252f] outline-none focus-visible:ring-2 focus-visible:ring-brand/50 cursor-pointer disabled:cursor-default disabled:hover:bg-transparent',
        selected: '[&>button]:!bg-brand [&>button]:!text-white [&>button]:font-medium',
        today: '[&>button]:text-brand [&>button]:font-semibold',
        outside: 'text-mute/60',
        disabled: 'text-mute/40',
        hidden: 'invisible',
        ...classNames,
      }}
      components={{ Chevron: ({ orientation }) => (orientation === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />) }}
    />
  );
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = (s: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : undefined; };
const fmtDate = (d: Date) => d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

const pickerTrigger = 'input inline-flex items-center gap-2 text-left cursor-pointer w-full';

/** A date field: "YYYY-MM-DD" in, "YYYY-MM-DD" (or "" when cleared) out. */
export function DatePicker({ value, onChange, placeholder = 'Pick a date', className, disabled }: { value: string; onChange: (v: string) => void; placeholder?: string; className?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const d = parseYmd(value);
  return (
    <span className={cn('relative inline-block', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild disabled={disabled}>
          <button type="button" className={cn(pickerTrigger, 'pr-7', !d && 'text-mute')}>
            <CalendarDays size={13} className="shrink-0 text-mute" />{d ? fmtDate(d) : placeholder}
          </button>
        </PopoverTrigger>
        <PopoverContent className="p-2">
          <Calendar mode="single" selected={d} defaultMonth={d} onSelect={(x: Date | undefined) => { onChange(x ? ymd(x) : ''); setOpen(false); }} autoFocus />
        </PopoverContent>
      </Popover>
      {d && !disabled && <ClearButton onClick={() => onChange('')} />}
    </span>
  );
}

/** A date and time field: "YYYY-MM-DDTHH:mm" in local time in and out, like <input type="datetime-local">. */
export function DateTimePicker({ value, onChange, max, id, className }: { value: string; onChange: (v: string) => void; max?: string; id?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const d = parseYmd(value);
  const hm = /T(\d{2}:\d{2})/.exec(value)?.[1] ?? '00:00';
  const maxDay = max ? parseYmd(max) : undefined;
  return (
    <span className={cn('relative inline-block', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button id={id} type="button" className={cn(pickerTrigger, 'h-8 mono text-[12px] pr-7', !d && 'text-mute')}>
            <CalendarDays size={13} className="shrink-0 text-mute" />{d ? `${fmtDate(d)} · ${hm}` : 'Pick a date and time'}
          </button>
        </PopoverTrigger>
        <PopoverContent className="p-2 flex flex-col gap-2">
          <Calendar mode="single" selected={d} defaultMonth={d} disabled={maxDay ? { after: maxDay } : undefined}
            onSelect={(x: Date | undefined) => x && onChange(`${ymd(x)}T${hm}`)} autoFocus />
          <div className="flex items-center gap-2 px-1 pb-1 text-[12px]">
            <span className="text-mute">Time</span>
            <input type="time" className="input h-7 mono text-[12px] flex-1 [color-scheme:dark]" value={hm}
              onChange={(e) => e.target.value && onChange(`${d ? ymd(d) : ymd(new Date())}T${e.target.value}`)} />
            <button type="button" className="btn btn-primary h-7" onClick={() => setOpen(false)}>Done</button>
          </div>
        </PopoverContent>
      </Popover>
      {d && <ClearButton onClick={() => onChange('')} />}
    </span>
  );
}
