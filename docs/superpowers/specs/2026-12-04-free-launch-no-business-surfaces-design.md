# Free launch: remove business surfaces, simplify club creation

Date: 2026-12-04

## Why

Apple rejected iOS 1.0.2 (94) under guideline 3.1.1. The reviewer read "Set up your club"
as an account registration for businesses and organizations that leads to purchases outside
the app. Anstoss is free and sells nothing, so nothing in the product should look like a
sale, a plan or an approval. The owner also wants club creation to be quick for a coach.

## What a reviewer could see today

- Setup copy that describes a review: "We quickly check that you can speak for the club.
  This usually takes one or two working days." The server already activates clubs instantly,
  so this is stale as well as misleading.
- A paid-plan system with nothing to buy: free tier capped at 1 team and 30 players, a
  30-day Pro trial, upgrade prompts, a plans screen with prices, "Pro feature" gates,
  "Plan limit exceeded", and "software billing" rows.
- Website: a "Preise" menu item, a pricing box saying free "for one team to start", and a
  privacy page that mentions "Stripe references for Anstoss subscriptions".

## Goals

1. No plan, price, trial, upgrade, billing or approval wording is reachable in the app
   while paid plans are off.
2. Every club has every feature and no team or player cap while paid plans are off.
3. A coach creates a club by entering a club name and a team name.
4. The website and privacy page describe a free app with no subscriptions.

## Non-goals

- Deleting the billing code. It stays behind one switch so charging can return later.
- Verifying that a person may speak for a club. The owner chose to drop this.
- Changing how members join an existing club (invite, team code, join request).

## Anti-goals

- Hiding paid plans only on iOS while Android keeps them. Both platforms get the same app.
- Leaving a club stuck at a cap it cannot pay to lift.

## Approaches considered

1. Reply to Apple only, no change. Cheapest, but the plan wording in the app and on the
   website contradicts the reply.
2. Remove club creation from iOS, as Apple's message literally asks. Passes review but
   breaks the product for iPhone coaches. Rejected by the owner.
3. Remove everything that makes club creation look like a business sign-up and keep the
   feature. Chosen: it removes the cause of the reviewer's reading on every surface.

## Design

One switch, "paid plans enabled", off by default.

- Server: `ANSTOSS_PAID_PLANS_ENABLED`, unset in production. While it is not `true`,
  entitlement resolution returns all plan features, unlimited team and player limits and
  at least the first paid tier for every club; creating a club grants no trial; starting a
  trial is a no-op; and Stripe checkout, subscription and Connect onboarding refuse. It is
  a separate switch from `ANSTOSS_IAP_ENABLED`, which only turns native store billing on.
- App: `EXPO_PUBLIC_PAID_PLANS_ENABLED`, unset in every build profile. While off, the
  plans screen, plan rows, upgrade prompts, paywall sheet, platform billing section and
  feature gates are not rendered.
- Club creation screen: club name and team name first. Adults or youth and "I coach / I
  play" stay as one-tap choices with defaults. Crest and colours stay available behind one
  collapsed optional row (closed by default) and in the club profile. Copy says "create",
  never "register", "review" or "check".
- Half-created clubs: creation writes a request and then activates it. If the second step
  is cut off, the home screen finishes it through `POST /club-claims/:id/finish` instead of
  showing a waiting screen. The older review screen remains only for a request that support
  has explicitly marked as needing information.
- Website: remove the "Preise" menu item, reword the pricing box to free for the whole
  club, and correct the privacy page so it no longer describes subscriptions or Stripe.
- Apple: a reply describing the changes, the same text in the review notes, and a new
  build.

## Left to the builder

- Exact copy in the six app languages (de, en, fr, it, pt, tr).
- Which default the adults/youth choice starts on (adults).

## Known trade-off

With no check, anyone can create a club under any name. "Report an incorrect
registration" stays as the route for the real club to object.

## Before paid plans are ever switched on

Clubs created during the free launch hold no grant. Switching the server flag on would
drop them to the capped free tier (1 team, 30 players) and open over-quota incidents.
Grant existing clubs a complimentary plan, or decide their tier, before flipping it.

## Risk that remains

Apple's stated remedy is to remove organization registration. This design removes what
made the feature look commercial and keeps the feature. That should answer the 3.1.1
concern, but the decision is Apple's and cannot be guaranteed.
