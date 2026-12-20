import { useRouter } from "@tanstack/react-router";

/**
 * Handlers for a clickable row that cannot be an <a> (it holds buttons).
 * Like a router <Link preload="intent">, a touch, a resting mouse or focus
 * preloads the target route, and a click navigates.
 */
export function useRowLink(to: string) {
  const router = useRouter();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const preload = () => void router.preloadRoute({ to }).catch(() => undefined);
  const go = () => void router.navigate({ to });
  return {
    onClick: go,
    onKeyDown: (e: { key: string }) => {
      if (e.key === "Enter") go();
    },
    onPointerDown: preload,
    onFocus: preload,
    onPointerEnter: (e: { pointerType: string }) => {
      if (e.pointerType === "mouse") timer = setTimeout(preload, 50);
    },
    onPointerLeave: () => clearTimeout(timer),
  };
}
