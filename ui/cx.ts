/** Join class names, skipping falsy ones: `cx("p-2", busy && "opacity-50", className)`. */
export const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");
