# Ad networks for Egypt traffic at our size

Internal reference. Written 21 Dec 2026 by the reliability task.

**The hard rule, from the owner:** no ad goes live on any site until the two
excluded categories are blocked *at the network* and the block is confirmed on
screen (screenshot of a page with the units rendering clean). The two excluded
categories are gambling/betting/casino and creatives that imitate browser
notifications ("your PC is infected", "click to allow notifications").
Any network that cannot block those two is not eligible, whatever its CPM.

**How to read the table.** "Verified" means I opened the network's own page or
dashboard myself on the date shown. Everything marked *(unverified)* is the
network's own marketing claim or general knowledge, and must be re-checked
before we sign anything. Requirements in this market change often.

| Network | Formats | Category blocking | Traffic minimum | Egypt | Payout | How we get paid | Status |
|---|---|---|---|---|---|---|---|
| **Adsterra** | popunder, banner, native, social bar, in-page push | **No filter in the publisher dashboard** (verified 21 Dec 2026: Settings has account, password, API, notifications, sessions only). No site-level blacklist either. Blocking only by written request to the account manager / support. | None advertised; approval is site by site. | Yes, 3 sites approved | Threshold varies by method; $5 via Paxum advertised *(unverified)* | Flat CPM, no revenue share | **Live, ads off.** Written block request sent to Adsterra 21 Dec 2026, no reply yet. |
| **HilltopAds** | popunder, in-page push, banner, video | Not confirmed. Accepts iGaming as a supported vertical, which is the exact category we must exclude. | Low / none advertised *(unverified)* | Yes | ~$20 *(unverified)* | Flat CPM | Account exists, unused. Do not enable before a written category block. |
| **PropellerAds** | popunder, push, in-page push, interstitial | No filter in the publisher dashboard per current docs *(unverified)*; exclusions via support. | No hard minimum advertised, but approval favours volume *(unverified)* | Yes | $5 in 2021 material *(unverified, confirm)* | Flat CPM | Not started. |
| **Adcash** | popunder, interstitial, banner | *(unverified)* | Low *(unverified)* | Yes | *(unverified)* | Flat CPM | Not started. |
| **Clickadu** | popunder, push | Adult and gaming heavy | Low | Yes | Low | Flat CPM | **Excluded** on category risk. Not worth the review. |

## Not eligible at our size (or at all)

| Network | Why not |
|---|---|
| **Google AdSense** | Account `pub-5886252271136608` was **closed by Google**. Stated reason (email of 29 May 2026, verbatim): "حساب مرتبط بحساب معطّل … لن يكون الناشرون الذين تم تعطيل حساباتهم مؤهلين للمشاركة مرة أخرى في برنامج AdSense." An appeal was filed 19 Dec 2026 and acknowledged; the policy text says such accounts are not eligible again. **Treated as closed. Do not file another appeal.** AdSense does have real category blocking (Ad review center / Blocking controls, including gambling), but it is moot while the account is closed. |
| **Ezoic** | Requires **250,000 monthly active users** since 19 Feb 2026 (support.ezoic.com). Has real category controls. Out of reach. |
| **Mediavine** | Session minimum in the tens of thousands *(unverified)*, US-centric payments. Out of reach today. |
| **Raptive** | ~100k pageviews/month *(unverified)*. Out of reach today. |

## Managed networks (need the owner's decision)

Setupad, Snigel and similar negotiate category exclusions into the contract,
which is exactly what we need. They take a revenue share (typically 20–30%,
*unverified*) and usually have a traffic minimum (*unverified*). **Nothing here
gets opened without the owner's approval** — a managed network is a commercial
relationship, not a signup.

## What this means

Every network that will take a low-traffic Egyptian site today is in the
popunder/push class, and none of that class gives the publisher a category
filter in the dashboard. Every network that does give real category control has
a traffic minimum we do not meet. So the realistic paths, in order:

1. **Adsterra with a written block from the account manager.** Already requested. Cheapest and fastest if they agree.
2. **A second network of the same class that will put the exclusion in writing.** HilltopAds or PropellerAds are the candidates; both need the same written confirmation before anything is enabled.
3. **A managed network**, once traffic justifies it or the owner decides the revenue share is acceptable.

The list above is a snapshot, not a verdict: the condition that changes it is
traffic (250k MAU for Ezoic, lower for others) or a network adding publisher-side
category controls.
