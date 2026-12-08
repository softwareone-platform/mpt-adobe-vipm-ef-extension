import type {
  Discount,
  InheritedDiscount,
  RenewalPath,
  RenewalPathState,
  RenewalPlanBody,
  RenewalStateEntry,
  Subscription,
  Terms,
} from '../shared/model';
import { RENEWAL_QUANTITY_PARAM } from '../shared/constants';
import { readParameter } from '../shared/model';
import { getPartialSku } from '../utils/sku';
import {
  appliesToOrderType,
  getDiscountLabel,
  isDiscountAvailable,
  normalizeDiscountCode,
} from '../utils/discount';

// The discount-code helpers are shared with the mid-term upgrade wizard; the
// renewal steps keep reading them from here.
export { getDiscountLabel, isDiscountAvailable, normalizeDiscountCode };

// The wizard's steps read the path from here, next to the rest of the plan
// state, while the endpoint bodies that carry it live in the shared model.
export type { RenewalPath };

/** The customer's per-subscription renewal decisions, keyed by subscription id. */
export type RenewalSelections = Record<string, boolean>;

/**
 * Whether a subscription renews unless the customer opts out.
 *
 * The Renew toggle maps to the standing ``autoRenewal.enabled`` preference,
 * which the platform mirrors on the subscription's ``autoRenew`` flag.
 */
export function isRenewedByDefault(subscription: Subscription): boolean {
  return subscription.autoRenew === true;
}

export function buildInitialRenewalSelections(subscriptions: Subscription[]): RenewalSelections {
  return Object.fromEntries(
    subscriptions.map((subscription) => [subscription.id, isRenewedByDefault(subscription)]),
  );
}

/** Whether the customer currently plans to renew the subscription. */
export function isRenewing(subscription: Subscription, selections: RenewalSelections): boolean {
  return selections[subscription.id] ?? isRenewedByDefault(subscription);
}

/**
 * The renewal quantities typed in the Items step, keyed by subscription id.
 *
 * Only edited subscriptions appear; ``null`` marks a cleared input awaiting a
 * value. Untouched subscriptions renew at their standing quantity, or at the
 * seats already early-renewed once ``withRenewedQuantities`` seeds them.
 */
export type RenewalQuantities = Record<string, number | null>;

/**
 * The quantity a subscription stands at before this renewal.
 *
 * A Scheduled subscription (added at the anniversary, not started yet) keeps
 * its line at the quantity first ordered: fulfilment records a later renewal
 * quantity change only on its ``renewalQuantity`` parameter, so that value
 * wins when it holds a positive quantity. Zero (auto-renewal turned off) or no
 * value falls back to the line. Every other subscription stands at its line.
 */
export function getStandingQuantity(subscription: Subscription): number | null {
  const lineQuantity = subscription.lines?.[0]?.quantity ?? null;
  if (subscription.status !== 'Scheduled') {
    return lineQuantity;
  }
  const renewalQuantity = readParameter(
    subscription.parameters?.fulfillment,
    RENEWAL_QUANTITY_PARAM,
  );
  const value = String(renewalQuantity ?? '');
  const quantity = /^\d+$/.test(value) ? Number(value) : 0;
  return quantity > 0 ? quantity : lineQuantity;
}

/**
 * The quantity a subscription renews at unless the customer changes it.
 *
 * Adobe subscriptions hold exactly one item, and the platform keeps the line
 * quantity aligned with Adobe's standing renewal quantity. Once an early
 * renewal has renewed seats, leaving the line unchanged means keeping those
 * seats, so the default is the renewed total rather than the line, which on
 * the early path carries every seat held (see ``withHeldQuantity``): renewing
 * the remainder is then the customer's choice, never the default.
 */
export function getDefaultRenewalQuantity(
  subscription: Subscription,
  states: RenewalStates = {},
): number | null {
  const renewedQuantity = getRenewalState(subscription, states)?.renewedQuantity ?? 0;
  return renewedQuantity > 0 ? renewedQuantity : getStandingQuantity(subscription);
}

export function getRenewalQuantity(
  subscription: Subscription,
  quantities: RenewalQuantities,
): number | null {
  const stored = quantities[subscription.id];
  return stored !== undefined ? stored : getDefaultRenewalQuantity(subscription);
}

/** The per-subscription early-renewal states, keyed by Adobe subscription id. */
export type RenewalStates = Record<string, RenewalStateEntry>;

/**
 * The subscription's early-renewal state, or ``undefined`` when there is none.
 *
 * Adobe reports the state against its own subscription id, which the platform
 * mirrors on the subscription's vendor external id. A subscription missing from
 * the reply has never been early-renewed — Adobe only returns the renewed
 * quantity inside the pre-anniversary window — so the caller falls back to the
 * not-renewed reading rather than treating it as an error.
 */
export function getRenewalState(
  subscription: Subscription,
  states: RenewalStates,
): RenewalStateEntry | undefined {
  const adobeSubscriptionId = subscription.externalIds?.vendor;
  return adobeSubscriptionId ? states[adobeSubscriptionId] : undefined;
}

/**
 * Whether the early path can carry the subscription at all.
 *
 * A SKU Adobe will not early-renew (end of sale always, end of life for a
 * customer without a three-year commitment) is left out of the wizard rather
 * than shown in a restricted state. A Scheduled subscription (a product added
 * at the anniversary) has not started, so there is nothing to renew early. An
 * unknown state does not hide the line: the preview rejects it if Adobe
 * disagrees.
 */
export function isEarlyRenewable(subscription: Subscription, states: RenewalStates): boolean {
  if (subscription.status === 'Scheduled') {
    return false;
  }
  return getRenewalState(subscription, states)?.earlyRenewable !== false;
}

/**
 * How many of the existing seats this renewal can still early-renew.
 *
 * The figure the remainder control surfaces on a partially-renewed line ("X of
 * Y renewed, renew remaining Z"). Without a state the whole line is still
 * renewable.
 */
export function getRemainingQuantity(
  subscription: Subscription,
  states: RenewalStates,
): number | null {
  const state = getRenewalState(subscription, states);
  return state ? state.remainingQuantity : getDefaultRenewalQuantity(subscription);
}

/**
 * The subscription with its line carrying the quantity the customer holds in Adobe.
 *
 * A partial early renewal is a Change order whose line carries the renewed
 * total, so until the next agreement sync the platform line understates the
 * seats still held. The early path reads the held quantity from the renewal
 * state instead, so every step shows it and a follow-up renewal can carry the
 * remaining seats. Without a state the line is left as it is.
 */
export function withHeldQuantity(
  subscription: Subscription,
  states: RenewalStates,
): Subscription {
  const state = getRenewalState(subscription, states);
  const [line, ...others] = subscription.lines ?? [];
  if (!state || !line || line.quantity === state.currentQuantity) return subscription;
  return { ...subscription, lines: [{ ...line, quantity: state.currentQuantity }, ...others] };
}

/**
 * The renewal quantities with every untouched, early-renewed line at its renewed total.
 *
 * The steps read an untouched line at its line quantity, which on the early
 * path is the quantity held. After a partial early renewal that default would
 * renew the remaining seats too, so the early path seeds those lines with the
 * seats already renewed (``getDefaultRenewalQuantity``) and the order carries
 * no change for them unless the customer asks for one. A quantity the customer
 * typed, a cleared input included, always wins.
 */
export function withRenewedQuantities(
  subscriptions: Subscription[],
  quantities: RenewalQuantities,
  states: RenewalStates,
): RenewalQuantities {
  const renewed = Object.fromEntries(
    subscriptions.flatMap((subscription) =>
      getRenewalState(subscription, states)?.renewedQuantity
        ? [[subscription.id, getDefaultRenewalQuantity(subscription, states)]]
        : [],
    ),
  );
  return { ...renewed, ...quantities };
}

/**
 * Whether the Items step offers an increase beyond the current quantity.
 *
 * An increase rides a later add-mode order, so it is offered only once every
 * existing seat is already early-renewed; a partially-renewed line renews its
 * remainder first. Only the early path can increase at all.
 */
export function isIncreaseAllowed(
  subscription: Subscription,
  states: RenewalStates,
  path: RenewalPath,
): boolean {
  return path === 'now' && getRenewalState(subscription, states)?.increaseAllowed === true;
}

/**
 * Whether the Items step offers new products.
 *
 * Renew now always offers them; the anniversary offers them only while Adobe's
 * 30-to-3-day window is open.
 */
export function canAddNetNewItems(path: RenewalPath, pathState: RenewalPathState | null): boolean {
  return path === 'now' || pathState?.window === 'open';
}

/** One Items-step line as the renew-and-add check reads it. */
export interface RenewalLine {
  /** The line's position in the grid, which the guidance names. */
  lineNumber: number;
  itemId: string;
  isNetNew: boolean;
  currentQuantity: number | null;
  renewalQuantity: number | null;
  renewedQuantity: number | null;
}

/** The two sides of a basket Adobe cannot place as one order. */
export interface RenewAndAddConflict {
  renewals: RenewalLine[];
  additions: RenewalLine[];
}

/**
 * Whether the line asks for seats beyond what the customer holds.
 *
 * A net-new product and an increase beyond the current quantity are the same
 * thing to Adobe: both ride an add-mode order.
 */
export function isAddition(line: RenewalLine): boolean {
  if (line.isNetNew) return true;
  return (
    line.currentQuantity != null &&
    line.renewalQuantity != null &&
    line.renewalQuantity > line.currentQuantity
  );
}

/**
 * Whether the line renews existing seats.
 *
 * An existing line at or below the quantity the customer holds counts,
 * unchanged ones included, as long as it renews seats beyond those already
 * renewed: those ride the renew-mode order, which Adobe cannot combine with an
 * addition. Seats already renewed are left out of that order. A line above the
 * current quantity is the addition itself, so it is left to ``isAddition``.
 */
export function isRenewalChange(line: RenewalLine): boolean {
  return (
    !line.isNetNew &&
    line.currentQuantity != null &&
    line.renewalQuantity != null &&
    line.renewalQuantity <= line.currentQuantity &&
    line.renewalQuantity > (line.renewedQuantity ?? 0)
  );
}

/**
 * The renew-and-add combination Adobe forbids in a single order, if the basket has it.
 *
 * An early renewal is placed as one Adobe order, and that order either renews
 * existing products or adds beyond them — never both. The customer keeps one
 * side and places the other as a later order, so both sides are returned for
 * the guidance to name. Nothing is forbidden at the anniversary, where the
 * order is a plain change.
 */
export function findRenewAndAddConflict(
  lines: RenewalLine[],
  path: RenewalPath,
): RenewAndAddConflict | null {
  if (path !== 'now') return null;
  const additions = lines.filter(isAddition);
  const renewals = lines.filter(isRenewalChange);
  return additions.length && renewals.length ? { renewals, additions } : null;
}

/**
 * A product the customer does not currently hold, scheduled to activate at
 * the anniversary.
 *
 * Picked from the agreement's price list in the Items step and carried in the
 * wizard state until the submission sends it as a ``netNewItems`` entry
 * (fulfilment creates the scheduled subscription). ``quantity`` is ``null``
 * while the input is cleared.
 */
export interface NetNewItem {
  itemId: string;
  itemName: string;
  sku: string;
  terms?: Terms;
  unitSP: number | null;
  quantity: number | null;
  recommended: boolean;
}

/**
 * The partial SKUs the agreement already holds via its subscriptions.
 *
 * The add-items picker excludes these: an item the customer holds renews
 * through its subscription, never as a net-new product.
 */
export function getHeldSkus(subscriptions: Subscription[]): Set<string> {
  return new Set(
    subscriptions.flatMap((subscription) => {
      const sku = subscription.lines?.[0]?.item.externalIds?.vendor;
      return sku ? [getPartialSku(sku)] : [];
    }),
  );
}

/** Whether the subscription's SKU can renew at the anniversary date. */
export function canRenewAtAnniversary(
  subscription: Subscription,
  support: Record<string, boolean>,
): boolean {
  const sku = subscription.lines?.[0]?.item.externalIds?.vendor;
  return sku ? support[getPartialSku(sku)] === true : false;
}

export interface OrderDetails {
  externalId: string;
  notes: string;
}

/** Whether the discount applies to a renewal; an unrestricted code applies to any order. */
export function appliesToRenewal(discount: Discount): boolean {
  return appliesToOrderType(discount, 'RENEWAL');
}

/**
 * Whether the discount targets the line's offer.
 *
 * A code carries the offers it was created for as its target list, matched
 * against the item's vendor external id. A code with no targets is unrestricted
 * and applies to every line. The list is stored as one comma-separated string,
 * so an entry that arrives unsplit is split here.
 */
export function appliesToOffer(discount: Discount, vendorExternalId: string): boolean {
  const targets = getTargetOfferIds(discount);
  if (!targets.length) return true;
  const offer = vendorExternalId.trim().toUpperCase();
  return Boolean(offer) && targets.includes(offer);
}

function getTargetOfferIds(discount: Discount): string[] {
  return (discount.targetOfferIds ?? [])
    .flatMap((target) => target.split(','))
    .map((target) => target.trim().toUpperCase())
    .filter(Boolean);
}


/** The discount code applied to each renewal line, keyed by subscription or item id. */
export type DiscountSelections = Record<string, string>;

/**
 * The line's discount codes as its plan selection carries them.
 *
 * A code stays in the wizard state after its line leaves the plan — the
 * customer switched Renew off or removed the net-new product — so codes are
 * read per carried line, never from the state as a whole.
 */
function getLineDiscountCodes(
  discountSelections: DiscountSelections | undefined,
  rowId: string,
): string[] {
  const code = normalizeDiscountCode(discountSelections?.[rowId] ?? '');
  return code ? [code] : [];
}

/**
 * Whether the customer removed the line's code on the Promotions step (Undo).
 *
 * Undo leaves the line's selection empty, while a line the customer never
 * touched has no selection at all. Only the first tells fulfilment to clear the
 * codes stored on the subscription; the second leaves them as they are.
 */
function isLineDiscountCleared(
  discountSelections: DiscountSelections | undefined,
  rowId: string,
): boolean {
  return (
    discountSelections !== undefined &&
    rowId in discountSelections &&
    getLineDiscountCodes(discountSelections, rowId).length === 0
  );
}

/**
 * The eligible inherited code the customer holds for each renewing line's SKU.
 *
 * Adobe's automated preview resolves which reusable auto-applies to a line
 * (and its precedence when several apply), so the map keeps the first eligible
 * code per partial SKU. Ineligible ones — a reusable that no longer qualifies —
 * are left out and surfaced as a warning instead.
 */
export function inheritedCodesBySku(inherited: InheritedDiscount[]): Map<string, string> {
  const codeBySku = new Map<string, string>();
  for (const discount of inherited) {
    if (!discount.eligible) continue;
    const sku = getPartialSku(discount.offerId);
    if (sku && !codeBySku.has(sku)) {
      codeBySku.set(sku, normalizeDiscountCode(discount.code));
    }
  }
  return codeBySku;
}

/** The held reusables Adobe reports as no longer eligible for the customer's lines. */
export function ineligibleInheritedCodes(inherited: InheritedDiscount[]): InheritedDiscount[] {
  return inherited.filter((discount) => !discount.eligible);
}

/**
 * Seed the per-line discount selections with the reusables the customer already
 * holds, so a held reusable auto-applies at renewal without the customer picking
 * it. Only eligible inherited codes are seeded; the customer can still override
 * any line, which replaces the inherited default.
 */
export function buildInheritedDiscountSelections(
  subscriptions: Subscription[],
  inherited: InheritedDiscount[],
): DiscountSelections {
  const codeBySku = inheritedCodesBySku(inherited);
  const selections: DiscountSelections = {};
  for (const subscription of subscriptions) {
    const sku = getPartialSku(subscription.lines?.[0]?.item.externalIds?.vendor ?? '');
    const code = sku ? codeBySku.get(sku) : undefined;
    if (code) {
      selections[subscription.id] = code;
    }
  }
  return selections;
}

export function findDiscountByCode(code: string, discounts: Discount[]): Discount | undefined {
  const wanted = normalizeDiscountCode(code);
  return discounts.find((discount) => normalizeDiscountCode(discount.code) === wanted);
}

/**
 * The wizard's renewal plan as the renewal endpoints expect it.
 *
 * Carries every subscription with its renew decision — the 3YC floor check
 * needs the lapsing ones too — plus the net-new additions and the renewal path
 * chosen on the first step, which decides how the backend validates the plan
 * and is snapshotted on the order for fulfilment. Quantities are expected to
 * have passed the Items step validation; a pending (``null``) quantity is sent
 * as 0, which the backend rejects.
 *
 * ``discountSelections`` stamps each line with the code the customer applied
 * to it on the Promotions step, so a code only ever reaches the line it was
 * picked for; the steps before Promotions build the plan without it. A
 * lapsing subscription never carries a code — there is no line to apply it to.
 * A renewing line whose code the customer removed carries
 * ``clearFlexDiscountCodes`` instead.
 */
export function buildRenewalPlanRequest(
  subscriptions: Subscription[],
  selections: RenewalSelections,
  quantities: RenewalQuantities,
  netNewItems: NetNewItem[],
  renewalPath: RenewalPath,
  discountSelections?: DiscountSelections,
): RenewalPlanBody {
  return {
    renewalPath,
    subscriptions: subscriptions.flatMap((subscription) => {
      const offerId = subscription.lines?.[0]?.item.externalIds?.vendor;
      if (!offerId) return [];
      const renew = isRenewing(subscription, selections);
      return [
        {
          id: subscription.id,
          offerId,
          renew,
          renewalQuantity: renew ? (getRenewalQuantity(subscription, quantities) ?? 0) : 0,
          flexDiscountCodes: renew ? getLineDiscountCodes(discountSelections, subscription.id) : [],
          ...(renew && isLineDiscountCleared(discountSelections, subscription.id)
            ? { clearFlexDiscountCodes: true }
            : {}),
        },
      ];
    }),
    netNewItems: netNewItems.map((item) => ({
      offerId: item.sku,
      quantity: item.quantity ?? 0,
      flexDiscountCodes: getLineDiscountCodes(discountSelections, item.itemId),
    })),
  };
}
