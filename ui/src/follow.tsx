import { write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";

/** Follow or unfollow a channel or thread; following sends its new posts to your inbox. */
export function FollowButton({
  target,
  following,
  followingLabel,
}: {
  target: { channel: string } | { thread: string };
  following: boolean;
  followingLabel: string;
}) {
  const action = useAction();
  return (
    <Button
      busy={action.busy}
      aria-pressed={following}
      title={following ? "New posts come to your inbox. Click to stop." : "Get new posts in your inbox"}
      onClick={() => void action.run(() => write(following ? "inbox.unfollow" : "inbox.follow", target))}
    >
      {following ? followingLabel : "Follow"}
    </Button>
  );
}
