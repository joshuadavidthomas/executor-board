import { EllipsisHorizontalIcon } from "@heroicons/react/16/solid";
import { Link, type LinkOptions } from "@tanstack/react-router";
import type { KeyboardEvent } from "react";
import { TouchTarget } from "./buttons.tsx";
import { cx } from "./cx.ts";
import { ANCHORED, useAnchored } from "./popover.ts";

/** A menu item goes somewhere (`link`, a real link), opens the dialog with the id `opens`, or runs `onSelect`. */
export type MenuItem = { label: string; danger?: boolean | undefined } & (
  | { link: LinkOptions; opens?: never; onSelect?: never }
  | { opens: string; link?: never; onSelect?: never }
  | { onSelect: () => void; link?: never; opens?: never }
);

const items = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")];

/**
 * An ellipsis button with a small menu. The menu is a `popover`, so the
 * browser puts it in the top layer and closes it on Escape or a click
 * outside, returning focus to the button; CSS anchor positioning places it
 * under the button, flipping above near the bottom of the screen. Opening it
 * focuses the first item, and arrow keys move between items.
 */
export function Menu({ label, items: entries, className }: { label: string; items: MenuItem[]; className?: string | undefined }) {
  const { id, trigger, panel } = useAnchored();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const list = items(e.currentTarget);
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (e.key === "Tab") {
      e.currentTarget.hidePopover();
    }
  };
  return (
    // Rows the menu sits in may be links or clickable; its clicks stay here.
    <div className={className} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        {...trigger}
        aria-label={label}
        title={label}
        className="relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 has-[+:popover-open]:bg-zinc-950/5 dark:hover:bg-white/10 dark:has-[+:popover-open]:bg-white/10 [&_svg]:fill-zinc-400 hover:[&_svg]:fill-zinc-700 dark:[&_svg]:fill-zinc-500 dark:hover:[&_svg]:fill-zinc-200"
      >
        <TouchTarget />
        <EllipsisHorizontalIcon className="size-4 shrink-0" />
      </button>
      <div
        {...panel}
        role="menu"
        aria-label={label}
        onToggle={(e) => e.newState === "open" && items(e.currentTarget)[0]?.focus()}
        onKeyDown={onKeyDown}
        className={cx(ANCHORED, "min-w-48 rounded-xl bg-white p-1 shadow-lg ring-1 ring-zinc-950/10 open:grid dark:bg-zinc-800 dark:shadow-none dark:ring-white/10")}
      >
        {entries.map((item) => {
          const className = cx(
            "rounded-lg px-3 py-2.5 text-left text-base/6 focus:outline-none sm:text-sm/6 sm:pointer-fine:py-1.5",
            item.danger
              ? "text-rose-700 hover:bg-rose-50 focus:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-400/10 dark:focus:bg-rose-400/10"
              : "text-zinc-950 hover:bg-zinc-950/5 focus:bg-zinc-950/5 dark:text-white dark:hover:bg-white/10 dark:focus:bg-white/10",
          );
          return item.link ? (
            <Link key={item.label} {...item.link} role="menuitem" className={className} onClick={(e) => e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()}>
              {item.label}
            </Link>
          ) : (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              // Showing a modal closes the menu; anything else closes it here.
              {...(item.opens
                ? { command: "show-modal" as const, commandfor: item.opens }
                : { popoverTarget: id, popoverTargetAction: "hide" as const, onClick: item.onSelect })}
              className={className}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
