# Changelog

## [3.13.0](https://github.com/zone-eu/zone-mta/compare/v3.12.0...v3.13.0) (2026-12-17)


### Features

* add health and readiness endpoints to the API ([#598](https://github.com/zone-eu/zone-mta/issues/598)) ([91270ac](https://github.com/zone-eu/zone-mta/commit/91270ac7d9ba3b55a63a4b9a92ded9eec1e44a35))
* deferTimes globally and per zone, add maxQueueTime per zone ([#571](https://github.com/zone-eu/zone-mta/issues/571)) ([e28f578](https://github.com/zone-eu/zone-mta/commit/e28f578cb7f1f5a89f515acce6f8ac6a80b775cd))
* let any instance retry a deferred delivery ([#572](https://github.com/zone-eu/zone-mta/issues/572)) ([1ead9d0](https://github.com/zone-eu/zone-mta/commit/1ead9d0d588aeb4ea6f63a69db60dab319b13143))
* make the app name in DSN extension fields configurable ([#591](https://github.com/zone-eu/zone-mta/issues/591)) ([7340c2b](https://github.com/zone-eu/zone-mta/commit/7340c2b9f0086f61b239e8bf94c5fa6d5528e5c8))
* **metrics:** choose where the backlog gauges run and read deferred rows from an index ([5a53b68](https://github.com/zone-eu/zone-mta/commit/5a53b68d96cd960c02bf8c739de5e1e597fad7be))
* **metrics:** report how long deferred deliveries have been queued ([#581](https://github.com/zone-eu/zone-mta/issues/581)) ([5237acf](https://github.com/zone-eu/zone-mta/commit/5237acfaca03222b731203ae5677c8351687526d))
* **metrics:** report how long due deliveries wait to be picked up ([#579](https://github.com/zone-eu/zone-mta/issues/579)) ([17f3225](https://github.com/zone-eu/zone-mta/commit/17f322579bb143155462ede75d4a1899809ecd2c))
* option to leave the authenticated sender out of the Received header ([#589](https://github.com/zone-eu/zone-mta/issues/589)) ([d73d11e](https://github.com/zone-eu/zone-mta/commit/d73d11edbbfe4b0d90b4066fa13cb8749010400e))
* optional HTTP Basic Auth on every API route ([#599](https://github.com/zone-eu/zone-mta/issues/599)) ([747dfb5](https://github.com/zone-eu/zone-mta/commit/747dfb5407c48932310bc2ec381308bf4cde182a))
* **plugins:** app:ready and app:shutdown hooks in the master process ([7dcc739](https://github.com/zone-eu/zone-mta/commit/7dcc739940946945ce37346997f1bbd3777eacd5))
* **queue:** add queue.bounceExpired to turn off bounces for expired deliveries ([4cfc090](https://github.com/zone-eu/zone-mta/commit/4cfc09064747263f45b41db29b21d1a3a31d3e1b))
* **queue:** make the empty-queue polling timings configurable ([#594](https://github.com/zone-eu/zone-mta/issues/594)) ([92e0ac8](https://github.com/zone-eu/zone-mta/commit/92e0ac827be5534160e220c17dfafd0918a30d91))
* **queue:** make the GridFS chunk size configurable ([#592](https://github.com/zone-eu/zone-mta/issues/592)) ([19ee328](https://github.com/zone-eu/zone-mta/commit/19ee3286b829144ac32e4dab22ca9ed98b0b5403))
* **queue:** make the MIME part limit configurable ([#593](https://github.com/zone-eu/zone-mta/issues/593)) ([b85f04f](https://github.com/zone-eu/zone-mta/commit/b85f04f3adb5a942ccc43f972c28d1b4c5d6c0fe))
* **sending-zone:** add disabledDelivery to queue a zone without delivering it ([#580](https://github.com/zone-eu/zone-mta/issues/580)) ([6fcc439](https://github.com/zone-eu/zone-mta/commit/6fcc43962cb8a4a94f7b2030f384035e4b1301ab))
* store the blacklist in MongoDB and let the API delete entries ([#583](https://github.com/zone-eu/zone-mta/issues/583)) ([91b4505](https://github.com/zone-eu/zone-mta/commit/91b45052a9ab055f097c9afda6de813110eab865))


### Bug Fixes

* accept the suppression list entry ID in the DELETE query string ([#551](https://github.com/zone-eu/zone-mta/issues/551)) ([a17f87c](https://github.com/zone-eu/zone-mta/commit/a17f87c556cd6f801c35184f252a3613310a3805))
* **api:** own Basic Auth credentials checked before parsing, and no crash on a handler error ([b8929e8](https://github.com/zone-eu/zone-mta/commit/b8929e857e804b02daa88835dc1971e4cbaf4186))
* **api:** refuse to start with an api.basicAuth setting it does not understand ([8920da3](https://github.com/zone-eu/zone-mta/commit/8920da3f23168e73b7cf0867af634c3e883fbfbb))
* **api:** report not ready while MongoDB or Redis is unreachable ([dc614b2](https://github.com/zone-eu/zone-mta/commit/dc614b202707d9e380987c0de1c25f8259b24cda))
* **blacklist:** share entries across instances and refuse an unfiltered delete ([daba375](https://github.com/zone-eu/zone-mta/commit/daba375cac4256e90a18bfcc9828d9e0de84cc34))
* **bounce:** queue the DSN of a failed delivery only once ([e70cf02](https://github.com/zone-eu/zone-mta/commit/e70cf022151bc41f8f68c1306ba08ccd6be9ec31))
* **bounce:** report a delivery expired by maxQueueTime as 5.4.7 ([a561960](https://github.com/zone-eu/zone-mta/commit/a561960009ab3a2b239b9f20f13ef96db5fae40c))
* **bounces:** classify spamcop listings without www and the Outlook DMARC rejection ([4942665](https://github.com/zone-eu/zone-mta/commit/4942665993b57ce88f42149e38533b4c145786dc))
* **bounces:** send no bounce for messages that ask for no non-delivery report ([a409742](https://github.com/zone-eu/zone-mta/commit/a40974263d7b08db2a67f3f86b282ec93323d3bc))
* **clamav:** wait for the verdict before the message goes on, deferOnError option ([ada623c](https://github.com/zone-eu/zone-mta/commit/ada623caa09366994878fde565020cfe24421eba))
* **config:** parse deferTimes and maxQueueTime given as text, warn about unusable values ([741f269](https://github.com/zone-eu/zone-mta/commit/741f269fb89d46e5e78a12de0f018302774e786d))
* **email-bounce:** reject malformed status codes and appName characters, keep the feeder greeting ([8c8d3bc](https://github.com/zone-eu/zone-mta/commit/8c8d3bc3188ab902fb105395c3e0dbf6c9fed132))
* exit the sender child after a failed queue command ([#556](https://github.com/zone-eu/zone-mta/issues/556)) ([f927b57](https://github.com/zone-eu/zone-mta/commit/f927b57208a1f4eefc7a05a201efda73fed59332))
* flush log events before a process exits, and report child crashes ([#558](https://github.com/zone-eu/zone-mta/issues/558)) ([f80afcc](https://github.com/zone-eu/zone-mta/commit/f80afcce2c0c8526b6377e1654da0a3ac7f5807b)), closes [#555](https://github.com/zone-eu/zone-mta/issues/555)
* **gridfs:** accept a chunk size from 64 KiB to 4 MiB only ([5e8aee8](https://github.com/zone-eu/zone-mta/commit/5e8aee83ee3d42e5ed2cb9e2a22e1e12a58833a7))
* **gridfs:** clear the delete marker when a release keeps the body ([77a91f6](https://github.com/zone-eu/zone-mta/commit/77a91f668f0b407e82738e2bcbb8fa5e48389513))
* **gridfs:** delete chunks that land after an upload lost its marker ([64f21d0](https://github.com/zone-eu/zone-mta/commit/64f21d0b1f754bc67e044c80fdf6bf4a8404e305))
* **gridfs:** do not collect pending markers when queue.disableGC is set ([7273d76](https://github.com/zone-eu/zone-mta/commit/7273d769633a703830b000c6c5f933ee0e8e8e34))
* **gridfs:** keep old bodies that are still arriving or queued in the age-based GC ([702c09b](https://github.com/zone-eu/zone-mta/commit/702c09bd2f82bdaf12b56f431d6e05eb8ab81621))
* **gridfs:** set and compare marker deadlines by the MongoDB server clock ([e6a0110](https://github.com/zone-eu/zone-mta/commit/e6a0110535acfb934f80ef7678effddf65155091))
* **gridfs:** turn queue.maxIntakeTime off by default and validate it ([c4598d8](https://github.com/zone-eu/zone-mta/commit/c4598d8f60c26461d10a5c82a989ff800b1136da))
* **http-auth:** answer 454 when the auth backend throttles or times out ([b0f4859](https://github.com/zone-eu/zone-mta/commit/b0f485993a3b1a9184e1993585384e6e04ee703e))
* keep a failed delivery queued until its bounce is queued ([#567](https://github.com/zone-eu/zone-mta/issues/567)) ([ebc90bb](https://github.com/zone-eu/zone-mta/commit/ebc90bb2b3f54a608a4aa98dae5c9aa1bbdcf61c))
* log the remote port in remotelog entries ([#597](https://github.com/zone-eu/zone-mta/issues/597)) ([01461ad](https://github.com/zone-eu/zone-mta/commit/01461ad75c208f0dd5037ff9f80de982cef1f5d0))
* log the source address of a delivery that failed to connect ([#559](https://github.com/zone-eu/zone-mta/issues/559)) ([087cc06](https://github.com/zone-eu/zone-mta/commit/087cc06ad7100cc64bc5f5fd8708530d254ce6ef))
* **log:** write each log line with a single write ([#540](https://github.com/zone-eu/zone-mta/issues/540)) ([a96244b](https://github.com/zone-eu/zone-mta/commit/a96244b1f22550e988ee1d185f13c4d6be2385c4)), closes [#334](https://github.com/zone-eu/zone-mta/issues/334)
* **mail-drop:** reject a message over a MIME structure limit with 552 ([ed1e2eb](https://github.com/zone-eu/zone-mta/commit/ed1e2ebe1825f88d2a0e1908000379623042d48c))
* make interrupted GridFS uploads and deletes recoverable ([#516](https://github.com/zone-eu/zone-mta/issues/516)) ([f8d7a06](https://github.com/zone-eu/zone-mta/commit/f8d7a066378ed7c37dfb304083eae81a12255442))
* **metrics:** let the planner pick the deferred_age index instead of forcing it ([6c245fa](https://github.com/zone-eu/zone-mta/commit/6c245fa73ccfc3e61c363748ba9d0ce411212ecf))
* order the claim index so shift skips rows it cannot claim ([#584](https://github.com/zone-eu/zone-mta/issues/584)) ([ecc651d](https://github.com/zone-eu/zone-mta/commit/ecc651d3697f997db53ba323ab463fc2678bae62))
* **plugins:** warn and name the plugin when loading stalls ([79f31f3](https://github.com/zone-eu/zone-mta/commit/79f31f3efa5304f088074ba1b16fa19ac453ce47))
* **queue-server:** do not listen when nothing on the instance needs it ([e47587d](https://github.com/zone-eu/zone-mta/commit/e47587d66c307459dd619a8fcfaad169d12fdf21))
* **queue-server:** keep accepting mail when queue processing is disabled ([#578](https://github.com/zone-eu/zone-mta/issues/578)) ([f123334](https://github.com/zone-eu/zone-mta/commit/f123334f54ad218c12ea2a2fc6a769d9829f072e))
* **queue-server:** release a delivery found after its client disconnected ([4919853](https://github.com/zone-eu/zone-mta/commit/49198531308ef9da6da85553da9ca98d297e619a))
* **queue-server:** release the domain lock of a delivery deleted mid-flight ([#596](https://github.com/zone-eu/zone-mta/issues/596)) ([28fa40e](https://github.com/zone-eu/zone-mta/commit/28fa40ec869e4c5d382795cd690be6a57d98b446))
* **queue-server:** release the pooled connections of a sender that exits ([#595](https://github.com/zone-eu/zone-mta/issues/595)) ([e8f47f0](https://github.com/zone-eu/zone-mta/commit/e8f47f0c1f46a5e7449adc0c5f0fb33ff7bc2e3a))
* **queue:** add the reordered claim index as search_next_v2, drop index rebuild machinery ([76f4843](https://github.com/zone-eu/zone-mta/commit/76f4843d15b661b202a68a084a327c96a712b03c))
* **queue:** do not claim deliveries for a domain that blocks every pool address ([2eb0315](https://github.com/zone-eu/zone-mta/commit/2eb0315683f53f71f4f13a23f783bbf5dd5f149a))
* **queue:** drop a failed delivery whose bounce cannot be queued within bounceRetryTime ([d949545](https://github.com/zone-eu/zone-mta/commit/d949545662029b3947e37c3eb2035ddf7df18aa2))
* **queue:** keep the default MIME part limit for an unusable maxChildNodes ([29748e8](https://github.com/zone-eu/zone-mta/commit/29748e8f9eae65d6c9a3d79d0aa3f4b7fd4bc5f1))
* **queue:** let any instance retry a GC bounce that could not be queued ([0c5f0ab](https://github.com/zone-eu/zone-mta/commit/0c5f0aba49639cc16e8ae784c3c122830e1d534f))
* **queue:** make reclaiming gone instances opt-in and safe against clock skew ([79b4292](https://github.com/zone-eu/zone-mta/commit/79b4292438cf8ff8f64d29c8258a29e893dc0935))
* **queue:** match zones by their lowercased name in the expiry pass ([6d34fc6](https://github.com/zone-eu/zone-mta/commit/6d34fc63ec9812d85885ac41802215bbf4f83424))
* **queue:** read emptyZoneCacheTtl and emptyQueuePollInterval as whole numbers ([a926bfe](https://github.com/zone-eu/zone-mta/commit/a926bfe5b2194b27bc2ba09132e5d25ed1318a93))
* **queue:** refuse a PUSH with a malformed filesId instead of throwing ([941e2cf](https://github.com/zone-eu/zone-mta/commit/941e2cfbe00fc98534948749862a0c9dc7a0083a))
* read the message body only once DATA starts ([#552](https://github.com/zone-eu/zone-mta/issues/552)) ([89ed2ef](https://github.com/zone-eu/zone-mta/commit/89ed2efca80a5a6a44c483f2c70254759a72e746))
* reclaim the deliveries of an instance that is gone ([#569](https://github.com/zone-eu/zone-mta/issues/569)) ([2c0c9c9](https://github.com/zone-eu/zone-mta/commit/2c0c9c9264d39a6da7c775242ddbfa9c7f89dbf4))
* refuse oversized DATA at the limit and cap how much is drained ([#565](https://github.com/zone-eu/zone-mta/issues/565)) ([7232d9f](https://github.com/zone-eu/zone-mta/commit/7232d9f9b53a74a9118256188ca9ca6bebb67d13))
* report the enhanced status code of the reply in the DSN ([#590](https://github.com/zone-eu/zone-mta/issues/590)) ([0df24fe](https://github.com/zone-eu/zone-mta/commit/0df24fe5cc024c40f34ccfd4a99469ab2dea326b))
* send delay notifications from the bounce domain and report the sending host in every DSN ([#553](https://github.com/zone-eu/zone-mta/issues/553)) ([d41db0d](https://github.com/zone-eu/zone-mta/commit/d41db0d3b38ddd994f1239a078f0dc9cb3b466ea))
* send http-auth credentials encoded once and answer 454 when the backend fails ([#560](https://github.com/zone-eu/zone-mta/issues/560)) ([ab13ddb](https://github.com/zone-eu/zone-mta/commit/ab13ddbdade30ecbe906f5b21fdd45547a75be6a))
* send the analyzer's answer when it stops a message mid-DATA ([#562](https://github.com/zone-eu/zone-mta/issues/562)) ([fe34c93](https://github.com/zone-eu/zone-mta/commit/fe34c93d6880ea51ae25f4f5f98dd32060994970))
* **sender:** defer when every MX refuses the session and one did so temporarily ([f98133a](https://github.com/zone-eu/zone-mta/commit/f98133a04881e2cec0ab5d185ad7dc6c84fc88a4))
* **sender:** do not check MTA-STS against the relay host of a zone ([6430249](https://github.com/zone-eu/zone-mta/commit/6430249faac8a2b2bb97fa4e401137671519088f))
* **sender:** keep a STARTTLS failure on one MX from downgrading the next one ([0fd7c26](https://github.com/zone-eu/zone-mta/commit/0fd7c26f099123a13a57eb292c56372c31ffed33))
* **sender:** keep deferring a blacklist response when every pool address is blocked ([e92afc7](https://github.com/zone-eu/zone-mta/commit/e92afc7ae64f0843671c58f0d87e16050a76251f))
* **sender:** log a source address only for deliveries that tried to connect ([10e53d3](https://github.com/zone-eu/zone-mta/commit/10e53d354df065e220fae531c54905e3b0e02465))
* **sender:** log the port that was tried when the connection itself failed ([4f71bee](https://github.com/zone-eu/zone-mta/commit/4f71bee09e9a2b16262a3b3b7fe3cdda0967719f))
* **sender:** name the IPv4 pool host in DSNs when IPv6 has no pool address ([444e661](https://github.com/zone-eu/zone-mta/commit/444e661a60b373d271f2fd82b632c341b9178255))
* **sender:** try at most 20 MX addresses in one delivery attempt ([3a930a3](https://github.com/zone-eu/zone-mta/commit/3a930a3c8312da1150f41dc99fe78bc2171a1dd1))
* **sender:** try every MX before giving up on an SMTP session ([#577](https://github.com/zone-eu/zone-mta/issues/577)) ([0ad9012](https://github.com/zone-eu/zone-mta/commit/0ad90129e9bdf4d97bb1490fe4cff5d65b523fc3))
* **sending-zone:** hand back the deliveries of a zone this instance does not deliver ([65e12f0](https://github.com/zone-eu/zone-mta/commit/65e12f01cb7d7f8e112894978c52927c28fdef21))
* **sending-zone:** match routingHeaders in receiver processes ([#574](https://github.com/zone-eu/zone-mta/issues/574)) ([de88aa2](https://github.com/zone-eu/zone-mta/commit/de88aa2b7b43998d8ae1fa439b2b0dcd9495dd83))
* **sending-zone:** wait for the first block to end when every pool address is blocked ([5f8fc5a](https://github.com/zone-eu/zone-mta/commit/5f8fc5acd7d6fe2b5c4d962881a618fd06cfb9ad))
* **smtp-interface:** answer 421 instead of 550 while the server is closing ([7e25739](https://github.com/zone-eu/zone-mta/commit/7e25739dcda50b963232b477afdcf97181cbce8e))
* **smtp-interface:** answer a fixed 451 for internal DATA errors ([#575](https://github.com/zone-eu/zone-mta/issues/575)) ([3a50308](https://github.com/zone-eu/zone-mta/commit/3a50308af2a73dee7a5dcfe65dc9c4ba6be9c0ad))
* **smtp-interface:** drain a failed message once, also when the store reports the error ([2ac5644](https://github.com/zone-eu/zone-mta/commit/2ac5644897d0bbb9953e3175ed3c85d977476f00))
* **smtp-proxy:** finish closing once every receiver has exited ([3fcf017](https://github.com/zone-eu/zone-mta/commit/3fcf0172153ee7007b7dd7d661d03eab1f63ec21))
* start the SMTP interface of a receiver after its plugins load ([#600](https://github.com/zone-eu/zone-mta/issues/600)) ([4b1f678](https://github.com/zone-eu/zone-mta/commit/4b1f678300a84aa0977d60b2e83654e32e2df4e8))
* stop intake right after a crash and keep the 10s shutdown default ([f9089cf](https://github.com/zone-eu/zone-mta/commit/f9089cf66ba0c1e8a9fd217848c1787e4d2f8866))
* **tls-retry:** recognize a reset during the TLS handshake as nodemailer reports it ([45426b9](https://github.com/zone-eu/zone-mta/commit/45426b9b1b4c7a5c640c6125508a7ec3128d216a))
* unlock the deliveries of a queue client that disconnected ([#557](https://github.com/zone-eu/zone-mta/issues/557)) ([da22651](https://github.com/zone-eu/zone-mta/commit/da22651b2b1ab04c9b092e9a4073ec14371ca66e))
* **zones:** check the retryFromAnyInstance settings ([6da97cf](https://github.com/zone-eu/zone-mta/commit/6da97cfae28c6eb80a4b233c15311e86c5343c85))

## [3.12.0](https://github.com/zone-eu/zone-mta/compare/v3.11.7...v3.12.0) (2026-12-11)


### Features

* **mongo-deps:** migrate to mongo client v7, bump deps ([#548](https://github.com/zone-eu/zone-mta/issues/548)) ([ac932b7](https://github.com/zone-eu/zone-mta/commit/ac932b735b15de7ea477faf24f45f4fca198258a))

## [3.11.7](https://github.com/zone-eu/zone-mta/compare/v3.11.6...v3.11.7) (2026-12-07)


### Bug Fixes

* Add new bounce rules ([#546](https://github.com/zone-eu/zone-mta/issues/546)) ([dbdd4ab](https://github.com/zone-eu/zone-mta/commit/dbdd4abd47774443553ac1448bfb2e4ef6b84f25))
* bump deps ([#543](https://github.com/zone-eu/zone-mta/issues/543)) ([a3b3813](https://github.com/zone-eu/zone-mta/commit/a3b38138d434f10ed1d5cbb3ae7172ad94fd2192))

## [3.11.6](https://github.com/zone-eu/zone-mta/compare/v3.11.5...v3.11.6) (2026-11-17)


### Bug Fixes

* Fix POST upload, add Content-Length, add zone-mta version in http user agent ([#544](https://github.com/zone-eu/zone-mta/issues/544)) ([e55da7e](https://github.com/zone-eu/zone-mta/commit/e55da7e2926cffab5a3f01f6746e93caee1bcde2))

## [3.11.5](https://github.com/zone-eu/zone-mta/compare/v3.11.4...v3.11.5) (2026-10-27)


### Bug Fixes

* **bounces:** defer when the receiving server fails to resolve the sender domain ([#532](https://github.com/zone-eu/zone-mta/issues/532)) ([c948879](https://github.com/zone-eu/zone-mta/commit/c9488795fbb919bb37f4af0c6fcbaaeba178dd15))
* **bounces:** match both Free wordings for the IP block ([#535](https://github.com/zone-eu/zone-mta/issues/535)) ([f59c6e8](https://github.com/zone-eu/zone-mta/commit/f59c6e81f35114ed28ba22b62979b475d9019edf))
* Bump deps, remove grunt-contrib-nodeunit, update tests ([#542](https://github.com/zone-eu/zone-mta/issues/542)) ([22a656c](https://github.com/zone-eu/zone-mta/commit/22a656ce362e60fe05751454211d52ffb81a980f))
* do not discard the whole pooled connection list on reuse ([#533](https://github.com/zone-eu/zone-mta/issues/533)) ([2237ef7](https://github.com/zone-eu/zone-mta/commit/2237ef734d65810fd46c58da26d5a5768a1a442b))
* do not mark a zone empty when a capped domain was filtered out ([#534](https://github.com/zone-eu/zone-mta/issues/534)) ([24b297e](https://github.com/zone-eu/zone-mta/commit/24b297ed5e2cbadd1a8b6e0de291165f9a8d1c81))
* fix @zone-eu/types to 0.1.6 ([#541](https://github.com/zone-eu/zone-mta/issues/541)) ([03452d5](https://github.com/zone-eu/zone-mta/commit/03452d5e9e3c40e59d38c7aed38333272d208d58))
* **mail-drop:** drain the message when the splitter fails ([#537](https://github.com/zone-eu/zone-mta/issues/537)) ([b3f42f8](https://github.com/zone-eu/zone-mta/commit/b3f42f859ab85236ea341e24df9fb9c1dc8429bd))

## [3.11.4](https://github.com/zone-eu/zone-mta/compare/v3.11.3...v3.11.4) (2026-10-05)


### Bug Fixes

* **bounces:** add rules for Free IP block, Microsoft 4.7.65x throttling and spam rejections ([#530](https://github.com/zone-eu/zone-mta/issues/530)) ([9e67ae9](https://github.com/zone-eu/zone-mta/commit/9e67ae970365a25c56fdbdc246645779d6d61fe8))
* **deps:** update libmime to 5.4.7, mailsplit to 5.4.20, mailauth to 7.1.1 and mx-connect to 2.0.2 ([83cbd5c](https://github.com/zone-eu/zone-mta/commit/83cbd5cd210664abce2cb6df15a7a76b26ca52ff))

## [3.11.3](https://github.com/zone-eu/zone-mta/compare/v3.11.2...v3.11.3) (2026-09-27)


### Bug Fixes

* bump deps ([#528](https://github.com/zone-eu/zone-mta/issues/528)) ([0d99161](https://github.com/zone-eu/zone-mta/commit/0d9916186a0e3a250edad383761234799a135792))

## [3.11.2](https://github.com/zone-eu/zone-mta/compare/v3.11.1...v3.11.2) (2026-09-27)


### Bug Fixes

* bump deps ([#526](https://github.com/zone-eu/zone-mta/issues/526)) ([a84aebb](https://github.com/zone-eu/zone-mta/commit/a84aebb9d872ce3bd0b9a8cf4fb95df9a7c746b6))

## [3.11.1](https://github.com/zone-eu/zone-mta/compare/v3.11.0...v3.11.1) (2026-09-24)


### Bug Fixes

* bump deps ([#524](https://github.com/zone-eu/zone-mta/issues/524)) ([f0a7e44](https://github.com/zone-eu/zone-mta/commit/f0a7e44f3c1a8c9c0e918103a21fbc84a2c767ef))
* let an api:mail hook choose its own HTTP status ([#522](https://github.com/zone-eu/zone-mta/issues/522)) ([5a7fa70](https://github.com/zone-eu/zone-mta/commit/5a7fa70d1afd3f13bdc55abd02ab2a6abf0dbd6c))
* pass dbs.mongoOptions through to the MongoClient ([#523](https://github.com/zone-eu/zone-mta/issues/523)) ([5d76baa](https://github.com/zone-eu/zone-mta/commit/5d76baa8c6b16cfab8e2e0e96c6cefe7196cc9df))
* queue-ing message through API errors should not expose internal errors ([#520](https://github.com/zone-eu/zone-mta/issues/520)) ([1e6a32b](https://github.com/zone-eu/zone-mta/commit/1e6a32b2f9453e949bce2f45260532bac9a9ee1b))

## [3.11.0](https://github.com/zone-eu/zone-mta/compare/v3.10.18...v3.11.0) (2026-09-14)


### Features

* bump deps, raise min required nodejs version ([#505](https://github.com/zone-eu/zone-mta/issues/505)) ([3b382c2](https://github.com/zone-eu/zone-mta/commit/3b382c217e996e235bb1b80344f1fdf4e98546b3))


### Bug Fixes

* avoid TypeError in SNICallback when interface logger is disabled ([#504](https://github.com/zone-eu/zone-mta/issues/504)) ([464c0b9](https://github.com/zone-eu/zone-mta/commit/464c0b99327be4304b22f6bc76107c71383cb091))
* bump mx-connect to 1.7.0, add new blockReservedNetworks zone option ([#507](https://github.com/zone-eu/zone-mta/issues/507)) ([66fe8bb](https://github.com/zone-eu/zone-mta/commit/66fe8bb3266bfaee1f4680ea1a75f6bc572c2e8d))
* drain sender and receiver children before shutdown  ([#508](https://github.com/zone-eu/zone-mta/issues/508)) ([bc8f1f9](https://github.com/zone-eu/zone-mta/commit/bc8f1f94d911f42b5aa41a5c6e25dc5e3fbc6e77))
* fix logging when logger is false and 4xx or 5xx smtp errors occur ([#509](https://github.com/zone-eu/zone-mta/issues/509)) ([ba89ec9](https://github.com/zone-eu/zone-mta/commit/ba89ec97803f53c52ad7c88f22466e381ed44f27))
* fix throttling sending 2x messages per tick ([#517](https://github.com/zone-eu/zone-mta/issues/517)) ([0edebd9](https://github.com/zone-eu/zone-mta/commit/0edebd972d3f975d5ecc789e3eecb16a29ee6146))
* guard sockets against async errors during PROXY handoff and refusal ([#514](https://github.com/zone-eu/zone-mta/issues/514)) ([f08e05e](https://github.com/zone-eu/zone-mta/commit/f08e05e5162149ab9cb95fbcadeeea6ad8762c05))
* replace request multipart uploads ([#510](https://github.com/zone-eu/zone-mta/issues/510)) ([37ae98b](https://github.com/zone-eu/zone-mta/commit/37ae98bdb802249a854678a873ca0090bc1d0dd8))

## [3.10.18](https://github.com/zone-eu/zone-mta/compare/v3.10.17...v3.10.18) (2026-07-20)


### Bug Fixes

* bump deps ([#499](https://github.com/zone-eu/zone-mta/issues/499)) ([3ed1bef](https://github.com/zone-eu/zone-mta/commit/3ed1bef7ea54259ed7b02702306f11fdc3af794a))
* classify connect-stage SMTP errors with bounce rules ([#497](https://github.com/zone-eu/zone-mta/issues/497)) ([6710141](https://github.com/zone-eu/zone-mta/commit/6710141c1b479e948f6613eba10f7f20a22b911f))
* honor per-zone blockLocalAddresses in delivery dnsOptions ([#495](https://github.com/zone-eu/zone-mta/issues/495)) ([de4ce0c](https://github.com/zone-eu/zone-mta/commit/de4ce0c7ddad2a30a92039451259e6438095b1ec))
* honour 5xx errors on greeting as reject ([#496](https://github.com/zone-eu/zone-mta/issues/496)) ([ba3af01](https://github.com/zone-eu/zone-mta/commit/ba3af01a536d3fb35792d1bbc17cd4d7f793ff3f))
* repair two broken error paths in the sender ([#498](https://github.com/zone-eu/zone-mta/issues/498)) ([1d9c933](https://github.com/zone-eu/zone-mta/commit/1d9c93384db958f60c43340c17a356328570fa43))
* ZMS-82: Add tls data to outbound remotelog ([#493](https://github.com/zone-eu/zone-mta/issues/493)) ([8602b24](https://github.com/zone-eu/zone-mta/commit/8602b244c483fd961d8aae637ee617553a66453e))

## [3.10.17](https://github.com/zone-eu/zone-mta/compare/v3.10.16...v3.10.17) (2026-05-29)


### Bug Fixes

* ZMS-69: Make logger compatible with nodemailer v8 ([#491](https://github.com/zone-eu/zone-mta/issues/491)) ([c7afcb9](https://github.com/zone-eu/zone-mta/commit/c7afcb9cbb39680a86298c1096c8c6ce0306fe28))

## [3.10.16](https://github.com/zone-eu/zone-mta/compare/v3.10.15...v3.10.16) (2026-05-04)


### Bug Fixes

* Bumped dependencies ([ebe1a8f](https://github.com/zone-eu/zone-mta/commit/ebe1a8fe7c74b7f8b0267f2da73eee9f86a750f1))
* ZMS-4: PAN-279746 fix ([#486](https://github.com/zone-eu/zone-mta/issues/486)) ([675c273](https://github.com/zone-eu/zone-mta/commit/675c27380112af0e41aaa57497aa410f66fd6294))
* ZMS-42: Fix bounce message, add recipient in subject ([#487](https://github.com/zone-eu/zone-mta/issues/487)) ([ceb39f2](https://github.com/zone-eu/zone-mta/commit/ceb39f27b9fea69dba30957e9ff2e7b52731bc36))
* ZMS-47: Fix utf-8 coding issues ([#489](https://github.com/zone-eu/zone-mta/issues/489)) ([08277d8](https://github.com/zone-eu/zone-mta/commit/08277d8facef35066ea4fcdcde07c2c27afddc24))
* ZMS-50: Bump deps and fix utf8 address parsing ([#490](https://github.com/zone-eu/zone-mta/issues/490)) ([1f17f8a](https://github.com/zone-eu/zone-mta/commit/1f17f8a23ca298e1553ac0f518ec72419dc81023))

## [3.10.15](https://github.com/zone-eu/zone-mta/compare/v3.10.14...v3.10.15) (2026-03-12)


### Bug Fixes

* config: make bounce rules file path configurable ([#484](https://github.com/zone-eu/zone-mta/issues/484)) ([c7aff66](https://github.com/zone-eu/zone-mta/commit/c7aff669ac0da2603f359408928476b17e9bd56d))
* ZMS-19: improve gelf logging exception consitency ([#483](https://github.com/zone-eu/zone-mta/issues/483)) ([e1f9569](https://github.com/zone-eu/zone-mta/commit/e1f95698f54c0364e94988a9f2aa4206b52f755a))

## [3.10.14](https://github.com/zone-eu/zone-mta/compare/v3.10.13...v3.10.14) (2026-02-23)


### Bug Fixes

* bump deps, fix mx error logs ([#482](https://github.com/zone-eu/zone-mta/issues/482)) ([34edc3f](https://github.com/zone-eu/zone-mta/commit/34edc3fb0a5e5ed9ee93f670445b890c37403744))
* ZMS-18: improve connecting-to-MX error info ([#480](https://github.com/zone-eu/zone-mta/issues/480)) ([b81a9f2](https://github.com/zone-eu/zone-mta/commit/b81a9f2124d6818c4d343855c2360a1866211365))

## [3.10.13](https://github.com/zone-eu/zone-mta/compare/v3.10.12...v3.10.13) (2026-02-11)


### Bug Fixes

* bump deps ([#478](https://github.com/zone-eu/zone-mta/issues/478)) ([e235773](https://github.com/zone-eu/zone-mta/commit/e235773dd209b77c36fd415346c2873397cc8a71))

## [3.10.12](https://github.com/zone-eu/zone-mta/compare/v3.10.11...v3.10.12) (2026-02-03)


### Bug Fixes

* **logging-gelf:** ZMSA-53: add support for logging errors to gelf ([#476](https://github.com/zone-eu/zone-mta/issues/476)) ([10edf68](https://github.com/zone-eu/zone-mta/commit/10edf68b0ffac0f855bf5e956d8525f25d2c495b))

## [3.10.11](https://github.com/zone-eu/zone-mta/compare/v3.10.10...v3.10.11) (2025-12-15)


### Bug Fixes

* **tls-conf&tls-log:** ZMSA-49: smtp-interface add support for specifying ciphers and seclevel ([#474](https://github.com/zone-eu/zone-mta/issues/474)) ([87f033a](https://github.com/zone-eu/zone-mta/commit/87f033a26e1f5a3d343027708ed803b3f2cbf8a5))

## [3.10.10](https://github.com/zone-eu/zone-mta/compare/v3.10.9...v3.10.10) (2025-12-09)


### Bug Fixes

* **workflows-deps:** ZMSA-46: update workflows, bump deps ([#472](https://github.com/zone-eu/zone-mta/issues/472)) ([af49614](https://github.com/zone-eu/zone-mta/commit/af4961478ebaba91d98d902fc6a376132d9be292))

## [3.10.9](https://github.com/zone-eu/zone-mta/compare/v3.10.8...v3.10.9) (2025-11-24)


### Bug Fixes

* rename ambiguous "id" parameter to "message-id" ([#469](https://github.com/zone-eu/zone-mta/issues/469)) ([c01feb4](https://github.com/zone-eu/zone-mta/commit/c01feb4504b4a57697f9b5901061d16170f90143))
* ZMSA-26: plugins/default.js fix comment - use modules instead of module ([#470](https://github.com/zone-eu/zone-mta/issues/470)) ([8be4eb0](https://github.com/zone-eu/zone-mta/commit/8be4eb055748295b630fac3aeabd20c26ecd547d))

## [3.10.8](https://github.com/zone-eu/zone-mta/compare/v3.10.7...v3.10.8) (2025-11-11)


### Bug Fixes

* add http_parser polyfill ([#465](https://github.com/zone-eu/zone-mta/issues/465)) ([d39e9c3](https://github.com/zone-eu/zone-mta/commit/d39e9c3c0379c01ff903ed2836bc383e0270a533))

## [3.10.7](https://github.com/zone-eu/zone-mta/compare/v3.10.6...v3.10.7) (2025-11-05)


### Bug Fixes

* corePluginsPath fix ([#463](https://github.com/zone-eu/zone-mta/issues/463)) ([6d9af2d](https://github.com/zone-eu/zone-mta/commit/6d9af2d2b684003b57b804350ddbc52cfcde0536))

## [3.10.6](https://github.com/zone-eu/zone-mta/compare/v3.10.5...v3.10.6) (2025-11-05)


### Bug Fixes

* allow to config corePluginsPath ([#461](https://github.com/zone-eu/zone-mta/issues/461)) ([c442b81](https://github.com/zone-eu/zone-mta/commit/c442b815a7b1b6a0901fd9996f38011f77c216fc))

## [3.10.5](https://github.com/zone-eu/zone-mta/compare/v3.10.4...v3.10.5) (2025-11-03)


### Bug Fixes

* ZMS-280: bump deps ([#459](https://github.com/zone-eu/zone-mta/issues/459)) ([63cacbe](https://github.com/zone-eu/zone-mta/commit/63cacbea54346f292c6a916f26e76e1c5b1df852))

## [3.10.4](https://github.com/zone-eu/zone-mta/compare/v3.10.3...v3.10.4) (2025-10-16)


### Bug Fixes

* ZMSA-1: bump deps, update release workflow, scope package ([#456](https://github.com/zone-eu/zone-mta/issues/456)) ([be22053](https://github.com/zone-eu/zone-mta/commit/be22053763f84a85eb72d6cd6f7a87e13f8f2342))

## [3.10.3](https://github.com/zone-eu/zone-mta/compare/v3.10.2...v3.10.3) (2025-10-14)


### Bug Fixes

* **pluginhandler:** move pluginhandler to separate package, update deps ([#455](https://github.com/zone-eu/zone-mta/issues/455)) ([83c27ac](https://github.com/zone-eu/zone-mta/commit/83c27acee6da9e49dad0e797d4f9e512e9cd15ad))
* ZMS-231 use chunkedPassthrough when passing chunks to mailsplit splitter ([#451](https://github.com/zone-eu/zone-mta/issues/451)) ([1040a69](https://github.com/zone-eu/zone-mta/commit/1040a69fcd68a8b1abd28ffec23be80e66d62ff1))

## [3.10.2](https://github.com/zone-eu/zone-mta/compare/v3.10.1...v3.10.2) (2025-08-04)


### Bug Fixes

* bump deps ([#448](https://github.com/zone-eu/zone-mta/issues/448)) ([31421a9](https://github.com/zone-eu/zone-mta/commit/31421a90ed3a240daf68ec092c5d9b78a7a9a593))
* ZMS-247 onConnect hook check if server is already closing, also fix CI/CD ([#450](https://github.com/zone-eu/zone-mta/issues/450)) ([cdab3f2](https://github.com/zone-eu/zone-mta/commit/cdab3f26c79a0bccee591f56142097b6577125a2))

## [3.10.1](https://github.com/zone-eu/zone-mta/compare/v3.10.0...v3.10.1) (2025-03-14)


### Bug Fixes

* **outbound-mta-relay:** Added support for outbound MTA relay ZMS-171 ([e54e0ba](https://github.com/zone-eu/zone-mta/commit/e54e0ba5e00394e6ada894f6c95acc220cf3822c))

## [3.10.0](https://github.com/zone-eu/zone-mta/compare/v3.9.6...v3.10.0) (2024-10-23)


### Features

* add zone name to prometheus ([#422](https://github.com/zone-eu/zone-mta/issues/422)) ([df06cba](https://github.com/zone-eu/zone-mta/commit/df06cba31adb78bb151679a292df0cd947246b4c))


### Bug Fixes

* **bounces:** Require word boundary when matching extended status codes ([#413](https://github.com/zone-eu/zone-mta/issues/413)) ([93b532c](https://github.com/zone-eu/zone-mta/commit/93b532c47c488bf88f6b4bf74199cac8838e4131))
* **DKIM:** Use Mailauth to calculate message body hashes ([9117281](https://github.com/zone-eu/zone-mta/commit/9117281b84d8339062a728624728b6ce03925850))
* **mta-sts:** set MTA-STS as disabled if redis error ZMS-170 ([#425](https://github.com/zone-eu/zone-mta/issues/425)) ([a9d543e](https://github.com/zone-eu/zone-mta/commit/a9d543efb71fe76e9f66c3ea2f46d8010200418d))
* **readme:** ZMS-180 ([cfed6c8](https://github.com/zone-eu/zone-mta/commit/cfed6c89812953c742fdf7b4ab1f33c745db198e))
* **tls:** sender.js will on a tls failure try a delivery with out tls. However on freebsd 13 a misconfigured server may show ([#393](https://github.com/zone-eu/zone-mta/issues/393)) ([530b495](https://github.com/zone-eu/zone-mta/commit/530b495959fdcd2f5585738ddf6e01492754cfa9))
* typos ([#415](https://github.com/zone-eu/zone-mta/issues/415)) ([33c5d28](https://github.com/zone-eu/zone-mta/commit/33c5d284ef0962f3b4f00b453db4ba70fd4fedc8))

## [3.9.6](https://github.com/zone-eu/zone-mta/compare/v3.9.5...v3.9.6) (2024-05-13)


### Bug Fixes

* **deps:** Bumped deps to clear out some security warnings ([3849037](https://github.com/zone-eu/zone-mta/commit/3849037ba0a6a680c4b9a3d2e4bd371c58bc33aa))

## [3.9.5](https://github.com/zone-eu/zone-mta/compare/v3.9.4...v3.9.5) (2024-03-27)


### Bug Fixes

* **api:** Added query argument `includeDisabled` to /zones API endpoint. If `true` returns all zones ([fb826d6](https://github.com/zone-eu/zone-mta/commit/fb826d6de294f23387b1fb4ef90ad20889779113))

## [3.9.4](https://github.com/zone-eu/zone-mta/compare/v3.9.3...v3.9.4) (2024-02-09)


### Bug Fixes

* **logs:** send bounce information to remote log ([3fd3986](https://github.com/zone-eu/zone-mta/commit/3fd3986b3874071e135060fca7695a23715c4ff1))

## [3.9.3](https://github.com/zone-eu/zone-mta/compare/v3.9.2...v3.9.3) (2024-02-08)


### Bug Fixes

* **bounces:** fixed bounce handling in mail queue ([05d2b8d](https://github.com/zone-eu/zone-mta/commit/05d2b8d6ec21d4c280b5da7e7e1dd1053354f49d))
* **sts:** do not try to store error object as JSON value ([9a45336](https://github.com/zone-eu/zone-mta/commit/9a45336a2bc92247c95880abf1aa0df42b682b2a))

## [3.9.2](https://github.com/zone-eu/zone-mta/compare/v3.9.1...v3.9.2) (2024-02-08)


### Bug Fixes

* **deps:** bumped nodemailer and smtp-server versions ([0a2371d](https://github.com/zone-eu/zone-mta/commit/0a2371dbc4dc5874ebea04b8ce3568030039d853))
* **logs:** added new remote log entry QUEUE_POLL ([800b583](https://github.com/zone-eu/zone-mta/commit/800b5835e99a7f1e0370b114b2821464785ac30a))

## [3.9.1](https://github.com/zone-eu/zone-mta/compare/v3.9.0...v3.9.1) (2024-02-02)


### Bug Fixes

* **api:** added endpoint to list locked domains ([25102ca](https://github.com/zone-eu/zone-mta/commit/25102ca71010951fb592c6d8bdb4852976a49c1e))
* **loop:** reject messages with too many Received headers ([cbffa6d](https://github.com/zone-eu/zone-mta/commit/cbffa6d3dcadb937b9303a42fbe2603fd1668fb8))
* **mime-head:** Increased allowed MIME node header size to 2MB ([26e4896](https://github.com/zone-eu/zone-mta/commit/26e48967bd96e8aa08b1986513fe4733961bd672))
* **tls-options:** Retrieve ignoreTLS value from Sending Zone, or default to false ([#365](https://github.com/zone-eu/zone-mta/issues/365)) ([336e835](https://github.com/zone-eu/zone-mta/commit/336e8358be5992bd15392fc07064540fda4aa23d))

## [3.9.0](https://github.com/zone-eu/zone-mta/compare/v3.8.0...v3.9.0) (2024-01-19)


### Features

* **bounces:** Send a delayed notification email if a delivery has not been completed after 3 hours ZMS-56 ([#363](https://github.com/zone-eu/zone-mta/issues/363)) ([a535e3a](https://github.com/zone-eu/zone-mta/commit/a535e3a7e10e517eaac13af6819420aa45d10725))

## [3.8.0](https://github.com/zone-eu/zone-mta/compare/v3.7.0...v3.8.0) (2024-01-15)


### Features

* **api:** Allow ordering queue listing ([41017ff](https://github.com/zone-eu/zone-mta/commit/41017ffa3cdc852e0ea4960ec45ea94092aa7699))

## [3.7.0](https://github.com/zone-eu/zone-mta/compare/v3.6.13...v3.7.0) (2023-12-14)


### Features

* **plugins:** Added new plugin hook sender:responseError, allow configuratble defer times ([#360](https://github.com/zone-eu/zone-mta/issues/360)) ([061248f](https://github.com/zone-eu/zone-mta/commit/061248f647a98a74f33fa0da09ea2a13e42be6ac))


### Bug Fixes

* **bounce:** Fixed Outlook no-such-user bounce detection ([#357](https://github.com/zone-eu/zone-mta/issues/357)) ([0b49571](https://github.com/zone-eu/zone-mta/commit/0b49571fb6677a1570ec1b266cecb81aa5e567e5))

## [3.6.13](https://github.com/zone-eu/zone-mta/compare/v3.6.12...v3.6.13) (2023-10-12)


### Bug Fixes

* **deploy:** updated package-lock to fix release ([4248526](https://github.com/zone-eu/zone-mta/commit/42485265748bef6cbcf34eb570fdfae422128abb))

## [3.6.12](https://github.com/zone-eu/zone-mta/compare/v3.6.11...v3.6.12) (2023-10-12)


### Bug Fixes

* **queue:** mark emails with 'mailbox full' responses as rejected, not deferred ([c2040e2](https://github.com/zone-eu/zone-mta/commit/c2040e284e337e79c6987b3cf393c669d08a04c8))
* **queue:** replaced non-likely bounces from deferred to rejected ([c701efd](https://github.com/zone-eu/zone-mta/commit/c701efde4907ea969aef92e7dbfc517a993d8ce9))

## [3.6.11](https://github.com/zone-eu/zone-mta/compare/v3.6.10...v3.6.11) (2023-10-05)


### Bug Fixes

* **mail2http:** retry 5xx responses ([33aa6d5](https://github.com/zone-eu/zone-mta/commit/33aa6d5b3c726206563649137de2b42e9bb38bd7))

## [3.6.10](https://github.com/zone-eu/zone-mta/compare/v3.6.9...v3.6.10) (2023-09-29)


### Bug Fixes

* **bounces:** Fixed MS365 missing user bounce check regex ([3e0853a](https://github.com/zone-eu/zone-mta/commit/3e0853aef154bdfcdaf7d879017559991e03b507))

## [3.6.9](https://github.com/zone-eu/zone-mta/compare/v3.6.8...v3.6.9) (2023-09-18)


### Bug Fixes

* **deploy:** Added repository URL for automatic publishing ([6172534](https://github.com/zone-eu/zone-mta/commit/6172534567299e0c9c568446c6b62e87949e9272))

## [3.6.8](https://github.com/zone-eu/zone-mta/compare/v3.6.7...v3.6.8) (2023-09-18)


### Bug Fixes

* **readme:** Updated readme to trigger package publish ([b90d31b](https://github.com/zone-eu/zone-mta/commit/b90d31b610862bf1c9db9c4df41af1a41a905866))

## [3.4.1](https://github.com/zone-eu/zone-mta/compare/v3.4.0...v3.4.1) (2023-09-18)


### Bug Fixes

* **deploy:** Set up auto publishing to NPM ([#338](https://github.com/zone-eu/zone-mta/issues/338)) ([b1d6fef](https://github.com/zone-eu/zone-mta/commit/b1d6fef8931a4e40042694414318d1dd5fda2914))
* **tests:** Added GitHub action to run tests ([#341](https://github.com/zone-eu/zone-mta/issues/341)) ([908edf9](https://github.com/zone-eu/zone-mta/commit/908edf9321be5342426127d081997bde116ff23b))

## CHANGELOG

-   v3.6.6 2023-05-24

    -   Bumped mx-connect for MTA-STS caching fix

-   v3.6.3 2023-02-08

    -   Do not stop mail processing if MTA-STS policy loading failed

-   v3.6.0 2023-02-02

    -   Added support for MTA-STS. Enabled by default.

-   v3.5.0 2022-12-04

    -   Bumped Restify to v10 to support Node 18
    -   Added new plugin hook `smtp:init`

-   v3.3.0 2022-02-23

    -   Bumped deps (fixes issue with 334 response)
    -   Replaced deprecated cursor.count() calls with collection.countDocuments()

-   v3.2.4 2021-10-01

    -   Extra logging options for HTTP message uploads

-   v3.2.3 2021-09-23

    -   Fix broken mongodb collection.find()

-   v3.2.0 2021-09-05

    -   Update mongodb library from v3 to v4
    -   Fix connection pooling with IPv6 (jpbede)

-   v3.1.0 2021-06-01

    -   Bumped dependencies

-   v3.0.0 2021-05-14

    -   Added new plugin hook 'smtp:sni' for custom secure context
    -   Allow using promise based plugins instead of callbacks
    -   Allow calling plugin hooks without ZoneMTA daemon running (allows to reuse ZoneMTA plugins in external applications)
    -   Requires at least Node v10

-   v2.4.3 2021-03-04

    -   Prom Client uses promises, so had to fix compatibility for the API server

-   v2.4.1 2021-02-01

    -   another attempt to fix error message for too large emails

-   v2.4.0 2021-02-01

    -   Handle suppression entries case-insensitive (teefax)
    -   Add messageId to the entry object when using remote log (ohmysmtp)
    -   do not wait longer than 500ms for DNS redis cache response
    -   fix error message for too large emails

-   v2.3.3 2020-10-06

    -   Minor changes in blacklist rules

-   v2.3.2 2020-10-05

    -   Do not categorize response codes like 550 automatically as "recipient"

-   v2.3.1 2020-09-24

    -   Updates in bounce messages

-   v2.3.0 2020-06-25

    -   Added new hook 'sender:connection' that is run for every message, even when using cached connections

-   v2.2.0 2020-05-27

    -   Updated garbage collection to delete orphaned message chunks by \_id
    -   Added new option queue.maxQueueTime (default 30 days) to delete unprocessed entries from queue

-   v2.1.0 2020-05-27

    -   Added bunch of new bounce responses
    -   There is now a connection pool (since 2.0.0)

-   v1.17.0 2019-06-14

    -   Fixed O365 bounce msg. (jpbede)
    -   Make plugin api doc clear (jpbede)
    -   Plugin HTTP API (jpbede)
    -   DKIM: Configurable headers to sign (jpbede)
    -   Make default zone configurable (jpbede)
    -   Added new hook "smtp:connect" (jpbede)
    -   added new outlook blacklist response
    -   Add gmail block and odd greylist bounces (louis-lau)

-   v1.16.3 2019-06-14

    -   Do not cache failed STARTTLS info, always try encryption first

-   v1.16.1 2019-06-10

    -   Bumped dependencies to get rid of security warnings
    -   Some new blacklist filters

-   v1.16.0 2019-04-04

    -   Added new hook "sender:delivered"

-   v1.15.6 2019-03-21

    -   Reverted Restify from 8 to 7 as 8 does not support Node v6
    -   Convert line endings for incoming messages to always use 0x0D 0x0A, otherwise DKIM might get messed up

-   v1.15.5 2019-03-18

    -   Added new headers to DKIM list

-   v1.15.4 2019-02-20

    -   Fixed a typo in blacklist detection patterns

-   v1.15.0 2019-01-24

    -   Fixed broken TLS support on connection

-   v1.14.0 2019-01-04

    -   Fixed useProxy setting

-   v1.13.0 2018-10-23

    -   Added option for plugins to send messages to Graylog

-   v1.12.1 2018-10-19

    -   Log connection errors to MX servers

-   v1.12.0 2018-09-24

    -   Allow overrideing database entry keys for deferred messages using `delivery.updates = {keys}`

-   v1.11.0 2018-09-14

    -   Allow disabled bounce emails for messages from specific interfaces

-   v1.10.8 2018-09-12

    -   Fixed issue with missing CA certs

-   v1.10.4 2018-08-22

    -   Fixed an issue with MX connection timeouts where a working MX exists but never was tried

-   v1.10.2 2018-08-16

    -   Fixed broken relay

-   v1.10.0 2018-07-30

    -   Bumped dependencies. Upgraded MongoDB driver to 3.1.

-   v1.8.4 2018-05-25

    -   Fixed `host` option for zones

-   v1.8.1 2018-05-22

    -   Use delivery object for the connect hook argument

-   v1.8.0 2018-05-17

    -   Offload TCP connections for MX to mx-connect module

-   v1.7.3 2018-04-28

    -   Fixed race condition with Redis on large number of sending zone processes

-   v1.7.0 2018-04-17

    -   Allow using SMTP [server options](https://nodemailer.com/extras/smtp-server/#step-3-create-smtpserver-instance) for SMTP interfaces

-   v1.6.0 2018-02-08

    -   Changed index handling. Indexes are defined in indexes.yaml instead of being hard coded to mail-queue.js
    -   Do not search using \$ne, instead a separate index was added

---

-   v1.0.0-beta.25 2017-03-13

    -   Drop LevelDB support entirely, use MongoDB for all storage related stuff

-   v1.0.0-beta.16 2017-01-30

    -   Start using MongoDB GridFS for message storage instead of storing messages in LevelDB. This is an external requirement, MongoDB does not come bundled with ZoneMTA

-   v1.0.0-beta.3 2017-01-02

    -   Log message data to UDP

-   v1.0.0-beta.2 2016-12-23

    -   Do not store deleted messages, remove everything in the first possible moment

-   v0.1.0-alpha.8 2016-10-05

    -   Added cli command "zone-mta" to create and run ZoneMTA applications
    -   Added API endpoint to check message status in queue
    -   Added new plugin option (`app.addStreamHook`) to process attachment streams without modifying the message. This can be used to store attachments to disk or calculating hashes etc. on the fly

-   v0.1.0-alpha.5 2016-09-25

    -   Allow multiple SMTP interfaces (one for 465, one for 587 etc)

-   v0.1.0-alpha.4 2016-09-21

    -   Added option to log to syslog instead of stderr

-   v0.1.0-alpha.3 2016-09-21

    -   Added plugin system to be able to easily extend ZoneMTA
    -   Added plugin to use Rspamd for message scanning
    -   Added plugin to send bounce notifications either to an URL or email address or both
    -   Converted built-in HTTP calls to optional plugins (authentication, sender config etc)
    -   Allow total or partial message rewriting through the rewrite API

-   v0.1.0-alpha.2 2016-09-06

    -   Added option to forward messages of a Zone not to MX but to another predefined MTA

-   v0.1.0-alpha.1 2016-09-06
    -   Initial release
