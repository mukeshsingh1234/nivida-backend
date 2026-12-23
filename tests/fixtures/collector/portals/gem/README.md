# GeM (bidplus.gem.gov.in)

`all-bids-data.json` is a real answer of `POST https://bidplus.gem.gov.in/all-bids-data` (the public
bid list, page 1, newest first), saved on 23 December 2026. Only `b.b_created_by` was removed from
every bid, because it holds usernames and email addresses of buyers.

`settings.json` is the api_json source configuration that reads it.

The session page `/all-bids` is not saved: the tests use one line of it with a made-up token.
