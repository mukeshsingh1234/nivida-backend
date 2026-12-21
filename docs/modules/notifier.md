# Notifier Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/notifier/`. The notifier consumes match.found and tender.amended jobs and delivers alerts.

## Overview

The notifier consumes match.found and tender.amended events and delivers alerts. Each channel is a plugin that implements the AlertChannel interface, so a new channel such as SMS or Telegram is one new class plus configuration.

```mermaid
classDiagram
    class AlertChannel {
        <<interface>>
        +type: ChannelType
        +supports(channel) bool
        +send(message) SendResult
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
| User preferences | Each user picks channels and timing: instant alerts or a daily digest |
| Templates | One template per channel and event type (new tender, amendment, cancellation) |
| No duplicates | A unique key (user, tender, channel, event) stops the same alert being sent twice |
| Reliability | Retries with exponential back-off, fallback channel and dead letter queue - see Alert Retry Mechanism |
| Delivery log | Every message is stored in notifications with status: queued, sent, delivered, failed |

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
