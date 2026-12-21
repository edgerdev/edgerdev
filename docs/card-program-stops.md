# If the card program stops

**READY FOR LAUNCH REVIEW.** The card runs in test mode only today, with no real cards. This page is checked
again against the card issuer's answers before launch (SPEC_NOTES N-072, N-073).

This page says, in plain words, what happens to your card and the money on it if the company that issues our
cards (izipay) stops the program, or stops the card range (the "BIN") your card belongs to.

## What can happen

A card program can stop for reasons outside our control. The card issuer may close the program, a card network
may end the card range, or a rule may change in a country. When that happens, cards on that range can stop working
for new payments.

## The first thing we do: freeze

- We freeze the cards on the stopped range at once. A frozen card refuses new payments, so nothing new can be
  charged to it while the rest is sorted out.
- You can also freeze your own card yourself at any time, with one tap in the app. Unfreezing asks you to sign
  in again with your wallet.
- Payments that were already approved before the stop still settle as normal.

## Your card balance

- The money on your card is held by the card issuer, not by us.
- The card issuer gives us a tool to take the unused balance off a card. If the program stops, we use it for
  every card on the stopped range, and the card stays frozen afterwards.
- That tool moves the balance into our account with the card issuer. From there we pay it back to you in USDT,
  to a wallet you confirm in the app. You never have to ask for it.
- How long that last step takes, and any fee the card issuer charges for it, are being confirmed with the card
  issuer. We publish their answer on our status page before launch.
- Until the payout steps are confirmed, a person on our team handles each return by hand.

## The backup provider

- We keep a second card provider ready to take new cards (we call it provider B).
- If the main program stops, we switch new card orders to provider B. Top-ups work the same way: same button,
  same steps, USDT on TRON by default, or USDT on BSC, Ethereum or Polygon.
- Your existing card stays with the provider that issued it. It does not move to provider B on its own. If you
  want a working card, you order a new one from provider B.
- Today provider B is a stand-in for testing. A real provider B must be chosen and set up before launch. Until
  then, if the main program stopped, new card orders would pause.

## Top-ups that are on their way

- A top-up paid with another token or from another chain goes through a conversion service first. If it has not
  reached the card issuer yet, it is not sent on: it goes back to the wallet it came from when its payment window
  ends.
- A top-up paid in USDT straight to the card issuer, or one the card issuer already received, becomes part of
  your card balance, or is held by the card issuer for that card. It is returned the same way as a card balance
  (see above), and a person checks each one.

## How you will be told

- The status page shows which provider new cards go to, and the date it changed.
- We post a notice in the app and on our public channels the same day.
- If you hold a card on the stopped range, the app shows your card as frozen, and we tell you in the app when your
  balance has been sent back.

## What we never do

- We never use your card balance for anything other than paying it back to you.
- We never change where a top-up is sent after you have started it.
- We never ask for your wallet's secret words or private key, for a return or for anything else.
