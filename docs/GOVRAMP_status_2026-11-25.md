# GovRAMP alignment — server status

> **As of:** 2026-11-25 · **Scope:** Devitrak API (Node + Go worker), production VM DEVITRACKDB
> **Baseline:** [`docs/POAM.md`](POAM.md), status date 2026-11-16 — 24 open findings (4 High, 18 Moderate, 2 Low)
> **Method:** findings re-measured against `origin/main` where measurable, not restated from the POA&M.
> Anything that could not be verified from the repository is marked **unverified**.

---

## 1. Headline

Thirty-two commits landed on `main` in the nine days since the POA&M status date,
most of them control work. **No finding has been formally closed in that window.**

The single High finding we own, **APP-2026-001** (external services' compliance
status undocumented, SA-9), is due **2026-12-16 — 21 days from today** and shows no
visible movement.

One finding, **APP-2026-011**, now looks satisfied in reality but is still listed
Open. One, **APP-2026-013**, has a commit that reads like progress but measures
essentially unchanged.

---

## 2. The clock

| Finding | Control | Owner | Due | Days left |
|---|---|---|---|---|
| **APP-2026-001** — external services' compliance undocumented | SA-9 | **Devitrak** | 2026-12-16 | **21** |
| IM-2026-001 — RDP open to the internet, under brute force | AC-17, AC-7 | IT Masters | 2026-12-16 | 21 |
| IM-2026-002 — no account lockout, no minimum password length | AC-7, IA-5 | IT Masters | 2026-12-16 | 21 |
| IM-2026-003 — vSphere 8 unlicensed, hypervisor unpatched | SI-2, RA-5 | IT Masters | 2026-12-16 | 21 |

Three of the four Highs are not ours to close. For those the milestone is a **dated
commitment from the provider**, and that is what has not been obtained.

---

## 3. What shipped since the baseline

Verified in `git log origin/main --since=2026-11-16` (32 commits, no merges).

| Control | Work | Commits |
|---|---|---|
| **AC-3, AC-6** | Platform console M1: access gate, closed operator list (4 accounts), internal-company condition | `cfd3ca9`, `b2505fe`, `06a2102`, `c615000` |
| **AC-3** | Assistant: company context can no longer come from the request body or query string | `7c11d53` |
| **AU-2, AU-12** | Read-only staff assistant with a closed question catalog; one audit row written per question | `6141cf9`, `4bab01a` |
| **AU-11** | Platform audit rows with no company expire anchored to the operator (O3) | `b5fb84e` |
| **SC-23, AC-12** | Cookie session, phase 1 | `806da6d`, `1a57f98` |
| **AC-4, SC-7** | `X-CSRF-Token` allowed in, `s-token-lq` out, `employees` out of the allowlist | `2aaa44a` |
| **SI-11** | Three routes that leaked the database engine's error to the client | `7553f50` |
| **IA-5** | Dated `.env` copies added to `.gitignore` | `3a6d099` |
| **SI-2** | Dependency bumps (npm group, Go MySQL driver) | `615d433`, `423d567` |
| **CM-6** | Go worker: load `.env` once, strip the BOM, refuse to start without an environment | `5fe1ec9` |

Plus two defect fixes with compliance weight: the assistant's audit row was invalid,
so **every assistant question returned a 500 and wrote no audit row at all**
(`4bab01a`), and the activity query filtered on a field that does not exist, so it
always answered "nothing recent" (same commit).

---

## 4. Re-measured, not restated

### APP-2026-013 · internal errors returned to the client (SI-11) — **unchanged**

The POA&M measured ~351 response sites in 52 files, 19 of them returning
`JSON.stringify(error)`. Measured today on `origin/main`:

| | POA&M (11-16) | today (11-25) |
|---|---|---|
| `JSON.stringify(error)` | 19 | **19** |
| raw `msg: error` | — | 245 |
| files affected | 52 | 41 |

Commit `7553f50` fixed three routes. That is a sample, not remediation. **This
finding should not be reported as "in progress" to an assessor on the strength of
that commit.**

### APP-2026-014 · production CORS accepts `localhost` with credentials — **still open**

`config/cors.js` on `origin/main` still carries `http://localhost:5522`,
`http://localhost:5523` and `http://localhost:3791` in `ACCEPTED_ORIGINS`, with no
environment guard.

Separately, `ce41d70` added `exposedHeaders` so the browser can read the rate-limit
headers. That is a real fix, but it is **not** this finding and does not advance it.

### APP-2026-011 · `main` branch protection not applied (CM-3, CM-5) — **looks closeable**

The repository ruleset `Main` is live:

```
enforcement : active
applies to  : ~DEFAULT_BRANCH and refs/heads/release/**
rules       : deletion, non_fast_forward, pull_request, required_status_checks
```

It also covers `release/**`, which the finding did not ask for. **Recommend
reclassifying to Closed with this as the evidence**, noting that required approvals
are deliberately not enforced (single maintainer).

---

## 5. Open discrepancies in the plan

**The hosting decision has reopened.** IT Masters replied on 2026-11-16 that they are
evaluating a move to a cloud provider with SOC 2 and ISO 27001. If that happens, six
infrastructure findings (IM-2026-003, 004, 005, 006, 010 and the shape of 001) would
**disappear rather than be remediated**. No provider and no date have been given.
This is the single largest unknown in the plan, and it blocks committing to any date
that depends on the current infrastructure.

**The POA&M status date is nine days old** and three of its entries no longer match
what is measurable (§4). It needs a refresh pass before the next ConMon package.

---

## 6. Observed this week, not yet in the POA&M

From a read-only inventory of DEVITRACKDB run on 2026-11-25:

| Observation | Control | Note |
|---|---|---|
| Two anti-malware products running simultaneously (Defender `MsMpEng` + McAfee `mfeatp`/`mcshield`) | CM-6, SI-3 | Performance and stability risk; not a documented baseline choice |
| Print spooler listening on the production VM | CM-7 | Fits under APP-2026-009; worth naming explicitly |
| 4 vCPU of a 24-thread host, 2013-era Xeon without AVX2 | CP-2, SA-2 | Capacity, not security — but it ruled out an option this week |

The VM also still carries the conditions behind **APP-2026-009** (non-production
software, Docker running). Certificates were addressed in `c0b2d46`; whether the
`*.devitrak.net` certificate is current is **unverified** from here.

---

## 7. Blind spots

| What | Why it is blind |
|---|---|
| **Production deployment state** | `main` and `release/observabilidad` both carry the assistant fixes; the VM does not until a pull and deploy. Not reachable from this environment. |
| **APP-2026-003 (MFA coverage)** | Last count was 47 active accounts, 38 without MFA, at the baseline. `scripts/mfa-coverage.js` exists and has not been re-run in this window. |
| **APP-2026-007 (vulnerability scanning)** | Still no scan of either VM. Every infrastructure finding in the POA&M comes from manual review, which is itself the finding. |
| **IT Masters commitments** | No dated response to points 2 through 10 of the follow-up email. |

---

## 8. Recommended sequence, next 21 days

1. **APP-2026-001.** The only High we own and the only one fully within our control.
   It needs a documented compliance status for each external service the system
   calls — Stripe, SendGrid and Cloudinary at minimum, plus the hosting provider.
   This is document work, not engineering, and 21 days is comfortable only if it
   starts now.
2. **Get a dated commitment from IT Masters**, including which cloud provider and on
   what horizon. Without it, five Moderate findings have fictional target dates.
3. **Close APP-2026-011** with the ruleset as evidence. Cheap, and it makes the
   remaining count honest.
4. **Re-run `scripts/mfa-coverage.js` and `scripts/staff-inactivity.js`** to refresh
   APP-2026-003 with a current number rather than a nine-day-old one.
5. **Deploy the pending release.** Until then the fix for a 500 on every assistant
   question — and for the audit rows it was failing to write — is in git only.
6. **Re-scope APP-2026-013.** 245 raw error responses across 41 files is not a
   sprint. Either break it into dated batches by directory, or reclassify its target
   date honestly.

---

## 9. Summary for the record

Control work is moving and the direction is right: authorization, audit and session
handling all advanced this month, and the platform console shipped with a closed
operator list.

What an assessor would notice is different: **no finding has been closed in nine
days**, the one High we fully own has not started with three weeks left, one finding
is reported open that is in fact satisfied, and one is implicitly reported as
progressing when its measurement has not moved. The plan is in better shape than the
system in two places, and in worse shape in one.
