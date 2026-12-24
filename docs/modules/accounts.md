# Accounts Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/accounts/`. The accounts module owns users, sessions and alert channels. It belongs to the Identity & Accounts context.

## What It Does

| Part | Design |
| :---- | :---- |
| Login | Email OTP: a 6-digit code, valid 10 minutes, stored hashed with bcryptjs. 5 wrong codes lock login for 15 minutes. A new user is created on the first successful login |
| Session | JWT in the nv\_session cookie (HttpOnly, Secure, SameSite=Lax, 7 days), signed with jsonwebtoken. The auth middleware in shared/middleware reads it for every module |
| Roles | user or admin; admin routes always pass the admin middleware |
| Profile | Name and phone (GET / PATCH /me). The business paragraph and filters are saved through PUT /me/business_profile and owned by the [matcher](matcher.md), which embeds them |
| Alert channels | Email and WhatsApp per user (alert\_channels). A new channel gets a 6-digit verification code and is only enabled after it is verified. The [notifier](notifier.md) reads enabled channels through the accounts public service. Unsubscribing (link, email header, WhatsApp STOP, spam complaint or Settings) goes through accountsService.unsubscribeChannel, which sets enabled = false and records unsubscribed\_at and unsubscribed\_via - see [Unsubscribe](notifier.md#unsubscribe) |
| Rate limits | 5 OTP requests per email per hour and 20 per IP per hour (express-rate-limit) |

## Tables

users, alert\_channels and the OTP codes table belong to this module. Other modules never read them directly; they call the accounts service exported from its index.ts.

| Table | Migration | Notes |
| :---- | :---- | :---- |
| users, otp\_codes | 003-accounts.sql | |
| alert\_channels | 004-alert-channels.sql, 011-channel-codes.sql (code\_hash, code\_expires\_at, code\_failed\_attempts), 014-daily-digest.sql (timing) | Enums channel\_type (email, whatsapp) and unsubscribe\_via (link, list\_header, whatsapp\_stop, spam\_complaint, settings). unique (user\_id, type). Checks: unsubscribed\_at and unsubscribed\_via are set together or not at all; a channel can be enabled only when verified. Deleted with its user |

## Public Service (for other modules)

| Function | What it does |
| :---- | :---- |
| unsubscribeChannel(channelId, via) | Sets enabled = false and records unsubscribed\_at (now, UTC) and unsubscribed\_via. Idempotent: a channel already unsubscribed keeps its first time and via. An unknown channel returns UNSUBSCRIBE\_LINK\_INVALID. Used by the notifier for /u/{token}, List-Unsubscribe, WhatsApp STOP and spam complaints, and by PATCH /me/channels/{id} with via = settings |
| updateChannel(userId, channelId, { enabled, timing }) | PATCH /me/channels/{id}. Switches the channel through setChannelEnabled and saves the timing, instant or daily ([Daily digest](notifier.md#daily-digest)) |
| listChannels(userId) | The user's channels with unsubscribed\_at and unsubscribed\_via (null while on) |
| setChannelEnabled(userId, channelId, enabled) | Off goes through unsubscribeChannel(id, settings); on clears the unsubscribe state and needs a verified channel. Another user's channel is NOT\_FOUND |

| addChannel, verifyChannel, removeChannel | POST /me/channels, POST /me/channels/{id}/verify, DELETE /me/channels/{id}. The code is stored as a bcrypt hash, works for 10 minutes and stops after 5 wrong tries. Adding an unverified type again replaces the address and sends a new code |

Build status: every /me/channels route is built. A WhatsApp channel is refused with a field message until a WhatsApp provider is set up. /u/{token} is in the notifier module, which uses findChannel, listChannels and unsubscribeChannel; unsubscribeChannel counts nivida\_unsubscribes\_total once per channel turned off. A fresh WhatsApp opt-in before a WhatsApp channel is turned on again comes with WhatsApp (see [Unsubscribe](notifier.md#unsubscribe)).

## Related

* Endpoints, request and response shapes and error messages: [API contracts](../api-contracts.md) (Accounts)
* Login metrics (OTP requests, logins) and the LoginFailures alert: [metrics and alerts](../metrics-and-alerts.md)
