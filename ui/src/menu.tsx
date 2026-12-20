import { EllipsisHorizontalIcon } from "@heroicons/react/16/solid";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { IconButton } from "./buttons.tsx";
import { cx } from "./cx.ts";

export type MenuItem = { label: string; onSelect: () => void; danger?: boolean | undefined };

/** An ellipsis button with a small popover menu; arrow keys move between items. */
export function Menu({ label, items, className }: { label: string; items: MenuItem[]; className?: string | undefined }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const entries = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  useEffect(() => {
    if (!open) return;
    entries()[0]?.focus();
    const close = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (!open) return;
    const list = entries();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      setOpen(false);
      ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };
  return (
    <div ref={ref} className={cx("relative", className)} onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
      <IconButton icon={EllipsisHorizontalIcon} label={label} expanded={open} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute top-full right-0 z-20 mt-1 grid min-w-48 rounded-xl bg-white p-1 shadow-lg ring-1 ring-zinc-950/10 dark:bg-zinc-800 dark:shadow-none dark:ring-white/10"
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className={cx(
                "rounded-lg px-3 py-2.5 text-left text-base/6 focus:outline-none sm:text-sm/6 sm:pointer-fine:py-1.5",
                item.danger
                  ? "text-rose-700 hover:bg-rose-50 focus:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-400/10 dark:focus:bg-rose-400/10"
                  : "text-zinc-950 hover:bg-zinc-950/5 focus:bg-zinc-950/5 dark:text-white dark:hover:bg-white/10 dark:focus:bg-white/10",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
