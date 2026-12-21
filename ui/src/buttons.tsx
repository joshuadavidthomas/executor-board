import type { ComponentType, CSSProperties, ReactNode, SVGProps } from "react";
import { cx } from "./cx.ts";

/** Grows a small control's hit area to 48px on touch screens, without changing its look. */
export function TouchTarget() {
  return <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />;
}

const BUTTON_KINDS = {
  primary:
    "bg-zinc-950 text-white hover:bg-zinc-800 disabled:hover:bg-zinc-950 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-200 dark:disabled:hover:bg-white",
  secondary:
    "bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/10 hover:bg-zinc-50 dark:bg-white/5 dark:text-white dark:shadow-none dark:ring-white/10 dark:hover:bg-white/10",
  ghost: "text-zinc-600 hover:bg-zinc-950/5 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-white",
  danger: "text-rose-700 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-400/10",
  "danger-primary": "bg-rose-600 text-white hover:bg-rose-500 dark:bg-rose-500 dark:hover:bg-rose-400",
};

export type ButtonKind = keyof typeof BUTTON_KINDS;

/** The regular button's look, for a link that acts as one (a download). */
export const buttonClass = (kind: ButtonKind = "secondary", className?: string) =>
  cx(
    "relative inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm/5 font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:cursor-default disabled:opacity-50",
    BUTTON_KINDS[kind],
    className,
  );

/** The regular button: 36px tall, with a 48px touch target on coarse pointers. */
export function Button({
  children,
  onClick,
  kind = "secondary",
  disabled,
  busy,
  type = "button",
  title,
  opens,
  className,
  ...aria
}: {
  children: ReactNode;
  onClick?: () => void;
  /** The id of a dialog this button opens, as an invoker command. */
  opens?: string | undefined;
  kind?: ButtonKind;
  disabled?: boolean | undefined;
  /** Pending: disabled, and announced as busy. */
  busy?: boolean | undefined;
  type?: "button" | "submit";
  title?: string | undefined;
  className?: string | undefined;
  "aria-describedby"?: string | undefined;
  "aria-expanded"?: boolean | undefined;
  "aria-pressed"?: boolean | undefined;
}) {
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      {...(opens ? { command: "show-modal" as const, commandfor: opens } : {})}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...aria}
      className={buttonClass(kind, className)}
    >
      <TouchTarget />
      {children}
    </button>
  );
}

/**
 * The small square icon button: 28px, with a 48px touch target on coarse
 * pointers. It runs `onClick`, or opens the `popover` right after it (spread
 * `useAnchored().trigger`), and stays lit while that's open.
 */
export function IconButton({
  icon: Icon,
  label,
  onClick,
  popoverTarget,
  style,
  className,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  label: string;
  onClick?: (() => void) | undefined;
  popoverTarget?: string | undefined;
  style?: CSSProperties | undefined;
  className?: string | undefined;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      popoverTarget={popoverTarget}
      style={style}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      className={cx(
        "relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 has-[+:popover-open]:bg-zinc-950/5 dark:hover:bg-white/10 dark:has-[+:popover-open]:bg-white/10 [&_svg]:fill-zinc-400 hover:[&_svg]:fill-zinc-700 dark:[&_svg]:fill-zinc-500 dark:hover:[&_svg]:fill-zinc-200",
        className,
      )}
    >
      <TouchTarget />
      <Icon className="size-4 shrink-0" />
    </button>
  );
}
