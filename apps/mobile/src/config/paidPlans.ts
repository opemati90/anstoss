/**
 * Anstoss launches free. Plans, prices, trials, upgrade prompts and feature
 * gates stay in the codebase but are not shown until paid plans are switched
 * on for a build (`EXPO_PUBLIC_PAID_PLANS_ENABLED=true`). No build profile
 * sets it today, and the API has the matching switch, so a club never sees an
 * offer for something that is not for sale.
 */
export function paidPlansEnabled(): boolean {
  return process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED === 'true'
}
