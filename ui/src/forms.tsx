import type { ComponentProps, ReactNode } from "react";
import { cx } from "./cx.ts";

const CONTROL =
  "w-full rounded-lg bg-white px-3 py-2.5 text-base/6 text-zinc-950 shadow-xs ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 disabled:opacity-50 sm:text-sm/6 sm:pointer-fine:py-1.5 dark:bg-white/5 dark:text-white dark:shadow-none dark:ring-white/10 dark:placeholder:text-zinc-500";

export function Input({ className, ...props }: ComponentProps<"input"> & { name: string }) {
  return <input {...props} className={cx(CONTROL, className)} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea"> & { name: string }) {
  return <textarea {...props} className={cx(CONTROL, "min-h-24", className)} />;
}

/** A native select with a chevron that looks the same everywhere. */
export function Select({ className, ...props }: ComponentProps<"select"> & { name: string }) {
  return (
    <span className={cx("inline-grid grid-cols-[1fr_--spacing(8)]", className)}>
      <select {...props} className={cx(CONTROL, "col-span-full row-start-1 appearance-none pr-8 dark:*:bg-zinc-900")} />
      <svg
        viewBox="0 0 8 5"
        width="8"
        height="5"
        fill="none"
        aria-hidden="true"
        className="pointer-events-none col-start-2 row-start-1 place-self-center stroke-zinc-500 dark:stroke-zinc-400"
      >
        <path d="M.5.5 4 4 7.5.5" />
      </svg>
    </span>
  );
}

/** A label above its control, with optional hint text below it. */
export function Field({
  id,
  label,
  optional,
  hint,
  children,
  className,
}: {
  id: string;
  label: ReactNode;
  optional?: boolean | undefined;
  hint?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <div className={cx("grid grid-cols-1 content-start gap-1.5", className)}>
      <label htmlFor={id} className="text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white">
        {label}
        {optional && <span className="font-normal text-zinc-500 dark:text-zinc-400"> (optional)</span>}
      </label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="text-sm/5 text-zinc-500 dark:text-zinc-400">
          {hint}
        </p>
      )}
    </div>
  );
}
