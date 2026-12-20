'use strict';

const path = require('path');

module.exports = {
    // If started as root then privileges are dropped after all ports are bound
    //user: 'nobody',
    //group: 'nogroup',

    // App name shown in the Received header added on delivery
    name: 'ZoneMTA',

    // If true then the Received header added on delivery leaves out "(Authenticated sender: <login>)",
    // so recipients do not see the SMTP AUTH or API user of the submitter
    hideAuthenticatedSender: false,

    // App key for process name
    ident: 'zone-mta',

    // How long to wait (in ms) for child processes to finish the work they already have in
    // hand when shutting down. Once this passes the remaining processes are closed forcefully.
    // The children stop draining exitFlushTimeout earlier, so their exit flush fits in it.
    shutdownTimeout: 10 * 1000,

    // How long (in ms) a process that is exiting waits for the 'process:exit' plugin hooks and
    // for its GELF messages to be sent before it exits anyway. At most a third of
    // shutdownTimeout, a larger value is lowered to that with a warning. The master also waits
    // up to this long for the 'app:shutdown' hooks before it starts closing down.
    exitFlushTimeout: 3 * 1000,

    dbs: {
        // database connection string
        mongo: 'mongodb://127.0.0.1:27017/zone-mta',
        redis: {
            // NB! When using DNS caching (see dns.cache option) then
            // use IP addresses for Redis instead of hostnames
            // Otherwise reconnections to Redis might fail
            host: '127.0.0.1',
            port: 6379,
            db: 3,
            connectTimeout: 10000
        },
        // options passed to the MongoClient, e.g. maxPoolSize, minPoolSize, maxIdleTimeMS.
        // Empty by default, so the driver's own defaults apply unless something is set here.
        // The key is declared even though it is empty because wild-config only merges overrides
        // onto keys that already exist.
        mongoOptions: {},
        // optional database name if you want to use a different database than the connection string
        sender: 'zone-mta'
    },

    queue: {
        // for multi server setup use unique value for every instance
        // this is needed to route deferred messages to correct instance
        instanceId: 'default',

        // Collection name for GridFS storage
        gfs: 'mail',

        // GridFS chunk size. Larger chunks mean fewer chunk documents per message, each an insert,
        // an index entry and an oplog entry, at the cost of one chunk buffer per open upload in worker memory
        // A whole number of bytes from 64 KiB to 4 MiB, anything else uses the default 255 KiB
        gfsChunkSizeBytes: 255 * 1024,
        // Maximum number of MIME parts in a message, a message with more is rejected
        maxChildNodes: 1000,

        // Collection name for the queue
        collection: 'zone-queue',

        // set to true if you do not want old data to be removed, this also keeps what interrupted
        // GridFS uploads and deletes left behind
        disableGC: false,

        // default zone for any other mail not specified by zone
        defaultZone: 'default',

        // hand the deliveries of an instance that stopped writing heartbeats back to the shared
        // queue, for instanceIds that never come back (a scaled down StatefulSet, a replaced host)
        reclaimGoneInstances: false,
        // how long (ms) an instance has to be silent to be taken for gone, at least 2 minutes
        reclaimGoneInstancesAfter: 5 * 60 * 1000,

        // let any instance retry a deferred delivery instead of only the one that deferred it,
        // so the retry may go out from another instance's IP addresses. A zone can set its own
        retryFromAnyInstance: false,
        // attempts a delivery gets on one instance before it is released to any instance, as
        // greylisting expects retries from the same address; a greylisting response never
        // releases it. An instance that takes back a delivery it released tries another address.
        // A whole number of at least 1, anything else is replaced by 3
        retryFromAnyInstanceAfter: 3,

        // one entry per retry of a deferred delivery: how long to wait before it, in milliseconds.
        // The number of entries is the number of retries, and their sum is how long a delivery is
        // retried before it is bounced, about 48 hours here. A zone can set its own deferTimes.
        // From the environment or the command line give a comma separated list, eg. "60000,300000"
        deferTimes: [
            5 /* 5 */, 7 /* 12 */, 8 /* 20 */, 25 /* 45 */, 75 /* 2h */, 120 /* 4h */, 240 /* 8h */, 240 /* 12h */, 240 /* 16h */, 240 /* 20h */, 240 /* 24h */,
            240 /* 28h */, 240 /* 32h */, 240 /* 36h */, 240 /* 40h */, 240 /* 44h */, 240 /* 48h */
        ].map(v => v * 60 * 1000),

        // remove messages from queue if not delivered or bounced before maxQueueTime. Keep it
        // longer than deferTimes adds up to, or a delivery expires before its last retry.
        // A zone can set its own maxQueueTime, 0 disables expiry
        maxQueueTime: 30 * 24 * 3600 * 1000,

        // refuse a message (451 on SMTP, 503 on HTTP) if it takes longer than this (ms) from
        // the start of its upload to the answer, GC keeps a grace of at least twice this.
        // 0 or false turns the limit off, which is the default
        maxIntakeTime: 0,
        // how long (ms) a zone stays marked empty after a delivery request found nothing to send in it,
        // requests for a zone marked empty are answered without a MongoDB query
        emptyZoneCacheTtl: 5 * 1000,

        // how long (ms) a sender connection waits before asking for a delivery again after it got none,
        // every request for a zone that is not marked empty is a MongoDB query
        emptyQueuePollInterval: 1000,
        // a delivery that failed for good is kept until its bounce is queued. If its bounce still
        // cannot be queued this long after the delivery failed, it is removed without a bounce
        bounceRetryTime: 24 * 3600 * 1000,

        // send a bounce for a delivery the garbage collector removes after maxQueueTime. Set to
        // false to remove expired deliveries without one, as older versions did
        bounceExpired: true,

        // where the zonemta_pickup_delay_buckets and zonemta_deferred_age_buckets gauges are
        // reported: 'auto' only where queueServer.enabled is false, true or false to force it
        backlogMetrics: 'auto',
        // how often (ms) these gauges are updated, each update queries the queue
        backlogMetricsInterval: 60 * 1000,

        // log every poll query from queue
        logQueuePolling: false
    },

    // plugin files to load into ZoneMTA, relative to ./plugins folder
    // use "core/{name}" to load built-in modules or "modules/{name}" to load
    // modules installed from npm
    plugins: {
        'core/example-plugin': false,

        // Make sure messages have all required headers like Date or Message-ID
        'core/default-headers': {
            enabled: ['*'],

            // which interfaces to allow using routing headers like X-Sending-Zone
            allowRoutingHeaders: ['api', 'bounce'],

            // Add missing headers (Message-ID, Date, etc.)
            addMissing: ['message-id', 'date'],

            // If true then delay messages according to the Date header. Messages can be deferred up to 1 year.
            // This only works if the Date header is higher than 5 minutes from now because of possible clock skew
            // This should probably be a separate plugin
            futureDate: false,

            // add X-Originating-IP header
            xOriginatingIP: true
        },

        // If authentication is enabled (config.smtpInterfaces.feeder.authentication is true) then make a HTTP
        // request with Authorization:Basic header to the specified URL. If it succeeds (HTTP response code 200),
        // the the user is considered as authenticated. A 4xx response rejects the credentials (535), no response,
        // a 5xx response or a 408, 425 or 429 response fails the attempt as temporary (454)
        'core/http-auth': {
            enabled: false, // 'receiver'
            url: 'http://localhost:12080/test-auth',
            // ms without an answer before the attempt fails as temporary (454)
            timeout: 5000
        },

        // Validate message dropped to the API
        'core/api-send': {
            enabled: false, // 'main'
            // How many recipients to allow per message when sending through the API
            maxRecipients: 100
        },

        // If enabled then checks message against a ClamD server
        'core/clamav': {
            enabled: false, // 'receiver',
            port: 3310,
            host: '127.0.0.1',
            interfaces: ['feeder'], // use ['*'] to scan messages from all interfaces
            ignoreOrigins: [], // a list of source IP addresses to ignore virus results for
            // if true then a message clamd could not scan (not reachable, timed out) is refused with
            // 451 instead of accepted unscanned
            deferOnError: false
        },

        // If enabled then checks message against a Rspamd server. With Rspamd in use, leave the antivirus
        // plugins of ZoneMTA disabled and configure the scanners in Rspamd's antivirus module instead:
        // ZoneMTA then sends each message out for scanning only once
        'core/rspamd': {
            // 'receiver' scans SMTP mail; 'main' pings Rspamd for /ready and scans 'api' and 'bounce' when they
            // are in interfaces
            enabled: false, // ['receiver', 'main'],
            // SMTP interface names, 'api' for the HTTP API, 'bounce' for the bounces ZoneMTA generates itself
            // (both in the 'main' context). ['*'] matches all of them, bounces included. Add 'api' when
            // core/api-send is enabled. A trusted host that must skip the scan entirely connects to an SMTP
            // interface not listed here; to scan it without acting on the verdict, whitelist its IP in Rspamd
            // instead
            interfaces: ['feeder'],
            url: 'http://localhost:11333/checkv3', // Rspamd /checkv3 endpoint
            // a Unix socket, e.g. '/run/rspamd/normal.sock', used in place of the host and port of url
            socket: '',
            tcpKeepAlive: true,
            verifyCertificate: true, // false accepts any certificate from an https:// url
            userAgent: 'zone-mta', // sent as User-Agent with /<ZoneMTA version> appended
            zstd: {
                // compress the message and decompress the reply with zstd, needs Node.js with zlib zstd support
                enabled: true,
                // higher levels barely shrink base64 of already compressed attachments, which is most of the
                // bytes of a large message, and cost more CPU and memory per message being received
                level: 3
            },
            // ms: TCP connect, TLS handshake, Rspamd not reading what is written, Rspamd silent once the
            // message is sent, and the whole request
            timeout: { connect: 3000, ssl: 3000, write: 30000, read: 60000, total: 100000 },
            mtaName: '', // sent as the MTA name, the hostname when empty
            // name of an entry of Rspamd's settings module, sent as settings_id when not empty. With settings
            // for the message as well, Rspamd applies those in its place and keeps the id only to choose the
            // symbols limited to it
            settingsId: '',
            // Rspamd settings sent with every scan when not empty, see https://docs.rspamd.com/configuration/settings
            settings: {},
            // merged into settings by authenticated login, objects merged and arrays replaced, in this order:
            // 'example.com' (the domain and its subdomains, parent first), '@example.com' (that domain only),
            // then the whole login as is, 'user@example.com' or 'user' when it has no domain
            settingsByUser: {},
            // Collects the whole message before the scan, so a refused message is never stored. Without
            // it the message streams to Rspamd and the queue at once
            buffer: {
                enabled: true,
                memory: {
                    // bytes of one message kept in memory, a larger one moves to tmpDir
                    messageSize: 4 * 1024 * 1024,
                    // bytes held in memory by one process, so smtpInterfaces.*.processes times this per instance
                    limits: { enabled: true, total: 256 * 1024 * 1024 }
                },
                tmpDir: {
                    // without it everything stays in memory
                    enabled: true,
                    path: '', // defaults to the system temp directory
                    filePrefix: 'zonemta-rspamd-',
                    // the master removes files with filePrefix a crash left behind, once unchanged for 1.5 times
                    // timeout.total
                    autoCleanUp: true,
                    // bytes of temp files of one process, so smtpInterfaces.*.processes times this per instance,
                    // and the free space path must keep
                    limits: { enabled: true, total: 5 * 1024 * 1024 * 1024, minFreeBytes: 256 * 1024 * 1024, minFreePercent: 20 }
                }
            },
            // headers from Rspamd that are used to pick the sending zone (zones.*.routingHeaders) but are not
            // added to the message
            routeOnlyHeaders: [],
            // Answer a failed scan with responses.failedScan; false accepts the message unscanned. A message
            // larger than Rspamd's max_message (50 MiB by default) fails the scan, so keep
            // smtpInterfaces.*.maxSize and api.maxBodySize within it
            deferFailedScan: true,
            // with deferFailedScan, the master pings Rspamd and reports it in /ready
            readiness: {
                interval: 1000,
                // e.g. 'http://localhost:11333/ping', used as is; when empty, /ping where scans go: through
                // socket when it is set, else on the host and port of url
                url: ''
            },
            // "<code> <status> <message>"; Rspamd's messages.smtp_message replaces the message of reject and
            // tempfail. Of Rspamd's actions reject and soft reject are refused, discard drops the message, any
            // other action accepts it
            responses: {
                reject: { code: 554, status: '5.7.1', message: 'Spam message rejected' },
                tempfail: { code: 451, status: '4.7.1', message: 'Try again later' }, // soft reject
                failedScan: { code: 451, status: '4.3.0', message: 'Try again later' },
                noRoom: { code: 452, status: '4.3.1', message: 'Insufficient system storage' },
                noRoomAtConnect: { code: 421, status: '4.3.1', message: 'Insufficient system storage, try again later' },
                tmpWriteFailed: { code: 451, status: '4.3.0', message: 'Try again later' }
            }
        },

        // Rewrite MAIL FROM address using SRS
        'core/srs': {
            enabled: false, // 'sender', // rewriting is handled in the sending phase
            // secret value for HHH hash
            secret: 'a cat',
            // which domain name to use for the rewritten addresses
            rewriteDomain: 'example.com',
            // which addresses to not rewrite (in addition to addresses for rewriteDomain)
            excludeDomains: ['blurdybloop.com']
        },

        // Send bounce message to the sender
        'core/email-bounce': {
            enabled: 'main',
            // From: address for the bounce emails
            mailerDaemon: {
                name: 'Mail Delivery Subsystem',
                // [HOSTNAME] will be replaced with the hostname that was used to send this message
                address: 'mailer-daemon@[HOSTNAME]'
            },
            disableInterfaces: ['forwarder'], // do not bounce messages from this interface
            sendingZone: 'bounces',
            // X-<appName>-Queue-ID and X-<appName>-Sender in the delivery report: letters, digits and hyphens
            appName: 'ZoneMTA',

            // Send a warning email about delayed delivery
            delayEmail: {
                enabled: true,
                after: 3 * 3600 * 1000 // 3h
            },

            zoneConfig: {
                // specify zone specific bounce options
                myzonename: {
                    // if true then ignore this block, revert to default
                    disabled: true,
                    // if not set then default mailerDaemon config is used
                    mailerDaemon: {
                        name: 'Mail Delivery Subsystem',
                        // [HOSTNAME] will be replaced with the hostname that was used to send this message
                        address: 'mailer-daemon@[HOSTNAME]'
                    },
                    // use same queue for handling bounces as for the original message
                    // if not set then default queue is used
                    sendingZone: 'myzonename',
                    // if not set then default appName is used
                    appName: 'ZoneMTA'
                }
            }
        },

        // POST bounce data to a HTTP URL
        'core/http-bounce': {
            enabled: false, // 'main'
            // An url to send the bounce information to
            // Bounce notification would be a POST request with the following form fields:
            //   id=delivery id
            //   to=recipient address
            //   returnPath=envelope FROM address
            //   response=server response message
            //   fbl=the value from X-Fbl header
            // If bounce reporting fails (non 2xx response), the notification is retried a few times during the next minutes
            url: 'http://localhost:12080/report-bounce'
        },

        // Calculate and log md5 hashes for all image/* and application/* attachments. Attachment info with the hash
        // is added to the envelope object, so you can also screen messages against some specific attachments.
        // This adds some CPU load as attachments need to be decoded and md5 hashes,
        // so increase smtpInterfaces.*.processes count to handle the increased load
        // Example: 15872511b0d000c239 ATTACHMENT name="photo-02.jpg" type="image/jpeg" size=1922193 md5=6e0a1c5a2276f7afca68ec7ee4c3200c
        'core/image-hashes': false, // 'receiver',

        // Sign outbound messages with DKIM
        'core/dkim': {
            enabled: false, //'sender',
            // Domain name in the dkim signature. Leave blank to use the domain of From: address
            domain: 'example.com',
            // If true then uses the same key to add a signature for the hostname of the outbound IP address
            signTransportDomain: true,
            // Selector value in the dkim signature
            selector: 'test',
            // Key location
            path: '/path/to/private/key.pem',
            // Headers to sign instead of default one
            headerFields: [],
            // Adds additional header to sign beside to the default one
            additionalHeaderFields: [],
            // Adds the signature timestamp, for default value see below
            addSignatureTimestamp: false,
            // Time validity of the signature given in seconds, for default value see below
            signatureExpireIn: 0
        },

        // Make sure messages have all required headers like Date or Message-ID
        'core/delivery-loop': {
            enabled: ['receiver', 'main'],

            // Reject messages with higher Received count
            maxHops: 35
        }
    },

    // You can define multiple listening SMTP interfaces, for example one for port 465, one for 587 etc
    smtpInterfaces: {
        // SMTP relay server that accepts messages for the outgoing queue
        feeder: {
            enabled: true,

            // should it use HAProxy PROXY protocol?
            useProxy: false,

            port: 2525,

            // how many processes to spawn
            processes: 2,

            // max message size in bytes
            maxSize: 30 * 1024 * 1024, // 30 MB

            // an oversized message is still read to the end so the client gets the 552,
            // but past maxSize times this factor the connection is closed
            maxSizeDrainFactor: 2,

            // bind to localhost only
            host: '127.0.0.1',

            // Set to false to not require authentication
            // If authentication is enabled then you need to set up an authentication hook,
            // otherwise any username is considered as valid
            authentication: false,

            // if true then do not show version number in SMTP greeting message
            disableVersionString: false,

            // How many recipients to allow per message. This data is handled in batch,
            // so allowing too large lists of recipients might start blocking the thread.
            // 1000 or less recommended but can go up to tens of thousands if needed
            // (you do need to increase the allowed memory for the v8 when using huge recipient lists)
            maxRecipients: 1000,

            // set to true to see the full SMTP transaction log (including AUTH payloads)
            // 4xx/5xx responses sent by the SMTP server are logged at info regardless of this setting
            logger: false,

            starttls: false, // set to true to enable STARTTLS (port 587)
            secure: false // set to true to start in TLS mode (port 465)

            // define keys for STARTTLS/TLS
            /*
            key: './keys/private.key',
            cert: './keys/server.crt'
            */
            /*
                // Additionally you can use the options listed in SMTPServer docs:
                // https://nodemailer.com/extras/smtp-server/#step-3-create-smtpserver-instance
                hideSTARTTLS: true,
                hide8BITMIME: true,
                useXClient: true,
                ...
             */
        }
    },

    dns: {
        // Cache lookup results in Redis. Set to false if using default DNS server
        caching: true,
        cacheTTL: 600, // ttl of cached dns keys in seconds (only applies if caching:true)

        // Sets DNS servers to use for resolving MX/A/AAAA records. If not set
        // then default nameservers are used. IP addresses only!
        //
        //nameservers: ['127.0.0.1'],
        //nameservers: ['8.8.8.8', '8.8.8.4'],
        //nameservers: ['1.1.1.1'],
        nameservers: false,

        // If true, then do not allow sending to MX servers in localhost or private IP range
        blockLocalAddresses: false,

        // If true, then do not allow sending to MX servers in reserved special-purpose
        // ranges, including future-use, documentation, benchmarking and AMT ranges
        blockReservedNetworks: false
    },

    mtaSts: {
        enabled: true
    },

    // Simple HTTP server for fetching info about messages
    api: {
        port: 12080,
        // bind to localhost only
        host: '127.0.0.1',
        // domain name to access the API server
        hostname: 'localhost',

        // if true, allow posting message data in Nodemailer format to /send
        maildrop: true,

        // Maximum HTTP request body size in bytes. Set to 0 for no limit.
        maxBodySize: 50 * 1024 * 1024, // 50 MiB

        // hardcoded user credentials for the example authentication URL 'http://localhost:12080/test-auth'
        user: 'zone', // username for the static example auth url
        pass: 'test', // password for the static example auth url

        // HTTP Basic Auth for the API. When enabled, every route except /health and /ready requires these
        // credentials, /metrics included. The API refuses to start with it enabled and no credentials set
        basicAuth: {
            enabled: false,
            user: '',
            pass: ''
        }
    },

    // Data channel server for retrieving info about messages to be delivered
    queueServer: {
        // Set to false to disable any queue processing. Server would accept messages but would not send anything.
        // The server itself keeps running, receiver processes store messages through it. If no
        // SMTP interface is enabled either, the server does not listen at all
        enabled: true,
        port: 12081,
        // bind to localhost only
        host: '127.0.0.1',
        // this is where the clients connect to
        hostname: 'localhost'
    },

    log: {
        // silly, verbose, info, error
        level: 'info',
        // set to true to see outgoing SMTP transaction log
        queue: false,
        remote: false,

        gelf: {
            enabled: false,
            component: 'mta',
            options: {
                graylogPort: 12201,
                graylogHostname: '127.0.0.1',
                connection: 'lan'
            }
        }
        /*
        // emit structured log information over UDP, this can be used by ZMTA Webadmin
        remote: {
           protocol: 'udp4',
           host: false,
           port: 31239
        }*/
    },

    // General DKIM settings
    dkim: {
        // If DKIM signing is turned on then body hash is calculated for every message,
        // even if there is no key available for this sender
        enabled: true,
        // Set default hash for the DKIM signature, eg. "sha1" or "sha256"
        hashAlgo: 'sha256'
    },

    uploads: {
        // If target is a URL, use this User-Agent identifier with /<ZoneMTA version> appended.
        userAgent: 'zone-mta'
    },

    pools: {
        default: [
            // You can set a list of interfaces here. If there are no IPv4 interfaces defined, then
            // a default interface of {address:'0.0.0.0', name: os.hostname()} is used
            /*

            // pool entry can be just an IPv4 or IPv6 address
            '1.2.3.4', // local address to bind to

            // for more specific settings, use the object form
            {
                // Local address to bind to
                address: '1.2.3.4',
                // Optional hostname to be used in EHLO/HELO commands, if not set then PTR of address is used
                name: 'mta.example.com',
                // Optional ratio value. A scale between 0 and 1, this indicates how much
                // of the load this ip should handle.
                // By default all messages are shared equally between different addresses
                ratio: 1 / 10
            }
             */
        ]
    },

    // Sending Zone definitions
    // Every Sending Zone can have multiple IPs that are rotated between connections
    zones: {
        // example default zone
        default: {
            // you can override the SMTP port for testing
            //port: 25,

            // If true then tries IPv6 addresses first when connecting to MX
            preferIPv6: false,

            // If true then does not resolve IPv6 addresses even if these exist.
            // Use it if you can not use IPv6
            ignoreIPv6: true,

            // If true then this instance routes and queues messages for this zone but runs no
            // sender processes for it, delivery is left to other instances that share the database
            disabledDelivery: false,

            // How many child processes to run for this zone
            processes: 1,
            // How many parallel connections to open for this Sending Zone per process.
            // Local IP addresses from the pool are randomly distributed between
            // the connections.
            connections: 10,

            // Let any instance retry a deferred delivery of this zone, overrides queue.retryFromAnyInstance
            // retryFromAnyInstance: true,
            // retryFromAnyInstanceAfter: 3,
            // Retry schedule and queue lifetime for this zone instead of queue.deferTimes and
            // queue.maxQueueTime. Each deferTimes entry is one retry, so this schedule retries 4
            // times over 2h45m and then bounces; maxQueueTime 0 disables expiry
            // deferTimes: [5 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 2 * 3600 * 1000],
            // maxQueueTime: 24 * 3600 * 1000,

            // Throttling applies per connection in a process
            // throttling: '100 messages/second', // max messages per minute, hour or second

            // Define address:name pairs (both IPv4 and IPv6) for outgoing IP addresses
            // This allows you to use different IP addresses for different messages:
            // For example, if you have 5 IP's listed and you open 5 parallel
            // connections against a domain then each of these seems to originate
            // from a different IP address (assuming you can locally bind to these addresses)
            pool: 'default',

            // Default connection cache settings
            // Connections are cached per process.
            // Connections are cached by 'Zone-Sending-IP' + 'To-Domain' + 'MX-Port'
            connectionCache: {
                ttl: 5, // how long should a connection kept open. Given in seconds
                reuseCount: 100 // how often should a connection be reused
            }

            // Use next MTA instead of actual MX
            /*
            host: 'smtp.ethereal.email',
            port: 587,
            auth: {

                user: 'jzzluvyzi6hdb5r3@ethereal.email',
                pass: 'k6XGxbJc5h4Ny7PgtN'
            }
            */
        },

        // Sending Zone for sending bounce messages
        bounces: {
            preferIPv6: false,
            ignoreIPv6: true,
            connections: 1,
            processes: 1,
            // zone specific logging
            //logger: true,
            //logLevel: 'silly'

            // * send through next MTA instead of MX
            // port: 587,
            // host: 'smtp.gmail.com',
            // auth: { // optional
            //    user: 'username@gmail.com',
            //    pass: 'ssssss'
            //}
            pool: 'default'
        }
        /*
        loopback: {
            // Another example for a Sending Zone. You probably do not want to use this
            // unless you want all messages to be blocked
            port: 25,
            preferIPv6: false,
            ignoreIPv6: true,
            connections: 1,
            processes: 1,
            // use all IP addresses provided by this network interface
            interface: 'lo0',
            // All messages that are sent from @localhost addresses are routed through
            // this Sending Zone by default
            senderDomains: ['localhost']
        },
        gmail: {
            port: 25,
            preferIPv6: true,
            ignoreIPv6: false,
            connections: 1,
            processes: 1,
            // zone specific logging
            logger: true,
            logLevel: 'silly',
            // If zone is not specified then use this zone as default for the following recipient domains
            recipientDomains: ['gmail.com', 'kreata.ee'],
            routingHeaders: {
                // use this zone by default if the message includes the following header
                'x-user-id': '123'
            }
        }
        */
    },

    blacklist: {
        // when an IP is blacklisted then disable using this ip for a domain for the next ttl ms
        // entries are stored in MongoDB, a restart keeps them; list and delete them with the /blacklist API
        ttl: 1 * 60 * 60 * 1000
    },

    // Domain specific configuration
    // Where "domain" means the domain part of an email address
    domainConfig: {
        // default is required
        default: {
            // How many parallel connections per Sending Zone to use against a recipient domain
            maxConnections: 5,
            // blacklisted IP addresses that should not be used to send mail to this specific server
            disabledAddresses: []
        }
        /*
        'test.tahvel.info': {
            maxConnections: 5
        },
        'hot.ee': {
            maxConnections: 5,
            disabledAddresses: ['127.0.0.1'],
            // domain specific DNS options that override zone and general DNS options
            dnsOptions: {
                preferIPv6: true,
                ignoreIPv6: false
            }
        }
        */
    },

    // Bounce rules file path
    bouncesFile: path.join(__dirname, 'bounces.txt'),

    pluginsPath: './plugins',
    corePluginsPath: './plugins'
};
