import { m, mutate, schemas, useAction } from "./api.js";
import { Button } from "./buttons.js";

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
      onClick={() => void action.run(() => mutate(following ? m.unfollow : m.follow, target, schemas.followed))}
    >
      {following ? followingLabel : "Follow"}
    </Button>
  );
}
