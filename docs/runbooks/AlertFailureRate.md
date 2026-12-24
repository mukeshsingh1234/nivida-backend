# AlertFailureRate

More than 10% of the alerts to users failed in the last hour.

Check first:

1. **The error:** `last_error` in `notifications`, or Failed jobs in the admin pages for `match.found`.
2. **The mail server:** its status page, our login to it and its sending limits. Login emails use the same server, so users may not be able to sign in.
3. **Replay** the dead jobs after the fix. An alert that was sent is not sent again.
