# ZoneMTA (internal code name X-699)

Outbound SMTP relay (MTA/MSA) built on Node.js and MongoDB (queue storage).

```
███████╗ ██████╗ ███╗   ██╗███████╗███╗   ███╗████████╗ █████╗
╚══███╔╝██╔═══██╗████╗  ██║██╔════╝████╗ ████║╚══██╔══╝██╔══██╗
  ███╔╝ ██║   ██║██╔██╗ ██║█████╗  ██╔████╔██║   ██║   ███████║
 ███╔╝  ██║   ██║██║╚██╗██║██╔══╝  ██║╚██╔╝██║   ██║   ██╔══██║
███████╗╚██████╔╝██║ ╚████║███████╗██║ ╚═╝ ██║   ██║   ██║  ██║
╚══════╝ ╚═════╝ ╚═╝  ╚═══╝╚══════╝╚═╝     ╚═╝   ╚═╝   ╚═╝  ╚═╝
```

ZoneMTA provides granular control over routing different messages. Trusted senders can be routed through high-speed (more parallel connections) virtual "sending zones" that use high reputation IP addresses, less trusted senders can be routed through slower (less connections) virtual "sending zones" or through IP addresses with less reputation. In addition the server comes packed with features more common to commercial software, ie. message rewriting, IP warm-up or HTTP API for posting messages.

ZoneMTA is comparable to [Haraka](https://haraka.github.io/) but unlike Haraka it's for outbound only. Both systems run on Node.js and have a built in plugin system even though the designs are somewhat different. The [plugin system](https://github.com/zone-eu/zone-mta/tree/master/plugins) (and a lot more as well) for ZoneMTA is inherited from the [Nodemailer](https://nodemailer.com/) project and thus do not have direct relations to Haraka.

There's also a web-based [administration interface](https://github.com/zone-eu/zmta-webadmin) (needs to be installed separately).

## Requirements

1.  **Node.js** 22.19.0 or newer for running the app
2.  **MongoDB** 4.4 or newer for storing messages in the queue
3.  **Redis** for locking and counters

## Quickstart

Assuming [Node.js](https://nodejs.org/en/download/package-manager/) (22.19.0 or newer), _MongoDB_ running on localhost and _git_. There must be nothing listening on ports 2525 (SMTP), 12080 (HTTP API) and 12081 (internal data channel). All these ports are configurable.

#### Create ZoneMTA application

Fetch the ZoneMTA application template

```
$ git clone git://github.com/zone-eu/zone-mta-template.git
$ cd zone-mta-template
$ npm install eslint --save-dev
$ npm init
$ npm install --production
$ npm start
```

If everything succeeds then you should have a SMTP relay with no authentication running on localhost port 2525 (does not accept remote connections).

Next you could try to install and configure an additional plugin or edit the default configuration in the config folder.

Web administration console should be installed separately, it is not part of the default installation. See instructions in the [ZMTA-WebAdmin page](https://github.com/zone-eu/zmta-webadmin).

## Birds-eye-view of the system

### Incoming message pipeline

Messages are dropped for delivery either by SMTP or HTTP API. Message is processed as a stream, so it shouldn't matter if the message is very large in size (except if a very large message is submitted using the JSON API). This applies also to DKIM body hash calculation – the hash is calculated chunk by chunk as the message stream flows through (actual signature is generated out of the body hash when delivering the message to destination). The incoming stream starts from incoming connection and ends in MongoDB GridFS, so if there's an error in any step between these two, the error is reported back to the client and the message is rejected. If impartial data is stored to GridFS it gets garbage collected after some time (all message bodies without referencing delivery rows are deleted automatically)

![](https://cldup.com/jepwxrWwXc.png)

### Outgoing message pipeline

Delivering messages to destination (this image is outdated, LevelDB is not used anymore)

![](https://cldup.com/9yEW3oNp3G.png)

## Features

-   Web interface. See queue status and debug deferred messages through an easy to use [web interface](https://github.com/zone-eu/zmta-webadmin) (needs to be installed separately).
-   Cross platform. You can run ZoneMTA even on Windows
-   Fast. Send millions of messages per day
-   Connection pooling
-   Send large messages with low overhead
-   Automatic DKIM signing
-   Adds _Message-Id_ and _Date_ headers if missing
-   Sending Zone support: send different messages using different IP addresses
-   Built-in support for delayed messages. Just use a future value in the Date header and the message is not sent out before that time
-   Assign specific recipient domains to specific Sending Zones
-   Queue is stored in MongoDB
-   Built in IPv6 support
-   Reports to Prometheus
-   Uses STARTTLS for outgoing messages by default, so no broken padlock images in Gmail
-   Smarter bounce handling
-   Throttling per Sending Zone connection
-   Spam detection using Rspamd
-   HTTP API to send messages
-   Custom [plugins](https://github.com/zone-eu/zone-mta/tree/master/plugins)
-   Automatic back-off if an IP address gets blacklisted
-   Email Address Internationalization ([EAI](https://datatracker.ietf.org/wg/eai/about/)) and SMTPUTF8 extension. Send mail to unicode addresses like _андрис@уайлддак.орг_
-   Delivery to HTTP using POST instead of SMTP

Check the [WIKI](https://github.com/zone-eu/zone-mta/wiki) for more details

### Configuration

Default configuration can be found from [default.js](config/default.js). You can override options in your application specific configuration but you do not need to specify these values that you want to keep as default.

## Features

### Large message support

All data is processed in chunks without reading the entire message into memory, so it does not matter if the message is 1kB or 1GB in size.

### DKIM signing

DKIM signing support is built in to ZoneMTA. You can provide DKIM keys using the built in DKIM plugin (see [here](https://github.com/zone-eu/zone-mta/wiki/Handling-DKIM-keys)) or alternatively create your own plugin to handle key management. ZoneMTA calculates all required hashes and is able to sign messages if a key or multiple keys are provided.

### Sending Zone

You can define as many Sending Zones as you want. Every Sending Zone can have its own local address IP pool that is used to send out messages designated for that Zone (IP addresses are not locked, you can assign the same IP for multiple Zones or multiple times for a single Zone). You can also specify the amount of maximum parallel outgoing connections (per process) for a Sending Zone.

#### Routing by Zone name

To preselect a Zone to be used for a specific message you can use the `X-Sending-Zone` header key

```
X-Sending-Zone: zone-identifier
```

For example if you have a Sending Zone called "zone-identifier" set then messages with such header are routed through this Sending Zone.

> **NB** This behavior is enabled by default only for 'api' and 'bounce' zones, see the `allowRoutingHeaders` option in default config for details

#### Routing based on specific header value

You can define specific header values in the Sending Zone configuration with the `routingHeaders` option. For example if you want to send messages that contain the header 'X-User-ID' with value '123' then you can configure it like this:

```javascript
'sending-zone': {
    ...
    routingHeaders: {
        'x-user-id': '123'
    }
}
```

The headers are matched for messages from every interface, SMTP included, and are left in the delivered message. They are set by the client that submits the message, so only list headers that your clients are trusted to set. Before 3.13 `routingHeaders` matched only for messages submitted over the HTTP API, so a configuration that already lists them starts routing SMTP submissions after the upgrade. Changing them needs a restart.

#### Routing based on sender domain name

Use `senderDomains` option in the Zone config to define that all senders with a specific From domain name are routed through this Zone.

```javascript
'sending-zone': {
    ...
    senderDomains: ['example.com']
}
```

#### Routing based on recipient domain name

Use `recipientDomains` option in the Zone config to define that all recipients with a specific domain name are routed through this Zone.

```javascript
'sending-zone': {
    ...
    recipientDomains: ['gmail.com', 'kreata.ee']
}
```

#### Default routing

The routing priority is the following:

1.  By the `X-Sending-Zone` header
2.  By matching `routingHeaders` headers
3.  By sender domain value in `senderDomains`
4.  By recipient domain value in `recipientDomains`

If no routing can be detected, then the "default" zone is used.

### IPv6 support

IPv6 is supported but not enabled by default. You can enable or disable it per Sending Zone with the `ignoreIPv6` option.

### Per-Zone domain connection limits

You can set connection limits for recipient domains per Sending Zone. For example if you have set max 2 connections to a specific domain then even if your queue processor has free slots and there are a lot of messages queued for that domain it will not create more connections than allowed.

### Bounce handling

ZoneMTA tries to guess the reason behind rejecting a message – maybe the message was greylisted or maybe your sending IP is blocked by this recipient. Not every bounce is equal.

If the message hard bounces (or after too many retries for soft bounces) a bounce notification is POSTed to an URL. You can also define that a bounce response is sent to the sender email address. See more [here](https://github.com/zone-eu/zone-mta/wiki/Receiving-bounce-notifications)

### Queue lifetime

A deferred delivery is retried on the schedule in `queue.deferTimes`. Each entry is the wait before one retry, so the number of entries is the number of retries and their sum is how long a delivery is retried before it is bounced, about 48 hours by default. This is the normal path: a delivery is either accepted by the MX or bounced once its schedule runs out.

`queue.maxQueueTime`, 30 days by default, is the safety net for deliveries that never get that far, for example in a zone without a working sender. The garbage collector bounces and removes any delivery queued longer than that, the bounce reports status 5.4.7 (delivery time expired). Keep it longer than the `deferTimes` schedule, otherwise deliveries expire before their last retry; ZoneMTA warns about such a zone at startup. A `maxQueueTime` of `0` disables expiry, globally or for one zone. Set `queue.bounceExpired` to `false` to remove expired deliveries without a bounce, as older versions did.

Both are global settings under `queue`, and each Sending Zone can override either of them with the same key in its own section, `deferTimes` or `maxQueueTime`. A plugin can also set `deferTimes` on a delivery in the `sender:fetch` or `sender:responseError` hook, for example per recipient domain or per error; that schedule is used instead of the zone's.

Set through the environment or the command line, a `deferTimes` list is comma separated text, for example `APPCONF_queue_deferTimes=60000,300000,900000`. Every `deferTimes` entry must be a positive whole number of milliseconds and `maxQueueTime` a whole number of milliseconds or `0`; ZoneMTA warns about an unusable value and uses the default instead, the global setting for a zone and the built-in default for the global one.

A delivery that failed for good, rejected by the MX, out of retries or expired, stays queued until its bounce is queued, so a bounce is not lost when the queue is briefly unavailable; whoever picks the delivery up next only retries the bounce, it is never delivered again. The DSN to the sender is queued only once, even if another `queue:bounce` hook fails and the bounce is retried. `queue.bounceRetryTime`, 24 hours by default, caps the retries: a delivery whose bounce still cannot be queued that long after it failed is removed without a bounce, and ZoneMTA logs it. This applies in every zone, also where `maxQueueTime` is `0`. A delivery that already failed and waits for its bounce gets it even when `bounceExpired` is off.

#### Upgrading to a version that bounces expired deliveries

-   **A burst of DSNs on the first run.** Older versions removed expired deliveries silently. After the upgrade the garbage collector bounces every delivery already queued longer than `maxQueueTime`, so a queue with a backlog of old mail sends a burst of DSNs to their senders within the first minutes. To avoid it, set `queue.bounceExpired: false` before upgrading, let the backlog expire, and turn it back on later if you want the bounces.
-   **Upgrade all instances sharing a MongoDB queue together.** A delivery waiting for its bounce is marked with `_bounce` in the queue. Older instances do not know the marker and pick such a delivery up as a normal one, so they would try to deliver mail that already failed for good. Do not run old and new instances on the same queue at the same time.

### Blacklist back-off

If the bounce occurred because your sending IP is blacklisted then this IP gets disabled for the recipient domain for `blacklist.ttl` (1 hour by default) and message is retried from a different IP. The entries are stored in MongoDB, so a restart keeps them, and they can be listed and deleted with the [Blacklist](#blacklist) API. You can also disable local IP addresses permanently for specific domains with `disabledAddresses` option.

### Error Recovery

ZoneMTA is an _at-least-once delivery_ system, so messages are deleted from the queue only after positive response from the receiving MX server. If a child starts processing a message the child locks the message and the lock is released automatically if the child dies or master dies. Once normal operations are resumed, the same message can be fetched from the queue again.

Child processes that handle actual delivery keep a TCP connection up against the master process. This connection is used as the data channel for exchanging information about deliveries. If the connection drops for any reason, all current operations are cancelled by the child and non-delivered messages are re-queued by the master. This behavior should limit the possibility of multiple deliveries of the same message. Multiple deliveries can still happen if the process or connection dies exactly on the moment when the MX server acknowledges the message and the notification does not get propagated to the master. This risk of multiple deliveries is preferred over losing messages completely.

The deliveries of a sender process that crashed or lost its connection are unlocked as soon as the connection closes, including one it asked for just before, and are retried right away instead of after the hour-long lock timeout. A message the remote server had already received when the sender went away may therefore be sent again, as before, only sooner.

Messages might get lost if the database gets into a corrupted state and it is not possible to recover data from it.

### Graceful shutdown

On SIGTERM or SIGINT the master stops accepting connections and tells the child processes to finish the work they have in hand: child processes that accept SMTP connections finish their open sessions without starting new mail transactions, and child processes that handle delivery finish their current deliveries. Whatever is still running when `shutdownTimeout` (10 seconds by default) runs out is cut off. The client of a cut SMTP session sends the message again later, and a cut delivery is retried from the start, so a large message is transferred again in full.

Raise `shutdownTimeout` to cut fewer sessions, for example when large messages or slow MX servers need longer than that. Keep it below the grace period of your service manager or orchestrator (for example `TimeoutStopSec` in systemd, the `docker stop` timeout, `terminationGracePeriodSeconds` in Kubernetes), which kills the process when that runs out.

Before a process exits it gives the `process:exit` plugin hooks and its GELF messages up to `exitFlushTimeout` (3 seconds by default) to send what they hold. The children stop their work that much before `shutdownTimeout`, so the flush fits. `exitFlushTimeout` is held to a third of `shutdownTimeout`.

### Intake shedding

When MongoDB writes get slow, every message accepted adds more writes to the backlog. The optional `core/mongo-latency-guard` plugin times the write commands of its own process through the driver's command monitoring and, while they stay too slow, refuses new intake at the cheapest point: an SMTP connection gets `421 4.3.2 Service busy, try again later` instead of the greeting, and an API submission gets `503` with `Retry-After`. A topology with no writable server counts as slow right away. While refusing, the plugin writes to a small capped collection `intake-probe`, which it creates on first use, to see when MongoDB recovers.

Where it runs is chosen with `enabled`, by process context:

-   `receiver` guards SMTP;
-   `main` guards the HTTP API (`/send`). Leave it out if the API is not used, or should not refuse submissions.

`enabled: true` works too: in any other context, such as `sender`, the plugin does nothing.

The plugin needs command monitoring in each context it guards: set `dbs.contextMongoOptions.receiver.monitorCommands: true` for SMTP and `dbs.contextMongoOptions.main.monitorCommands: true` for the API. The driver decides this when it opens a connection, so it cannot be turned on later, and setting it only for these contexts keeps the sender processes from paying for events nobody reads.

To pick a threshold, set `enforce: false` first: the plugin then only logs and counts what it would refuse, and lets everything through.

### IP Warm-Up

You can assign a new IP to the IP pool using lower load share than other addresses by using `ratio` option (value in the range of 0 and 1 where 0 means that this IP is never used and 1 means that only this IP is used)

in `default.js` file:

```javascript
{
    pools: {
        default: [
            {name: 'host1.example.com', address: '1.2.3.1'},
            {name: 'host2.example.com', address: '1.2.3.2'},
            {name: 'host3.example.com', address: '1.2.3.3'},
            // the next address gets only 5% of the messages to handle
            {name: 'warmup.example.com', address: '1.2.3.4', ratio: 1/20}
        ]
    }
}
```

or in `pools.toml` file:

```
[[ipWarmPool]]
address="1.2.3.1"
name="host1.example.com"

[[ipWarmPool]]
address="1.2.3.2"
name="host2.example.com"

[[ipWarmPool]]
address="1.2.3.3"
name="warmup.example.com"
ratio="0.05"
```

Once your IP address is warm enough then you can either increase the load ratio for it or remove the parameter entirely to share load evenly between all addresses. Be aware though that every time you change pool structure it mixes up the address resolving, so a message that is currently deferred for greylisting does not get the same IP address that it previously used and thus might get greylisted again.

### Delivery to HTTP

Instead of delivering messages to SMTP you can POST messages to HTTP. In this case you need to set http option for a delivery to true and also set targetUrl property which is the URL the message is POSTed to as a file upload. These changes can be done for example in a plugin.

```javascript
app.addHook('sender:fetch', (delivery, next) => {
    delivery.http = true;
    delivery.targetUrl = 'http://requestb.in/1ed6q7l1';
    next();
});
```

### Multiple instances support

You can start up multiple ZoneMTA servers that share the same MongoDB backend. In this case you have to edit the queue/instanceId configuration option though, every instance needs its own immutable ID. This value is used to lock deferred messages to specific sender instance.

#### Separate intake and delivery

Instances that share the same MongoDB can split the work: some accept and queue mail, others deliver it. Set `queueServer.enabled: false` on the intake instances:

```javascript
queueServer: {
    enabled: false
}
```

Such an instance accepts mail over SMTP and the HTTP API, routes and queues it and runs garbage collection, but spawns no sender processes. Delivery instances keep the default `true` and pick up what the intake instances queue. Intake and delivery then scale on their own, and a slow or blocked delivery side does not cost intake capacity.

The queue server (`queueServer.port`) is still started for the receiver processes of the SMTP interfaces. An instance that also has every SMTP interface disabled, for example one that only serves the HTTP API, does not start it, so it can run on the same host as another instance without a port conflict.

#### Instances that are gone

A delivery that an instance has locked or deferred stays with that instance: only that `instanceId` releases its locks and retries it. If an `instanceId` never comes back, for example after a StatefulSet was scaled down or a host was replaced under a new name, its deliveries stay in the queue until they expire.

Every instance writes a heartbeat to the `<queue collection>.instances` collection once a minute, using the clock of the MongoDB server. With `reclaimGoneInstances: true` the garbage collector hands the deliveries of an instance whose heartbeat is older than `reclaimGoneInstancesAfter` (5 minutes by default, at least 2 minutes) back to the shared queue, where any instance picks them up. A delivery the gone instance locked less than `reclaimGoneInstancesAfter` ago is left alone until its lock is that old too, so an instance that comes back keeps the locks it has taken since.

```javascript
queue: {
    reclaimGoneInstances: true,
    reclaimGoneInstancesAfter: 5 * 60 * 1000
}
```

An instance that cannot reach MongoDB for longer than `reclaimGoneInstancesAfter` while it keeps delivering is taken for gone as well, and a delivery it had locked may then be delivered twice. Set `reclaimGoneInstancesAfter` longer than the database outages you expect.

An instance that was already gone before the upgrade never wrote a heartbeat, so it is not reclaimed. Once you are sure that an `instanceId` will not come back, hand its deliveries back by hand in `mongosh`, with your queue collection and the old `instanceId`:

```javascript
db.getCollection('zone-queue').updateMany({ assigned: 'old-instance-id' }, { $set: { assigned: 'no', locked: false, lockTime: 0 } });
```

#### Retrying deferred deliveries from any instance

A deferred delivery is retried by the instance that deferred it. With `retryFromAnyInstance: true` a delivery that was deferred `retryFromAnyInstanceAfter` times (default 3) on one instance is released to the shared queue, so whichever instance polls first makes the next attempt, from its own IP addresses. A greylisting response never counts towards the release, as greylisting expects the retry from the same address, and an instance that gets back a delivery it released tries another address of its pool first.

```javascript
queue: {
    retryFromAnyInstance: true,
    retryFromAnyInstanceAfter: 3
}
```

Both can also be set for a single sending zone, which overrides the `queue` values for that zone. `retryFromAnyInstance` accepts `true`/`false` and their text forms, so it can be set from an environment variable. `retryFromAnyInstanceAfter` must be a whole number of at least 1. Any other value is logged as a warning and replaced by the default: the `queue` value for a zone, 3 for `queue`.

#### Queue without delivering

A zone with `disabled: true` is skipped altogether: nothing is routed to it and nothing is queued for it on that instance. Set `disabledDelivery: true` instead to keep the zone for routing and queuing, and leave its delivery to other instances that share the same MongoDB:

```javascript
'sending-zone': {
    ...
    disabledDelivery: true
}
```

The instance spawns no sender processes for the zone, and at startup it hands the deferred deliveries it already held for the zone back to the other instances. Everything else stays as usual: messages are routed to it, queued, garbage collected, and bounces are queued for it. The setting is read at startup, so a change needs a restart. For example, an instance can keep `bounces` defined so that the bounces it generates are queued there, while only instances with clean sending addresses deliver from that zone.

Do not confuse it with `queueServer.enabled: false`, which turns off every sender of the instance.

### HTTP API

You can post a JSON structure to a HTTP endpoint (if enabled) and it will be converted into a rfc822 formatted message and delivered to destination. The JSON structure follows Nodemailer email config (see [here](https://github.com/nodemailer/nodemailer#e-mail-message-fields)) except that file and url access is disabled – you can't define an attachment that loads its contents from a file path or from an url, you need to provide the file contents as base64 encoded string.

You can provide the authenticated username with `X-Authenticated-User` header and originating IP with `X-Originating-IP` header, both values are optional.

```bash
curl -H "Content-Type: application/json" -H "X-Authenticated-User: andris" -H "X-Originating-IP: 123.123.123.123" -X POST  http://localhost:8080/send -d '{
    "from": "sender@example.com",
    "to": "recipient1@example.com, recipient2@example.com",
    "subject": "hello",
    "text": "hello world!"
}'
```

In the same manner you could upload raw rfc822 message for delivery. In this case the sender and recipient info would be fetched from the message.

```bash
curl -H "Content-Type: message/rfc822" -H "X-Authenticated-User: andris" -H "X-Originating-IP: 123.123.123.123" -X POST  http://localhost:8080/send-raw -d 'From: sender@example.com
To: recipient1@example.com, recipient2@example.com
Subject: Hello!

Hello world'
```

#### Authentication

The API listens on localhost by default and has no authentication. Before exposing it on another address, set `api.basicAuth.enabled: true` with `api.basicAuth.user` and `api.basicAuth.pass`: every route except `/health` and `/ready` then requires HTTP Basic Auth with these credentials, `/metrics` included (Prometheus supports `basic_auth` in its scrape config). The API refuses to start with Basic Auth enabled and no credentials. These credentials are separate from `api.user` and `api.pass`, which only serve the `/test-auth` example.

```bash
curl -u admin:secret http://localhost:8080/zones
```

#### Zone status

You can check the current state of a sending zone (for example "default") with the following query

```bash
curl http://localhost:8080/counter/zone/default
```

The response includes counters about queued and deferred messages

```json
{
    "active": {
        "rows": 13
    },
    "deferred": {
        "rows": 17
    }
}
```

You can check counters for all zones with:

```bash
curl http://localhost:8080/counter/zone/
```

#### Queued messages

You can list the first 1000 messages queued or deferred for a queue

```bash
curl http://localhost:8080/queued/active/default
```

Replace _active_ with _deferred_ to get the list of deferred messages.

The response includes an array of messages

```json
{
    "list": [
        {
            "id": "157ca04cd5c000ddea",
            "zone": "default",
            "recipient": "example@example.com"
        }
    ]
}
```

#### Message status in Queue

If you know the queue id (for example 1578a823de00009fbb) then you can check the current status with the following query

```bash
curl http://localhost:8080/message/1578a823de00009fbb
```

The response includes general information about the message and lists all recipients that are current queued (about to be sent) or deferred (are scheduled to send in the future). This does not include messages already sent or bounced.

```json
{
    "meta": {
        "id": "1578a823de00009fbb",
        "interface": "feeder",
        "from": "sender@example.com",
        "to": ["recipient1@example.com", "recipient2@example.com"],
        "origin": "127.0.0.1",
        "originhost": "[127.0.0.1]",
        "transhost": "foo",
        "transtype": "ESMTP",
        "time": 1475497588281,
        "dkim": {
            "hashAlgo": "sha256",
            "bodyHash": "HAuESLcsVfL2FGQCUtFOwTL6Ax18XDXZO2vOeAz+DpI="
        },
        "headers": [
            {
                "key": "date",
                "line": "Date: Mon, 03 Oct 2016 12:26:32 +0000"
            },
            {
                "key": "from",
                "line": "From: Sender <sender@example.com>"
            },
            {
                "key": "message-id",
                "line": "Message-ID: <95dc84ae-ff9e-4e95-aa75-8ee707bc018d@example.com>"
            },
            {
                "key": "subject",
                "line": "subject: test"
            }
        ],
        "messageId": "<95dc84ae-ff9e-4e95-aa75-8ee707bc018d@example.com>",
        "date": "Mon, 03 Oct 2016 12:26:32 +0000",
        "parsedEnvelope": {
            "from": "sender@example.com",
            "to": [],
            "cc": [],
            "bcc": [],
            "replyTo": false,
            "sender": false
        },
        "bodySize": 3458,
        "created": 1475497593204
    },
    "messages": [
        {
            "id": "1578a823de00009fbb",
            "seq": "002",
            "zone": "default",
            "recipient": "recipient1@example.com",
            "status": "DEFERRED",
            "deferred": {
                "first": 1475499253068,
                "count": 2,
                "last": 1475499774161,
                "next": 1475501274161,
                "response": "450 4.3.2 Service currently unavailable"
            }
        }
    ]
}
```

#### Message body

If you know the queue id (for example 1578a823de00009fbb) then you can fetch the entire message contents

```bash
curl http://localhost:8080/fetch/1578a823de00009fbb
```

The response is a _message/rfc822_ message. It does not include a Received header for ZoneMTA or a DKIM signature header, these are added when sending out the message.

```
Content-Type: text/plain
From: sender@example.com
To: exmaple@example.com
Subject: testmessage
Message-ID: <4f7e73c3-009c-48c2-4b45-1cf20b2fe6d3@example.com>
Date: Sat, 15 Oct 2016 20:24:54 +0000
MIME-Version: 1.0

Hello world! This is a test message
...
```

#### Suppression list

ZoneMTA allows basic recipient suppression where messages to specific recipient addresses or domains are silently dropped. Suppressed messages do not generate bounce messages.

To see the currently suppressed addresses/domains, make a HTTP call to _/suppressionlist_

```bash
curl http://localhost:8080/suppressionlist
```

The result is an JSON array

```json
{
    "suppressed": [
        {
            "id": "58da63cc77ebe70b883bec2d",
            "address": "suppressed@address.com"
        },
        {
            "id": "58da641f77ebe70b883bec2e",
            "domain": "suppressed-domain.com"
        }
    ]
}
```

#### Add address or domain to Suppression list

You can add suppression entries by address or domain

**Suppress an email address**

```bash
curl -XPOST http://localhost:8080/suppressionlist -H 'Content-Type: application/json' -d '{
  "address": "suppressed@address.com"
}'
```

With the result

```json
{
    "suppressed": {
        "id": "58da63cc77ebe70b883bec2d",
        "address": "suppressed@address.com"
    }
}
```

**Suppress a domain**

```bash
curl -XPOST http://localhost:8080/suppressionlist -H 'Content-Type: application/json' -d '{
  "domain": "suppressed-domain.com"
}'
```

With the result

```json
{
    "suppressed": {
        "id": "58da641f77ebe70b883bec2e",
        "domain": "suppressed-domain.com"
    }
}
```

#### Delete an entry from Suppression list

You can delete suppression entries by entry ID

```bash
curl -XDELETE http://localhost:8080/suppressionlist -H 'Content-Type: application/json' -d '{
  "id": "58da641f77ebe70b883bec2e"
}'
```

or with the ID in the query string

```bash
curl -XDELETE 'http://localhost:8080/suppressionlist?id=58da641f77ebe70b883bec2e'
```

With the result

```json
{
    "deleted": "58da641f77ebe70b883bec2e"
}
```

#### Health check

The API answers whether the process is up

```bash
curl http://localhost:8080/health
```

The response is always `200` with `{"status": "ok"}`.

#### Readiness

The API answers whether the instance can take mail

```bash
curl http://localhost:8080/ready
```

The response is `200` with `{"status": "ok"}` once the queue is initialized, the master and every receiver process have loaded their plugins, MongoDB and Redis are reachable and every component reports itself ready. A lost database connection is listed as `mongodb` or `redis`. Before the queue is initialized it is `503` with `{"status": "starting"}`, and while a component is not ready it is `503` with the components listed:

```json
{ "status": "not ready", "components": [{ "name": "rspamd", "reason": "connection refused" }] }
```

Until the master or a receiver process has loaded its plugins, the list holds `plugins` with the reason `loading`, once for each such process.

A plugin reports a component with `app.setReady(name, ready, reason)`, from any process. A plugin that never reports does not hold readiness back. Reports of a process are forgotten when it exits.
#### Blacklist

To see the source addresses that are currently disabled for a recipient domain, make a GET HTTP call to _/blacklist_. Entries are shared: an address blocked for a domain by one instance is blocked on every instance that shares the database (the others pick it up within 10 seconds), and `instanceId` tells which instance reported it.

```bash
curl http://localhost:8080/blacklist
```

The result is a JSON array, sorted by expiry

```json
{
    "list": [
        {
            "instanceId": "default",
            "address": "192.0.2.10",
            "domain": "example.com",
            "id": "18c8d4f1a3d0000001",
            "seq": "001",
            "response": "554 5.7.1 Service unavailable; Client host [192.0.2.10] blocked using zen.spamhaus.org",
            "created": "2026-12-15T10:00:00.000Z",
            "expires": "2026-12-15T11:00:00.000Z"
        }
    ]
}
```

The `instanceId`, `address` and `domain` query parameters narrow the list down and can be combined:

```bash
curl 'http://localhost:8080/blacklist?address=192.0.2.10'
```

#### Delete entries from Blacklist

An entry ends when `blacklist.ttl` runs out, or when it is deleted. `DELETE /blacklist` takes the same filters as the list, from the query or a JSON body, and deletes every entry that matches. A request without a usable filter is refused with `400`, so a misspelled filter can not clear the list; add `all=true` to delete every entry.

```bash
curl -XDELETE 'http://localhost:8080/blacklist?address=192.0.2.10&domain=example.com'
```

With the result

```json
{
    "deleted": 1
}
```

The instance that serves the request stops skipping the address at once, the other instances within 10 seconds.

#### Metrics for Prometheus

ZoneMTA automatically collects and exposes metrics for [Prometheus](https://prometheus.io/)

```bash
curl http://localhost:8080/metrics
```

In your Prometheus config, the server should be linked like this:

```
  static_configs:
    - targets: ['localhost:8080']
```

![](https://cldup.com/GaUfMKE9zE.png)

The exposed metrics include a lot of different data but the most important ones would be the following:

##### zonemta_delivery_status

`zonemta_delivery_status` exposes counters for delivery statuses. There are 3 different `result` label values. The zone name is exposed in the `zone` label.

-   `result="delivered"` – count of deliveries accepted by remote MX
-   `result="rejected"` – count of deliveries that hard bounced
-   `result="deferred"`– count of deliveries that soft bounced

##### zonemta_message_push

`zonemta_message_push` exposes a counter about stored emails. This counter includes the count of messages accepted for delivery.

##### zonemta_message_drop

`zonemta_message_drop` exposes a counter about emails that were not accepted for delivery (rejected as spam, rejected by plugins, failed to store messages to db etc.)

##### zonemta_queue_size

`zonemta_queue_size` exposes gauges about current size of the queue. There are 2 `type` labels available:

-   `type="queued"` – count of deliveries waiting to be delivered on the first occasion
-   `type="deferred"` – count of deliveries waiting to be delivered on some later time

##### zonemta_pickup_delay_buckets

`zonemta_pickup_delay_buckets` exposes gauges about deliveries that are due but no sender has picked up yet, grouped by how long they have been due. A locked delivery is already being delivered and is not counted. The zone name is exposed in the `zone` label, the wait range in the `bucket` label, from `00_<1s` to `07_>5m`, and the `attempt` label tells the two kinds of delivery apart:

-   `attempt="first"` – deliveries that have never been attempted
-   `attempt="retry"` – deferred deliveries whose next attempt is due

By default it is reported only by instances that run with `queueServer.enabled: false`. Such an instance accepts and queues messages while other instances deliver them, and this shows how far behind delivery is. The gauges are updated once a minute. See [Where the backlog gauges run](#where-the-backlog-gauges-run) to change either.

This makes it a good alert source. First attempts waiting for minutes mean no sender is picking up new mail for that zone, whether the senders are down, too few or stuck. Retries also pile up when many of them for one domain become due at once and the domain connection limit holds them back, so a retry alert is a weaker signal.

Example queries:

`max by (zone) (zonemta_pickup_delay_buckets{attempt="first", bucket="06_2-5m"}) > 0` A warning: new mail in this zone has been due for 2 to 5 minutes without being picked up

`max by (zone) (zonemta_pickup_delay_buckets{attempt="first", bucket="07_>5m"}) > 0` A critical alert: new mail in this zone has been due for more than 5 minutes without being picked up

`max by (zone) (zonemta_pickup_delay_buckets{attempt="retry", bucket="07_>5m"}) > 0` A warning: retries in this zone have been due for more than 5 minutes without being picked up

Every intake instance reads the same queue and reports the same values, so the queries use `max` and not `sum`.

##### zonemta_deferred_age_buckets

`zonemta_deferred_age_buckets` exposes gauges about deliveries that are waiting for a retry, that is, at least one delivery attempt got a temporary error and the delivery was deferred. They are grouped by how long ago the message was accepted, not by the time of the next attempt, so a delivery on its tenth retry reports its real age. The zone name is exposed in the `zone` label and the age range in the `bucket` label, from `00_<5m` to `10_>72h`. Deliveries that wait for their first attempt are not counted, even when that attempt is scheduled for later.

By default it is reported only by instances that run with `queueServer.enabled: false`, once a minute. Each update reads every deferred delivery of the queue from the `deferred_age` index, which holds only the deferred deliveries, so with several such instances each one adds a scan of that index.

Example queries:

`sum by (bucket) (max by (zone, bucket) (zonemta_deferred_age_buckets))` A heatmap of how old the deferred backlog is across all zones. Every intake instance reads the same queue and reports the same values, so duplicates are removed with `max` first and only then the zones are added up

`max by (bucket) (zonemta_deferred_age_buckets{zone="default"})` The same heatmap for one zone

`max by (zone) (zonemta_deferred_age_buckets{bucket=~"09_48-72h|10_>72h"}) > 0` Deliveries that have been retried for more than two days, which is where the default retry schedule ends

##### Where the backlog gauges run

`queue.backlogMetrics` sets which instances report `zonemta_pickup_delay_buckets` and `zonemta_deferred_age_buckets`. The default `'auto'` reports them only on instances with `queueServer.enabled: false`. Set it to `true` to report them on an instance that also delivers, for example when no instance runs with queue processing disabled, or to `false` to turn them off on an intake instance. `queue.backlogMetricsInterval` sets how often they are updated, in milliseconds (60000 by default, at least 1000).

```javascript
queue: {
    backlogMetrics: true,
    backlogMetricsInterval: 60 * 1000
}
```

Every instance that reports them runs the same queries against the same queue, so turn them on for one or a few instances rather than all of them.

##### zonemta_blacklisted

`zonemta_blacklisted` exposes a gauge about currently blacklisted domain:localAddress combos of this instance, so a sum over instances counts every entry once. An entry is kept for `blacklist.ttl`, 1 hour by default.

##### zonemta_connection_reuses

`zonemta_connection_reuses` exposes a counter about how often a connections are reused since the last restart. Every time a connection gets reused the counter will be incremented.

Example queries:

`sum(rate(zonemta_connection_reuses[15s])*60)` This creates a graph of connection reuses per minute (if you have multiple instances)

##### zonemta_connection_pool_size

`zonemta_connection_pool_size` exposes a gauge about the connection pool size of this instance. Every time a connection gets pooled or is getting removed from pool the gauge will be incremented or decremented.

Example queries:

`zonemta_connection_pool_size` This creates a graph of connection pool size per instance (if you have multiple instances)

`sum(zonemta_connection_pool_size)` This can be used to create a gauge in grafana which shows the overall connection pool size of the cluster

##### zonemta_intake_gate_shedding

`zonemta_intake_gate_shedding` exposes a gauge that is 1 while a process refuses intake because MongoDB writes are too slow (see [Intake shedding](#intake-shedding)). Labels: `surface` (`smtp` or `api`), `enforce` (`0` when only observing) and `pid`.

##### zonemta_intake_gate_shed_total

`zonemta_intake_gate_shed_total` exposes a counter of SMTP connections and API submissions refused by the same plugin, with the `surface` and `enforce` labels.

### Utilities

`check-bounces`

Cli command that reads a SMTP error response from stdin and returns bounce information

```bash
$ echo "552-5.7.0 This message was blocked because its content presents a potential
552-5.7.0 security issue. Please visit
552-5.7.0 http://support.google.com/mail/bin/answer.py?answer=6590 to review our
552 5.7.0 message content and attachment content guidelines. cp3si16622595oec.101 - gsmtp" | check-bounce

> data     : 552-5.7.0 This message was blocked because its content presents a potential
>            552-5.7.0 security issue. Please visit
>            552-5.7.0 http://support.google.com/mail/bin/answer.py?answer=6590 to review our
>            552 5.7.0 message content and attachment content guidelines. cp3si16622595oec.101 - gsmtp
> action   : reject
> message  : Suspicious attachment
> category : virus
> code     : 552
> status   : 5.7.0
```

## TODO

### 1\. Domain based throttling

Currently it is possible to limit active connections against a domain and you can limit sending speed per connection (eg. 10 messages/min per connection) but you can't limit sending speed per domain. If you have set 3 processes, 5 connections and limit sending with 10 messages / minute then what you actually get is `3 * 5 * 10 = 150` messages per minute for a Sending Zone.

## Notes

### Memory usage

In production you probably would want to allow Node.js to use more memory, so you should probably start the app with `--max-old-space-size` option

```
node --max-old-space-size=8192 app.js
```

This is mostly needed if you want to allow large SMTP envelopes on submission (eg. someone wants to send mail to 10 000 recipients at once) as all recipient data is gathered in memory and copied around before storing to the queue.

### DNS

For speedier DNS resolving there are two options. First (the default) is to cache DNS responses by ZoneMTA in Redis using the [dnscache](https://www.npmjs.com/package/dnscache) module. For better performance it would probably be better to use a dedicated DNS server, mostly because DNS caching is hard and it is better to leave it to software that is built for this.

[dnsmasq](http://www.thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html) on localhost has worked great for us. The dns options for ZoneMTA would look like this if you are using local DNS cache like dnsmasq or similar:

```
"dns": {
    "caching": false,
    "nameservers": ["127.0.0.1"]
}
```

## Database fields

### Queue collection

By default is called as `zone-queue`.

Queue entries. Each recipient has a separate queue entry.

-   `id`: email queue ID
-   `seq`: incrementing recipient counter
-   `domain`: target domain
-   `sendingZone`: assigned [sending zone](https://github.com/zone-eu/zone-mta/tree/master#sending-zone) for this delivery
-   `assigned`: Zone-MTA instance ID that is processing this message. "no" means unassigned.
-   `recipient`: target email address
-   `locked`: if `true`, then the message is currently processed for delivery
-   `lockTime`: when message processing started
-   `queued`: The message will not be processed for delivery until this time
-   `created`: the time the queue entry was added
-   `_bounce`: set once the delivery failed for good and only its bounce is left: `category`, `response`, `time` (when it failed) and `dsn` (queue ID of the DSN, once it is queued)

### Content storage collection

By default is called as `mail.files`.

[GridFS](https://www.mongodb.com/docs/manual/core/gridfs/) database. Each email has a single entry in mail.files, and 1...N entries in mailqueue collection.

-   `_id`, `length`, `chunkSize`, `uploadDate`, `filename`, and `contentType` are GridFS-specific values
-   `metadata`: contains email information
    -   `created`: when the email was added to the queue
    -   `contentType`: `message/rfc822`. New uploads also write the top-level `contentType` for older ZoneMTA instances during a rolling upgrade.
    -   `data`:
        -   `id`: email queue ID
        -   `from`: email sender address
        -   `to`: list of all recipients from to/cc/bcc fields
        -   `interface`: Which component added this email to the queue
        -   `transtype`: How was the email added to the queue (SMTP or API)
        -   `time`: same as `metadata.created` but milliseconds timestamp
        -   `dkim`: DKIM signing info
        -   `userId`: WildDuck user ID of the sender
        -   `user`: Authentication username
        -   `reason`: why the message was added to the queue (user submit, autoreply, forward)
        -   `origin`: IP address of the sender
        -   `headers`: all email headers in correct order
        -   `parsedHeaders`: structured headers for easier usage
        -   `messageId`: Message-ID value of the email
        -   `date`: Date header of the message. If the email is scheduled to be sent in the future, then this header should be the actual delivery time. It is not the time the email was added to the queue.
        -   `bodySize`: email byte size without headers

### Indexes

The indexes are listed in `indexes.yaml` and created when an instance starts. An index that already exists is left as it is, and no index is ever dropped or rebuilt automatically, as rebuilding an index on a large queue collection can stall the queue. When the keys of an index change, the new layout gets a new name and the old index stays in place for instances that are not upgraded yet.

The claim index `search_next` has been replaced by `search_next_v2`, which puts the `queued` range after the equality fields so that claiming a delivery no longer reads rows it cannot claim. Once every instance runs a version that creates `search_next_v2`, drop the old index manually. With the default queue collection name `zone-queue` (set by `queue.collection`):

```
mongosh "mongodb://127.0.0.1:27017/zone-mta" --eval 'db.getCollection("zone-queue").dropIndex("search_next")'
```

Until then both indexes are kept up to date on every write to the queue, its busiest collection, so drop the old one as soon as the rollout is done.

## License

European Union Public License 1.2 ([details](http://ec.europa.eu/idabc/eupl.html)) or later

ZoneMTA is created and maintained in the European Union, licensed under EUPL and its authors have no relations to the US, thus there can not be any infringements of US-based patents.

> ZoneMTA is part of the Zone Mail Suite (ZMS). Suite of programs and modules for an efficient, fast and modern email server.

Copyright (c) 2024 Zone Media OÜ
