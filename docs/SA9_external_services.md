# SA-9 · External services inventory

> **Finding:** [APP-2026-001](POAM.md#app-2026-001--cumplimiento-de-los-servicios-externos-sin-documentar) · **Due:** 2026-12-16 · **Milestone:** 2026-11-30 (status of every service collected)
> **Built:** 2026-11-25, from `origin/main` at `bd50443`
> **Method:** dependency manifest, `process.env` references and outbound calls read from the
> source. No `.env` value was read and no credential appears here.

This covers step 1 of the finding's plan (what each service is and what leaves towards
it) and the data-flow half of step 2. The **compliance status column is deliberately
unfilled**: it has to come from each provider's own published page, with a link and a
consultation date, and inventing it would defeat the point of the finding.

---

## 1. The POA&M lists seven services. There are at least nine.

| # | Service | In POA&M? | Evidence in the repo |
|---|---|---|---|
| 1 | MongoDB Atlas | yes | `mongoose@8.24.8`, `mongodb@^6.13.0`, `DB_CNN` |
| 2 | PlanetScale (MySQL) | yes | `mysql2@3.24.6`, `PLANETSCALE_DATABASE_HOST`, `SQL_DATABASE_URL` |
| 3 | Redis Cloud | yes | `redis@^4.6.15`, `rate-limit-redis`, `REDIS_HOST` |
| 4 | SendGrid | yes | `@sendgrid/mail@^8.1.3` |
| 5 | Cloudinary | yes | `cloudinary@^2.11.0` |
| 6 | Amazon S3 | yes | `@aws-sdk/client-s3`, two buckets: `AWS_S3_BUCKET_NAME`, `AWS_S3_EXPORTS_BUCKET` |
| 7 | Stripe | yes | `stripe@^17.3.1`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |
| **8** | **Cloudflare** (Workers + D1) | **NO** | `cloudflare/status-worker/` — `wrangler.toml`, D1 binding, cron every minute |
| **9** | **Microsoft Teams** (incoming webhook) | **NO** | The status worker posts state changes to a Teams webhook |

Two more outbound paths that need resolving before this finding can close:

| Item | What it is | Why it matters |
|---|---|---|
| `INVENTORY_IMPORT_WEBHOOK_URL` | `controller/document.js:1792` POSTs to this URL to trigger a remote import after an upload | **The destination is unknown from the code.** It is an environment value. If it points outside our boundary it is a tenth service and an undocumented data flow |
| `https://login.microsoftonline.com/` | Listed in `config/cors.js:15` as an accepted **origin** | Inbound, not outbound, so not an SA-9 service. But it should not be in a production CORS allowlist without a reason on record |

---

## 2. Twilio: removed, 2026-11-30

`controller/twilio.js` and `routes/twilio.js` read `TWILIO_ACCOUNT_SID` and
`TWILIO_AUTH_TOKEN`, but the route was never mounted in `index.js`, and `twilio` is not
even a dependency in `package.json` — the `require("twilio")` on line 5 of the
controller would have thrown on load. It was **a live credential pair in the production
environment for a path nobody can call and nobody is watching**. If those keys leaked,
no alert would fire, because there is no legitimate traffic to compare against.

**Decision: removed**, rather than brought into scope. Both files are deleted, the four
`TWILIO_*` entries are out of `.env.example`, and `routes/twilio.js` is out of the two
`UNMOUNTED` lists that carried it (`scripts/extract-api-payloads.js` and
`test/fedrampA2RouteIdentity.test.js`). No new POA&M finding: there is nothing left to
track. If WhatsApp or SMS comes back, it comes back with the rest of its control story.

**Two steps are not in this repository and stay open until someone does them on the
production host:**

1. Remove `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_TEST_ACCOUNT_SID` and
   `TWILIO_TEST_AUTH_TOKEN` from the `.env` on DEVITRACKDB.
2. **Revoke the credentials in the Twilio console.** Deleting the code does not
   invalidate a key — until this is done, the key is still live, just no longer written
   down here.

---

## 3. What data leaves, and where

Derived from the models and controllers; the sensitivity column is what drives the
inheritance question.

| Service | Data sent | Sensitivity |
|---|---|---|
| MongoDB Atlas | Staff and consumer accounts, events, transactions, documents, signatures, the staff audit trail | **PII.** The system of record |
| PlanetScale | Inventory, locations, staff, **students (`members_info`), guardians and consents** | **PII including minors.** FERPA/COPPA scope |
| Redis Cloud | Session state, idempotency reservations, distributed locks, rate-limit counters | **Session identifiers.** No business records, but holds what authenticates one |
| SendGrid | Recipient name and email, plus event, lease and receipt details inside message bodies | **PII**, including guardians of minors for consent email |
| Cloudinary | Company logos and uploaded images | Low, unless user-uploaded images carry PII |
| Amazon S3 | Inventory exports (XLSX) and uploaded spreadsheets | **Business data in bulk.** An export is the whole inventory in one object |
| Stripe | Payer identity, payment intents, connected-account data | **PII + financial.** Amounts live only here — they are not stored in either database |
| Cloudflare D1 | Probe history: timestamp, status code, latency against `db.devitrak.net` | **No customer data** |
| Teams webhook | Service state changes | **No customer data** |

The two at the bottom are the cheap ones to clear. The two at the top are the ones that
can change the schedule, because they hold the system of record and the minors' data.

---

## 4. What to ask each provider

The finding needs, per service: published authorization status, a link, the date it was
consulted, and which controls we inherit. Concretely:

1. **FedRAMP / GovRAMP authorization** — is the service listed in the FedRAMP
   Marketplace, at what impact level, and does *our* plan and region fall inside that
   authorization boundary? A vendor being "FedRAMP authorized" for one offering does
   not cover every tier.
2. **SOC 2 Type II** — current report, its period, and whether it is obtainable under
   NDA.
3. **Region and residency** — where the data physically sits.
4. **Encryption** — in transit and at rest, and who holds the keys.
5. **Subprocessors** — who they hand our data to.
6. **Inherited controls** — the specific list, for the SSP's responsibility matrix.

Where the answer is "no authorization", the finding's plan already requires a POA&M
entry of its own with an evaluated alternative. **Expect at least one.**

---

## 5. Status table — filled 2026-11-30

Every cell below was read on **2026-11-30** from the provider's own published page.
Where a page does not say something, the cell says so: nothing here is inferred from
what a vendor is assumed to have.

**One of the nine services is inside an authorization boundary that covers the offering
we actually run.** It is Amazon S3. The other eight either have no authorization at all,
or have one for a separate government product we do not use.

| Service | FedRAMP / GovRAMP | SOC 2 Type II | Region | Source (read 2026-11-30) | Inherited controls |
|---|---|---|---|---|---|
| **MongoDB Atlas** | **No**, for the Atlas we use. Only *Atlas for Government* — "an independent, dedicated environment" on AWS GovCloud, Azure Government and Google Cloud Assured Workloads — is FedRAMP Class D (High) Certified | Trust page lists "SOC" for commercial Atlas and names "SOC 2" only under Atlas for Government. **Report type and period to confirm** through the Customer Trust Portal | Not published. Ours is whatever the cluster is set to — not visible from the repository | [trust/compliance/fedramp](https://www.mongodb.com/cloud/trust/compliance/fedramp), [cloud/trust](https://www.mongodb.com/cloud/trust) | Pending. The CIS/CRM is published under NDA **for Atlas for Government**, which is not what we run |
| **PlanetScale** | **No.** FedRAMP is not mentioned anywhere on its security page | **Yes.** SOC 2 Type 2 + HIPAA, period **2025-06-16 to 2026-06-15**, published 2026-07-31. Report through the Trust Center. PCI DSS 4.0 Level 1 for PlanetScale Managed | "If you create a database in a US-based region, all data, including customer data, is stored and processed in the US" | [docs/security](https://planetscale.com/docs/security), [changelog SOC 2026](https://planetscale.com/changelog/soc-1-and-2-2026) | SC-8 and SC-28: "AES encrypted … both in transit and at rest", backups included. Their Shared Responsibility Matrix is the document to request |
| **Redis Cloud** | **No.** Absent from the trust center | **Yes.** "At least annually … a SOC 2 Type II"; copy on written request. Also ISO 27001, 27017, 27018, 27701, 42001, 22301, 9001, PCI DSS, FIPS 140-3, CSA STAR. **No report period published** | Not published | [trust.redis.io](https://trust.redis.io/), [security measures](https://redis.io/legal/redis-technical-and-organizational-security-measures/) (dated 2025-03-20) | SC-8 and SC-28, but **conditional on our configuration**: at rest applies "when persistence is enabled", and TLS is something Redis "strongly encourages you to enable". Neither is inherited by default — see §5.2 |
| **SendGrid** (Twilio) | **No** | **Unconfirmed for SendGrid.** Twilio lists SOC 2 Type 2 covering "All Services", but the same site warns that "the credentials listed do not apply to every product across Twilio, Segment, and SendGrid", and its ISO scope names "Twilio Services, Segment Services" without SendGrid | Not published | [security overview](https://www.twilio.com/en-us/legal/security-overview) (last updated 2026-04-09), [twilio.com/security](https://www.twilio.com/en-us/security) | Pending written confirmation that SendGrid is in the SOC 2 scope |
| **Cloudinary** | **No** | **Yes.** SOC 2 Type II, reports produced by Deloitte, covering Security, Availability, Privacy, Confidentiality and the HIPAA Security Rule | "AWS servers located worldwide", with EEA storage available to enterprise customers. The subprocessor list stores data in US or Global | [cloudinary.com/trust](https://cloudinary.com/trust), [subprocessors](https://cloudinary.com/trust/subprocessors) (last updated 2025-02-03) | PE family, indirectly through AWS. **Encryption is not stated on the trust page** — see §5.2 |
| **Amazon S3** | **Yes.** S3 is marked in scope for "FedRAMP Class C (formerly Moderate baseline) (East/West)", page last updated 2026-11-11. AWS names that boundary as "Northern Virginia, Ohio, Oregon, Northern California", and **our buckets are in us-east-2 (Ohio)** | Not verified in this pass. AWS publishes SOC reports through Artifact | **us-east-2 (Ohio)**, documented in `DEPLOY.md` and hard-coded in `queue/handlers/documentUpload.js` | [services in scope](https://aws.amazon.com/compliance/services-in-scope/FedRAMP/), [compliance/fedramp](https://aws.amazon.com/compliance/fedramp/) | PE family, MP-6, SC-28 (server-side encryption), CP-9 (durability). To confirm against the AWS CRM |
| **Stripe** | **No** | **Yes.** "SOC 1 and SOC 2 Type II reports are produced annually and can be provided upon request"; SOC 3 is public. PCI DSS Service Provider Level 1 | Not published | [docs.stripe.com/security](https://docs.stripe.com/security) | SC-8 and SC-28: encryption in transit and at rest, AES-256 for card numbers, TLS 1.2 minimum. The PCI boundary is what keeps card data out of our system |
| **Cloudflare** (Workers + D1) | **There is an authorization, and it is not for what we run.** "Cloudflare for Government" is FedRAMP Class D (High) Certified (announced 2026-08-10) and appears on the GovRAMP product list as Authorized, Moderate. **Our status worker runs on the commercial platform**, and neither page names Workers or D1 as in scope | Not published on the pages read | Commercial edge, worldwide | [cloudflare.com/federal](https://www.cloudflare.com/federal/), [Class D announcement](https://blog.cloudflare.com/fedramp-class-d-certification/), [GovRAMP product list](https://govramp.org/product-list/) | None claimed. D1 holds probe history only: no customer data |
| **Microsoft Teams** (webhook) | **No.** Commercial Microsoft 365 is not FedRAMP certified; only "Microsoft 365 U.S. Government (GCC and GCCH) have FedRAMP Class D Certifications". On the GovRAMP list, "Microsoft 365 Commercial" appears with status **Core** — not Authorized | Not checked in this pass | "Microsoft may replicate customer data to other regions within the same geographic area" | [offering-fedramp](https://learn.microsoft.com/en-us/compliance/regulatory/offering-fedramp) (page dated 2026-11-16), [GovRAMP product list](https://govramp.org/product-list/) | None claimed. The webhook carries service state only |

### 5.1 What the table means for this finding

**Eight of nine services have no authorization covering what we use.** The finding's own
plan already says what happens then: *"Para el que no tenga autorización, entrada propia
en este POA&M con alternativa evaluada"*. It expected at least one. It is eight, and
eight near-identical entries would bury the POA&M rather than inform it.

**Recommendation:** one consolidated finding — proposed **APP-2026-017**, Moderate — that
lists the eight services, the data each one holds (§3) and the evaluated alternative for
each, instead of eight separate entries. The two that would change the schedule if an
alternative existed are MongoDB Atlas and PlanetScale, because they hold the system of
record and the minors' data. The two at the bottom of §3, Cloudflare D1 and the Teams
webhook, hold no customer data and are cheap to argue or to drop.

Three things worth knowing before any of this reaches an assessor:

1. **The vocabulary changed.** FedRAMP now writes "Certified" where it used to write
   "Authorized", "Class C" for the old Moderate baseline and "Class D" for High. AWS,
   Cloudflare, MongoDB and Microsoft all use the new wording on the pages read today.
   The SSP should not be written in the old terms.
2. **GovRAMP is a different programme from FedRAMP**, with its own product list, and a
   vendor can sit on one and not on the other. Microsoft 365 Commercial is the example:
   no FedRAMP, but present on the GovRAMP list at status Core.
3. **The GovRAMP product list was read only in part.** It paginates, and only the first
   page of rows was visible. An absence in the GovRAMP column means "not in the rows we
   could read", not "confirmed absent". The list exports to Excel, and that export is the
   way to close this properly.

### 5.2 Questions that have to go to the provider, not to a web page

Five cells above could not be closed from published material, and each is a real question
with a real consequence:

| # | Provider | Question | Why it matters |
|---|---|---|---|
| 1 | Twilio / SendGrid | Is SendGrid inside the SOC 2 Type II scope, in writing? | Their own site says the listed credentials do not apply to every product. SendGrid carries recipient PII, including guardians of minors |
| 2 | Redis | Is encryption at rest active on our subscription, and is TLS enforced on our connections? | Redis encrypts at rest "when persistence is enabled" and treats TLS as opt-in. These are **our** configuration, not inherited controls, and Redis holds the session identifiers |
| 3 | MongoDB | Which SOC report covers commercial Atlas, of what type and for what period? | The trust page names SOC 2 only under the government offering, and Atlas is the system of record |
| 4 | Cloudinary | Encryption in transit and at rest, stated | The trust page does not mention encryption at all |
| 5 | AWS | SOC 2 Type II through Artifact, and the CRM for S3 | Needed to write the inherited-control column honestly rather than plausibly |

---

## 6. Immediate actions

| # | Action | Owner | By |
|---|---|---|---|
| 1 | Identify where `INVENTORY_IMPORT_WEBHOOK_URL` points. If external, it joins this table | Devitrak | 2026-11-27 |
| 2 | ~~Decide on Twilio~~ **Done 2026-11-30: code removed (§2).** Revoking the keys and cleaning the production `.env` is still pending | Devitrak | 2026-11-30 |
| 3 | ~~Add Cloudflare and the Teams webhook to APP-2026-001's weakness statement~~ **Done 2026-11-25**: the finding now reads nine services | Devitrak | 2026-11-26 |
| 4 | ~~Fill §5 from each provider's published page~~ **Done 2026-11-30 (§5).** One of nine is covered; the other eight need the decision in §5.1 | Devitrak | 2026-11-30 |
| 5 | ~~Record why `login.microsoftonline.com` is an accepted CORS origin, or remove it~~ **Done 2026-11-26**: removed (`f5260b9`, APP-2026-014) | Devitrak | 2026-11-30 |
| 6 | Draw the data-flow diagram from §3 for the SSP | Devitrak | 2026-12-16 |

Items 2, 3, 4 and 5 are done. **Item 1 is still open and is now the oldest overdue action
in this document**: `INVENTORY_IMPORT_WEBHOOK_URL` is an environment value, so answering
it means reading the `.env` on DEVITRACKDB. If it points outside our boundary it is a
tenth service and an undocumented data flow, and it would land in §5 with the same
columns as the rest.

Item 4 was the one expected to produce a surprise, and it did: see §5.1. What remains for
the finding's 2026-12-16 date is the data-flow diagram (item 6), the five provider
questions in §5.2, and the decision on how the eight unauthorized services are carried in
the POA&M.
