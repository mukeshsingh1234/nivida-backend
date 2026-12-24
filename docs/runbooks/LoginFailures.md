# LoginFailures

More than one login a second has failed for 10 minutes. Someone may be guessing codes.

Check first:

1. **Where from:** the IP addresses of `POST /api/v1/auth/otp/verify` in the log of the reverse proxy.
2. **One address:** block it at the proxy. A code is locked after a few wrong tries, so guessing one is unlikely to work.
3. **Many users at once:** if `success` fell to 0 too, login itself may be broken; try it yourself.
