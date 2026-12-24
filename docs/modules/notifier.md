# Notifier Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/notifier/`. The notifier consumes match.found jobs and delivers alerts.

## Overview

The notifier consumes match.found events, for new and for changed tenders, and delivers alerts. Each channel is a plugin that implements the AlertChannel interface, so a new channel such as SMS or Telegram is one new class plus configuration.

```mermaid
classDiagram
    class AlertChannel {
        <<interface>>
        +type: ChannelType
        +supports(channel) bool
        +send(message) SendResult
        +sendDigest(digest) SendResult
    }
    class EmailChannel {
        SMTP / SES client
        html template
    }
    class WhatsAppChannel {
        Business API client
        approved template
    }
    class SmsChannel {
        gateway (future)
    }
    AlertChannel <|.. EmailChannel
    AlertChannel <|.. WhatsAppChannel
    AlertChannel <|.. SmsChannel
```

*Alert channel plugins*

| Part | Design |
| :---- | :---- |
| AlertChannel interface | send(user, message) returns a delivery result; supports(user) checks the user has that channel set up |
| Plugins | EmailChannel (SMTP or Amazon SES), WhatsAppChannel (WhatsApp Business API with pre-approved templates); later SmsChannel, TelegramChannel |
| User preferences | Each user picks channels and timing: instant alerts or a daily digest. Every alert has an unsubscribe option - see Unsubscribe |
| Templates | One template per channel and event type (new tender, amendment, cancellation) |
| No duplicates | A unique key (user, tender, channel, event) stops the same alert being sent twice |
| Reliability | Retries with exponential back-off, fallback channel and dead letter queue - see Alert Retry Mechanism |
| Delivery log | Every message is stored in notifications with status: queued, sent, delivered, failed |

## What is built now

* match.found sends a new-tender email on every enabled email channel, with the match reasons, two signed feedback links and the unsubscribe link. /u/{token} works for the page and for the one-click header.
* match.found with kind amendment sends a "Tender changed" email that says what changed, once per user, channel type and version (the version number is part of the idempotency key). The delay metric counts from the change, not from the first publication.
* An alert is skipped when the tender is no longer open or its closing date has passed, and when the user turned the channel off while the alert waited.
* Retries are those of the queue (30 seconds, 2 minutes, 10 minutes, 1 hour; 5 attempts), not a separate retry worker, so notifications has no next\_retry\_at. After the last attempt, or a permanent error, the job is dead and an admin can replay it from Failed jobs.
* A mail server answer of 5xx is permanent. A failed login of our own to the mail server (EAUTH) is temporary: it says nothing about the user's address.
* If the process stops while an email is being sent, nobody knows whether it arrived. The alert becomes dead instead of being sent twice; replaying the job sends it again.

Not built yet: WhatsApp (needs a provider and approved templates), the fallback channel, disabling a channel after a permanent error and provider webhooks (so sent never becomes delivered). The sections below describe the full design.

## Daily digest

A user chooses for each channel whether alerts come at once (timing = instant, the default) or together in one message a day (daily), in Settings or with PATCH /me/channels/{id}.

* On a daily channel an alert becomes a notifications row with status waiting. A tender that closes before the next digest is sent at once, because it cannot wait.
* The digest is due at 08:00 Indian time. A timer looks every 5 minutes and at start-up, so a digest is late but not lost when the server was off at 08:00. In one transaction it gives the waiting rows their digest\_on date and publishes one digest.scheduled job for each channel.
* The job sends one message: the tender that closes first on top, at most 25 tenders, and the number of the others with a link to the dashboard. A tender that is new to the user appears once, as it is now; for a known tender all its changes are named. Tenders that closed meanwhile are left out. Nothing is sent when nothing is left, or when the channel was turned off.
* Retries, dead letters and replay work as for a single alert. nivida\_alerts\_sent\_total counts a digest as one message. nivida\_alert\_delay\_seconds leaves digests out, because they are late on purpose.

## Unsubscribe

Every alert we send, on every channel, gives the user an easy way to stop getting alerts. If stopping is hard, people press "Report spam" instead, and that is far worse for us. Gmail and other providers watch the share of mail that users mark as spam; above roughly 0.3 percent they start putting all mail from our domain in spam, including the OTP login emails, so nobody can sign in. On WhatsApp, users who block or report us lower our number's quality rating, and Meta can limit or switch off the number. An unsubscribe that works in one click costs us one user's alerts; a spam report can cost us the whole channel.

| Channel | How the user stops alerts |
| :---- | :---- |
| Email | A visible "Unsubscribe from Nivida alerts" link in the footer of every alert email. The email also has the List-Unsubscribe and List-Unsubscribe-Post: List-Unsubscribe=One-Click headers (RFC 8058), so Gmail and Yahoo show their own Unsubscribe button next to the sender name |
| WhatsApp | Every alert template ends with "Reply STOP to stop alerts" and has a "Stop alerts" quick-reply button. A STOP reply (also stop, unsubscribe, band karo) or the button arrives on POST /webhooks/whatsapp |
| Web app | Settings has an on / off switch for every channel and a "Stop all alerts" switch |

**How it works.**

* The link in an email is /u/{token}. The token is signed and carries the channel id; it does not expire, because an unsubscribe link must keep working even in an old email. No login is needed.

* Opening the link shows one confirm page with two choices: stop alerts on this channel, or stop all alerts. Mail clients that use the one-click header send POST /u/{token} directly, and that stops alerts on that channel at once without any page.

* Unsubscribing sets alert\_channels.enabled to false and stores unsubscribed\_at and unsubscribed\_via. The notifier asks the accounts service for enabled channels before every send, so the change works from the next alert. Alerts already waiting in the queue for that channel are cancelled, not sent.

* A spam complaint from the email provider (on POST /webhooks/email) is treated as an unsubscribe for that email channel, with unsubscribed\_via = spam\_complaint, and counted in nivida\_spam\_complaints\_total.

* The user can turn alerts on again only from Settings in the web app. A WhatsApp channel turned on again needs a fresh opt-in message from the user, as WhatsApp requires.

* OTP login emails are not alerts. They are sent only when the user asks for them, so they have no unsubscribe link and are not blocked by an unsubscribe.

## Alert Retry Mechanism

Sending an alert can fail: the email server times out, the WhatsApp API returns an error, the provider's rate limit is reached, or the user's address is wrong. The retry mechanism makes sure every alert ends in a known state: delivered, sent on another channel, or placed in a dead letter queue for the admin. No alert is lost silently and no alert is sent twice.

**1\. Classify the error.** Temporary and permanent errors are handled differently:

| Type | Examples | Handling |
| :---- | :---- | :---- |
| Temporary | Network timeout, provider 5xx error, HTTP 429 rate limit | Retry later with exponential back-off |
| Permanent | Invalid email or phone number, user blocked the sender, WhatsApp template rejected | No retry: mark the address invalid, disable that channel, show a message in the user's app, try another channel |

**2\. Exponential back-off with jitter.** Each retry waits longer than the last, so a provider that is down is not flooded. A small random delay (jitter, up to 20 percent) is added so that thousands of failed alerts do not all retry in the same second.

| Attempt | 1 | 2 | 3 | 4 | 5 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Wait before attempt | immediately | 1 minute | 5 minutes | 30 minutes | 2 hours |

**3\. Limits.** At most 5 attempts per channel. Retries also stop when the tender's closing date has passed, because a late alert is no longer useful.

**4\. Fallback channel.** If all attempts on one channel fail, or the error is permanent, the alert is sent on the user's next channel (for example WhatsApp, then email).

**5\. Dead letter queue (DLQ).** If no channel works, the alert moves to a dead letter queue. The admin sees it in the dashboard with the error and can resend it after fixing the cause.

**6\. No duplicates (idempotency).** Every alert has a unique key: user \+ tender \+ channel \+ event (new or amendment number). Before sending, the notifier checks the key, so a retry or a restarted worker never sends the same alert twice.

**7\. Status tracking.** Each row in notifications moves through queued \-\> sending \-\> sent \-\> delivered, or retrying \-\> failed \-\> dead. The table stores attempts, next\_retry\_at and last\_error. Email and WhatsApp providers report delivery through webhooks, which update the status to delivered.

**8\. How it runs.** A failed alert is written back with next\_retry\_at; a retry worker picks up alerts whose time has come. The job stays pending in queue\_jobs until it is done, so if the process crashes the alert is picked up again instead of being lost.

**9\. Monitoring.** If a channel's failure rate goes above 10 percent in an hour, or the dead letter queue grows, the admin is alerted.

```mermaid
flowchart TD
    A["Alert job in queue"] --> B["Send via channel plugin<br/>idempotency key checked first"]
    B --> C{"Result?"}
    C -->|ok| D["Sent, then Delivered<br/>provider webhook updates status"]
    C -->|"temporary error<br/>(timeout, 5xx, 429)"| E{"Attempts left and<br/>tender still open?<br/>max 5"}
    E -->|"yes: wait 1, 5, 30 min, 2 h<br/>+ random jitter"| B
    E -->|no| G{"Other channel?"}
    C -->|"permanent error<br/>(bad address, blocked, rejected)"| F["Mark address invalid<br/>disable that channel, tell user in app"]
    F --> G
    G -->|"yes: fallback"| B
    G -->|no| H["Dead letter queue<br/>admin can inspect and resend"]
```

*Alert retry mechanism*

## Channel Interface (code)

```ts
interface AlertChannel {
  type: ChannelType;                        // "email" | "whatsapp"
  supports(channel: AlertChannelPref): boolean;
  send(message: AlertMessage): Promise<SendResult>;
  sendDigest(digest: DigestMessage): Promise<SendResult>;
}

interface SendResult {
  outcome: "sent" | "temporary_error" | "permanent_error";
  providerMessageId?: string;
  error?: string;
}
```

AlertMessage holds the tender summary, the match reason and two signed feedback URLs (relevant, not relevant). The notifier service uses retryPolicy.nextAttempt(attempts, now, closingAt), which returns the next time or null. Email is sent with nodemailer.

## Inside the Module: Sending One Alert

```mermaid
sequenceDiagram
    participant Q as Queue
    participant S as notifier.service
    participant RE as notifier.repository
    participant CH as channel plugin
    participant PV as Provider
    Q->>S: match.found job
    S->>RE: insert notification (idempotency key)
    RE-->>S: created / already exists, stop
    S->>CH: send(message)
    CH->>PV: SMTP / WhatsApp API call
    PV-->>CH: 200 or error
    CH-->>S: sent / temporary_error / permanent_error
    alt sent
        S->>RE: status = sent
    else temporary error
        S->>RE: attempts + 1, next_retry_at
    else permanent error
        S->>RE: disable channel, try fallback
    end
    S->>Q: after 5 attempts: dead (DLQ)
    PV->>S: webhook later: delivered
```

*Sending one alert, with the three possible outcomes*

The idempotency key (user \+ tender \+ channel \+ event) is inserted before anything is sent. If the same job runs twice after a restart, the insert fails on the unique key and the second run stops there, so the user never gets the same alert twice.

## Related

* Webhooks and alert channel endpoints: [API contracts](../api-contracts.md)
* Notifier metrics and alerts (sent, delivered, dead, alert delay): [metrics and alerts](../metrics-and-alerts.md)
