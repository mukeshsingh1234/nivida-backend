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

## Related

* Endpoints, request and response shapes and error messages: [API contracts](../api-contracts.md) (Accounts)
* Login metrics (OTP requests, logins) and the LoginFailures alert: [metrics and alerts](../metrics-and-alerts.md)
