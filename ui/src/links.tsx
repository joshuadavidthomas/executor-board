import { Link } from "@tanstack/react-router";
import { cx } from "./cx.ts";

/**
 * A row's link to a thread: a real <a>, stretched over the row (which must be
 * `relative`), so a click anywhere on the row follows it, and a middle-click,
 * Cmd-click or "Copy link" work as on any link. The router preloads it on
 * hover, touch or focus. What else in the row is interactive (a menu, a link
 * in the text) sits above it by being `relative` too.
 */
export function RowLink({
  thread,
  label,
  className,
}: {
  thread: string;
  label: string;
  /** The focus ring's offset; inside the row by default. */
  className?: string | undefined;
}) {
  return (
    <Link
      to="/t/$id"
      params={{ id: thread }}
      aria-label={label}
      className={cx(
        "absolute inset-0 rounded-[inherit] focus-visible:outline-2 focus-visible:outline-blue-500",
        className ?? "focus-visible:-outline-offset-2",
      )}
    />
  );
}
