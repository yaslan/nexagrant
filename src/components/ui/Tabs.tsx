'use client';

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { focusRing } from '@/components/expert-prereg/styles';

interface TabItem {
  id: string;
  label: string;
  content: ReactNode;
}

/**
 * `fit` (NG-405, option A): on a narrow container every tab gets an equal column and a long label
 * wraps to two lines, so all of them stay visible without scrolling; below 277 px (a 360 px phone
 * leaves a 278 px strip after the 16 px gutter and the card padding) the strip turns into a 2x2
 * grid. From a 40rem container up it looks like the default strip.
 */
const fitListClass =
  'grid grid-cols-4 border-b border-border @max-[277px]:grid-cols-2 @min-[40rem]:flex @min-[40rem]:flex-wrap @min-[40rem]:gap-2';
const fitTabClass =
  'min-h-14 px-0 py-1.5 text-center text-[13px]/[1.25] text-balance @max-[277px]:min-h-12 @min-[40rem]:min-h-11 @min-[40rem]:px-4 @min-[40rem]:py-0 @min-[40rem]:text-sm';
const fitSelectedClass = 'bg-accent-light @min-[40rem]:bg-transparent';
const fitIdleClass = 'hover:bg-surface-hover @min-[40rem]:hover:bg-transparent';

/** The WAI-ARIA tabs pattern: one tab stop, arrow keys wrap, Home and End jump, focus activates. */
export function Tabs({ label, items, fit = false }: { label: string; items: TabItem[]; fit?: boolean }) {
  const baseId = useId();
  const [activeId, setActiveId] = useState(items[0]?.id);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const activeIndex = items.findIndex((item) => item.id === activeId);
  const active = items[activeIndex];

  function onKeyDown(event: KeyboardEvent) {
    const last = items.length - 1;
    const targets: Record<string, number> = {
      ArrowRight: activeIndex === last ? 0 : activeIndex + 1,
      ArrowLeft: activeIndex === 0 ? last : activeIndex - 1,
      Home: 0,
      End: last,
    };
    const next = items[targets[event.key] ?? -1];
    if (!next) return;
    event.preventDefault();
    setActiveId(next.id);
    refs.current.get(next.id)?.focus();
  }

  return (
    <div className={fit ? '@container' : undefined}>
      <div
        role="tablist"
        aria-label={label}
        onKeyDown={onKeyDown}
        className={fit ? fitListClass : 'flex flex-wrap gap-2 border-b border-border'}
      >
        {items.map((item) => {
          const selected = item.id === activeId;
          return (
            <button
              key={item.id}
              ref={(node) => {
                if (node) refs.current.set(item.id, node);
                else refs.current.delete(item.id);
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${item.id}`}
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveId(item.id)}
              className={
                fit
                  ? `${fitTabClass} cursor-pointer border-b-2 transition-colors ${selected ? `border-accent-ink font-semibold text-accent-ink ${fitSelectedClass}` : `border-transparent font-medium text-muted hover:text-ink ${fitIdleClass}`} ${focusRing}`
                  : `min-h-11 cursor-pointer border-b-2 px-4 text-sm transition-colors ${selected ? 'border-accent-ink font-semibold text-accent-ink' : 'border-transparent font-medium text-muted hover:text-ink'} ${focusRing}`
              }
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {active && (
        <div
          role="tabpanel"
          id={`${baseId}-panel-${active.id}`}
          aria-labelledby={`${baseId}-tab-${active.id}`}
          tabIndex={0}
          className={`pt-4 text-sm text-ink ${focusRing}`}
        >
          {active.content}
        </div>
      )}
    </div>
  );
}
