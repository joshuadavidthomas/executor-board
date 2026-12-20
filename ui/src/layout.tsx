import { ExclamationTriangleIcon, InformationCircleIcon, ShieldExclamationIcon, XMarkIcon } from "@heroicons/react/16/solid";
import type { ReactNode } from "react";
import { dismissToast, useToasts } from "./toasts.ts";
import { TouchTarget } from "./buttons.tsx";
import { cx } from "./cx.ts";

/** Page title bar. Below `lg` it sits under the app's mobile top bar. */
export function PageHeader({
  title,
  titleText,
  subtitle,
  actions,
  below,
}: {
  title: ReactNode;
  /** The full title, as a tooltip, when `title` may be cut short. */
  titleText?: string | undefined;
  subtitle?: ReactNode;
  actions?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <header className="sticky top-14 z-10 border-b border-zinc-950/5 bg-white/90 px-4 backdrop-blur-sm sm:px-6 lg:top-0 lg:px-8 dark:border-white/10 dark:bg-zinc-950/90">
      <div className="flex min-h-16 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
        <div className="min-w-0 flex-1 basis-56">
          <h1 className="truncate text-lg font-semibold text-zinc-950 dark:text-white" title={titleText}>
            {title}
          </h1>
          {subtitle && <div className="mt-0.5 text-sm/5 text-zinc-500 dark:text-zinc-400">{subtitle}</div>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {below && <div className="pb-3">{below}</div>}
    </header>
  );
}

/** Pieces of a subtitle, such as `Private` `3 threads` `Synced with acme/web`, spaced instead of dotted. */
export function Meta({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return <div className={cx("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1", className)}>{children}</div>;
}

/** A titled part of a page, such as a settings group. */
export function Section({ id, title, description, children }: { id: string; title: string; description: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid grid-cols-1 gap-4">
      <div>
        <h2 id={id} className="text-base/7 font-semibold text-zinc-950 sm:text-sm/6 dark:text-white">
          {title}
        </h2>
        <p className="text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400">{description}</p>
      </div>
      {children}
    </section>
  );
}

/** The single content column used by list and thread pages. */
export function Column({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return <div className={cx("mx-auto w-full max-w-3xl px-4 pt-4 pb-24 sm:px-6 lg:px-8", className)}>{children}</div>;
}

export function Empty({ title, children, action, className }: { title: string; children?: ReactNode; action?: ReactNode; className?: string | undefined }) {
  return (
    <div className={cx("px-6 py-16 text-center sm:py-20", className)}>
      <h2 className="text-base font-medium text-balance text-zinc-950 dark:text-white">{title}</h2>
      {children && <p className="mx-auto mt-1 max-w-[48ch] text-base/7 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400">{children}</p>}
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

/** Placeholder rows shaped like the list that is loading. */
export function Loading({ rows = 4, className }: { rows?: number | undefined; className?: string | undefined }) {
  return (
    <div className={cx("divide-y divide-zinc-950/5 dark:divide-white/5", className)} role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex animate-pulse gap-3 py-4">
          <span className="size-8 shrink-0 rounded-full bg-zinc-950/5 dark:bg-white/10" />
          <div className="grid flex-1 gap-2 pt-1">
            <span className="h-3 w-1/3 rounded-sm bg-zinc-950/5 dark:bg-white/10" />
            <span className="h-3 w-3/4 rounded-sm bg-zinc-950/5 dark:bg-white/10" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ErrorLine({ error, className }: { error: string | undefined; className?: string | undefined }) {
  if (!error) return null;
  return (
    <p
      className={cx("mt-4 rounded-lg bg-rose-50 px-3 py-2 text-base/6 text-rose-800 sm:text-sm/6 dark:bg-rose-400/10 dark:text-rose-300", className)}
      role="alert"
    >
      {error}
    </p>
  );
}

const NOTICE_TONES = {
  info: { icon: InformationCircleIcon, box: "bg-sky-50 text-sky-900 dark:bg-sky-400/10 dark:text-sky-200", fill: "fill-sky-500 dark:fill-sky-400" },
  warning: {
    icon: ExclamationTriangleIcon,
    box: "bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-200",
    fill: "fill-amber-500 dark:fill-amber-400",
  },
  danger: { icon: ShieldExclamationIcon, box: "bg-rose-50 text-rose-900 dark:bg-rose-400/10 dark:text-rose-200", fill: "fill-rose-500 dark:fill-rose-400" },
};

/** A short explanation of a state, with what to do about it. */
export function Notice({ tone = "info", children, className }: { tone?: keyof typeof NOTICE_TONES; children: ReactNode; className?: string | undefined }) {
  const { icon: Icon, box, fill } = NOTICE_TONES[tone];
  return (
    <div className={cx("flex gap-2.5 rounded-lg px-3 py-2.5 text-base/6 sm:text-sm/6", box, className)}>
      <Icon className={cx("size-4 h-lh shrink-0", fill)} aria-hidden="true" />
      <div className="min-w-0 text-pretty">{children}</div>
    </div>
  );
}

export function Toasts() {
  const toasts = useToasts();
  return (
    <div
      className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-end gap-2 pb-[env(safe-area-inset-bottom)]"
      role="status"
      aria-live="polite"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl bg-zinc-950 py-3 pr-2 pl-4 text-white shadow-lg sm:w-auto dark:bg-zinc-800 dark:shadow-none dark:ring-1 dark:ring-white/10"
        >
          <p className="min-w-0 flex-1 py-0.5 text-base/6 text-pretty sm:text-sm/6">{t.text}</p>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => dismissToast(t.id)}
            className="relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            <TouchTarget />
            <XMarkIcon className="size-4 fill-zinc-400" />
          </button>
        </div>
      ))}
    </div>
  );
}
