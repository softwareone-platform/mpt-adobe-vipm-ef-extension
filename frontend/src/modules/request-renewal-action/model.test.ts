import {
  appliesToOffer,
  appliesToRenewal,
  buildInheritedDiscountSelections,
  buildInitialRenewalSelections,
  buildRenewalPlanRequest,
  canAddNetNewItems,
  canRenewAtAnniversary,
  findDiscountByCode,
  findRenewAndAddConflict,
  getDefaultRenewalQuantity,
  getDiscountLabel,
  getHeldSkus,
  getRemainingQuantity,
  getRenewalQuantity,
  getRenewalState,
  getStandingQuantity,
  ineligibleInheritedCodes,
  inheritedCodesBySku,
  isDiscountAvailable,
  isEarlyRenewable,
  isIncreaseAllowed,
  isRenewedByDefault,
  isRenewing,
  normalizeDiscountCode,
  withHeldQuantity,
  withRenewedQuantities,
} from './model';
import type { Discount, InheritedDiscount, RenewalPathState, Subscription } from '../shared/model';

describe('isRenewedByDefault', () => {
  it('renews a subscription whose autoRenewal preference is on', () => {
    expect(isRenewedByDefault({ id: 'SUB-1', autoRenew: true })).toBe(true);
  });

  it('lets a subscription lapse when the preference is off or unknown', () => {
    expect(isRenewedByDefault({ id: 'SUB-1', autoRenew: false })).toBe(false);
    expect(isRenewedByDefault({ id: 'SUB-1' })).toBe(false);
  });
});

describe('buildInitialRenewalSelections', () => {
  it('seeds one decision per subscription from its standing preference', () => {
    expect(
      buildInitialRenewalSelections([
        { id: 'SUB-1', autoRenew: true },
        { id: 'SUB-2', autoRenew: false },
        { id: 'SUB-3' },
      ]),
    ).toEqual({ 'SUB-1': true, 'SUB-2': false, 'SUB-3': false });
  });

  it('builds an empty plan for an agreement without subscriptions', () => {
    expect(buildInitialRenewalSelections([])).toEqual({});
  });
});

describe('isRenewing', () => {
  it('prefers the customer selection over the standing preference', () => {
    expect(isRenewing({ id: 'SUB-1', autoRenew: true }, { 'SUB-1': false })).toBe(false);
    expect(isRenewing({ id: 'SUB-1', autoRenew: false }, { 'SUB-1': true })).toBe(true);
  });

  it('falls back to the standing preference without a selection', () => {
    expect(isRenewing({ id: 'SUB-1', autoRenew: true }, {})).toBe(true);
    expect(isRenewing({ id: 'SUB-1', autoRenew: false }, {})).toBe(false);
  });
});

describe('getRenewalQuantity', () => {
  const subscription: Subscription = {
    id: 'SUB-1',
    lines: [{ id: 'ALI-1', quantity: 37, item: { id: 'ITM-1', name: 'Item' } }],
  };

  it('defaults to the standing line quantity', () => {
    expect(getDefaultRenewalQuantity(subscription)).toBe(37);
    expect(getRenewalQuantity(subscription, {})).toBe(37);
  });

  it('prefers the quantity the customer typed, including a cleared input', () => {
    expect(getRenewalQuantity(subscription, { 'SUB-1': 53 })).toBe(53);
    expect(getRenewalQuantity(subscription, { 'SUB-1': null })).toBeNull();
  });

  it('has no quantity for a subscription without lines', () => {
    expect(getDefaultRenewalQuantity({ id: 'SUB-2' })).toBeNull();
    expect(getRenewalQuantity({ id: 'SUB-2' }, {})).toBeNull();
  });
});

describe('getStandingQuantity', () => {
  const lines = [{ id: 'ALI-1', quantity: 10, item: { id: 'ITM-1', name: 'Item' } }];
  const renewalQuantity = (value: string) => ({
    fulfillment: [{ id: 'PAR-1', externalId: 'renewalQuantity', value }],
  });

  it('reads the renewal quantity a Scheduled subscription was changed to', () => {
    const scheduled: Subscription = {
      id: 'SUB-1',
      status: 'Scheduled',
      lines,
      parameters: renewalQuantity('7'),
    };
    expect(getDefaultRenewalQuantity(scheduled)).toBe(7);
    expect(getStandingQuantity(scheduled)).toBe(7);
  });

  it('falls back to the line of a Scheduled subscription without a renewal quantity', () => {
    expect(getStandingQuantity({ id: 'SUB-1', status: 'Scheduled', lines })).toBe(10);
    expect(
      getStandingQuantity({
        id: 'SUB-1',
        status: 'Scheduled',
        lines,
        parameters: renewalQuantity(''),
      }),
    ).toBe(10);
  });

  it('falls back to the line of a Scheduled subscription whose auto-renewal is off', () => {
    const lapsing: Subscription = {
      id: 'SUB-1',
      status: 'Scheduled',
      lines,
      parameters: renewalQuantity('0'),
    };
    expect(getStandingQuantity(lapsing)).toBe(10);
    expect(getDefaultRenewalQuantity(lapsing)).toBe(10);
  });

  it.each(['7abc', '7.5', '-3'])(
    'falls back to the line of a Scheduled subscription whose renewal quantity is %s',
    (value) => {
      expect(
        getStandingQuantity({
          id: 'SUB-1',
          status: 'Scheduled',
          lines,
          parameters: renewalQuantity(value),
        }),
      ).toBe(10);
    },
  );

  it('keeps the line of a live subscription', () => {
    expect(
      getStandingQuantity({ id: 'SUB-1', status: 'Active', lines, parameters: renewalQuantity('7') }),
    ).toBe(10);
  });
});

describe('buildRenewalPlanRequest', () => {
  const subscriptions: Subscription[] = [
    {
      id: 'SUB-1',
      autoRenew: true,
      lines: [
        {
          id: 'ALI-1',
          quantity: 37,
          item: { id: 'ITM-1', name: 'Item', externalIds: { vendor: '65322587CA01A12' } },
        },
      ],
    },
    {
      id: 'SUB-2',
      autoRenew: true,
      lines: [
        {
          id: 'ALI-2',
          quantity: 21,
          item: { id: 'ITM-2', name: 'Item 2', externalIds: { vendor: '65322588CA01A12' } },
        },
      ],
    },
  ];

  it('carries every subscription with its renew decision and quantity', () => {
    const plan = buildRenewalPlanRequest(
      subscriptions,
      { 'SUB-2': false },
      { 'SUB-1': 53 },
      [],
      'anniversary',
    );

    expect(plan).toEqual({
      renewalPath: 'anniversary',
      subscriptions: [
        {
          id: 'SUB-1',
          offerId: '65322587CA01A12',
          renew: true,
          renewalQuantity: 53,
          flexDiscountCodes: [],
        },
        {
          id: 'SUB-2',
          offerId: '65322588CA01A12',
          renew: false,
          renewalQuantity: 0,
          flexDiscountCodes: [],
        },
      ],
      netNewItems: [],
    });
  });

  it('stamps each line with its own discount code', () => {
    const plan = buildRenewalPlanRequest(
      subscriptions,
      {},
      {},
      [
        {
          itemId: 'ITM-9',
          itemName: 'Premiere Pro',
          sku: '65304578CA01A12',
          unitSP: 234,
          quantity: 5,
          recommended: false,
        },
      ],
      'anniversary',
      { 'SUB-1': ' code-one ', 'ITM-9': 'CODE-NET-NEW' },
    );

    expect(plan.subscriptions[0].flexDiscountCodes).toEqual(['CODE-ONE']);
    expect(plan.subscriptions[1].flexDiscountCodes).toEqual([]);
    expect(plan.netNewItems[0].flexDiscountCodes).toEqual(['CODE-NET-NEW']);
  });

  it('marks a renewing line whose code the customer removed', () => {
    const plan = buildRenewalPlanRequest(
      subscriptions,
      { 'SUB-2': false },
      {},
      [],
      'anniversary',
      // Undo leaves an empty selection; a line never touched has none.
      { 'SUB-1': '', 'SUB-2': '' },
    );

    expect(plan.subscriptions[0]).toMatchObject({ flexDiscountCodes: [], clearFlexDiscountCodes: true });
    expect(plan.subscriptions[1]).not.toHaveProperty('clearFlexDiscountCodes');
  });

  it('does not mark a line the customer never touched', () => {
    const plan = buildRenewalPlanRequest(subscriptions, {}, {}, [], 'anniversary', {
      'SUB-1': 'CODE-ONE',
    });

    expect(plan.subscriptions[0]).not.toHaveProperty('clearFlexDiscountCodes');
    expect(plan.subscriptions[1]).not.toHaveProperty('clearFlexDiscountCodes');
  });

  it('keeps a code off a lapsing subscription', () => {
    const plan = buildRenewalPlanRequest(subscriptions, { 'SUB-1': false }, {}, [], 'anniversary', {
      'SUB-1': 'CODE-ONE',
    });

    expect(plan.subscriptions[0].flexDiscountCodes).toEqual([]);
  });

  it('carries the early-renewal path the customer picked on the first step', () => {
    const plan = buildRenewalPlanRequest(subscriptions, {}, {}, [], 'now');

    expect(plan.renewalPath).toBe('now');
  });

  it('maps the net-new additions onto their offer selections', () => {
    const plan = buildRenewalPlanRequest(
      subscriptions,
      {},
      {},
      [
        {
          itemId: 'ITM-9',
          itemName: 'Premiere Pro',
          sku: '65304578CA01A12',
          unitSP: 234,
          quantity: 5,
          recommended: false,
        },
      ],
      'anniversary',
    );

    expect(plan.netNewItems).toEqual([
      { offerId: '65304578CA01A12', quantity: 5, flexDiscountCodes: [] },
    ]);
  });

  it('skips a subscription without a vendor SKU', () => {
    const plan = buildRenewalPlanRequest([{ id: 'SUB-3' }], {}, {}, [], 'anniversary');

    expect(plan.subscriptions).toEqual([]);
  });
});

describe('renewal state helpers', () => {
  const ADOBE_ID = 'a1b2c3d4e5NA';
  const subscription: Subscription = {
    id: 'SUB-1',
    externalIds: { vendor: ADOBE_ID },
    lines: [{ id: 'ALI-1', quantity: 10, item: { id: 'ITM-1', name: 'Item' } }],
  };
  const partial = {
    currentQuantity: 10,
    renewedQuantity: 4,
    state: 'partiallyRenewed' as const,
    remainingQuantity: 6,
    earlyRenewable: true,
    increaseAllowed: false,
  };
  const states = { [ADOBE_ID]: partial };

  it('finds the state by the Adobe subscription id', () => {
    expect(getRenewalState(subscription, states)).toEqual(partial);
    expect(getRenewalState({ id: 'SUB-2' }, states)).toBeUndefined();
  });

  it('reports the seats a further renewal can still carry', () => {
    expect(getRemainingQuantity(subscription, states)).toBe(6);
  });

  it('falls back to the whole line without a state', () => {
    expect(getRemainingQuantity(subscription, {})).toBe(10);
  });

  it('carries the quantity held in Adobe on the line after a partial early renewal', () => {
    const held = withHeldQuantity(subscription, { [ADOBE_ID]: { ...partial, currentQuantity: 25 } });

    expect(held.lines?.[0]).toEqual({ ...subscription.lines?.[0], quantity: 25 });
    expect(subscription.lines?.[0].quantity).toBe(10);
  });

  it('leaves the subscription untouched without a state or once it is in sync', () => {
    expect(withHeldQuantity(subscription, {})).toBe(subscription);
    expect(withHeldQuantity(subscription, states)).toBe(subscription);
  });

  it('defaults a partly early-renewed line to the seats already renewed', () => {
    expect(getDefaultRenewalQuantity(subscription, states)).toBe(4);
  });

  it('defaults a fully early-renewed line to its renewed total', () => {
    const renewed = { [ADOBE_ID]: { ...partial, renewedQuantity: 10, remainingQuantity: 0 } };

    expect(getDefaultRenewalQuantity(subscription, renewed)).toBe(10);
  });

  it('defaults to the line quantity before any early renewal', () => {
    const notRenewed = { [ADOBE_ID]: { ...partial, renewedQuantity: 0, remainingQuantity: 10 } };

    expect(getDefaultRenewalQuantity(subscription, notRenewed)).toBe(10);
    expect(getDefaultRenewalQuantity(subscription, {})).toBe(10);
  });

  it('seeds an untouched, early-renewed line with its renewed seats', () => {
    const held = withHeldQuantity(subscription, states);

    expect(withRenewedQuantities([held], {}, states)).toEqual({ 'SUB-1': 4 });
  });

  it('keeps the quantity the customer typed over the renewed seats, a cleared input included', () => {
    expect(withRenewedQuantities([subscription], { 'SUB-1': 10 }, states)).toEqual({ 'SUB-1': 10 });
    expect(withRenewedQuantities([subscription], { 'SUB-1': null }, states)).toEqual({
      'SUB-1': null,
    });
  });

  it('seeds nothing for a line never early-renewed', () => {
    const notRenewed = { [ADOBE_ID]: { ...partial, renewedQuantity: 0, remainingQuantity: 10 } };

    expect(withRenewedQuantities([subscription], {}, notRenewed)).toEqual({});
    expect(withRenewedQuantities([subscription], {}, {})).toEqual({});
  });

  it('keeps a line the customer holds unless Adobe retired the SKU', () => {
    expect(isEarlyRenewable(subscription, {})).toBe(true);
    expect(isEarlyRenewable(subscription, states)).toBe(true);
    expect(
      isEarlyRenewable(subscription, { [ADOBE_ID]: { ...partial, earlyRenewable: false } }),
    ).toBe(false);
  });

  it('leaves a Scheduled subscription out of the early path', () => {
    expect(isEarlyRenewable({ ...subscription, status: 'Scheduled' }, states)).toBe(false);
  });

  it('offers an increase only on a fully renewed line of the early path', () => {
    const renewed = { [ADOBE_ID]: { ...partial, increaseAllowed: true } };
    expect(isIncreaseAllowed(subscription, renewed, 'now')).toBe(true);
    expect(isIncreaseAllowed(subscription, renewed, 'anniversary')).toBe(false);
    expect(isIncreaseAllowed(subscription, states, 'now')).toBe(false);
    expect(isIncreaseAllowed(subscription, {}, 'now')).toBe(false);
  });
});

describe('canAddNetNewItems', () => {
  const pathState: RenewalPathState = {
    anniversaryDate: '2026-10-28',
    window: 'open',
    windowOpensDays: 30,
    windowClosesDays: 2,
    hasActiveSubscriptions: true,
    lockedPath: null,
  };
  const closed: RenewalPathState = { ...pathState, window: 'tooLate' };

  it('always offers new products on renew now', () => {
    expect(canAddNetNewItems('now', pathState)).toBe(true);
    expect(canAddNetNewItems('now', closed)).toBe(true);
    expect(canAddNetNewItems('now', null)).toBe(true);
  });

  it('offers new products at the anniversary only while the window is open', () => {
    expect(canAddNetNewItems('anniversary', pathState)).toBe(true);
    expect(canAddNetNewItems('anniversary', closed)).toBe(false);
    expect(canAddNetNewItems('anniversary', null)).toBe(false);
  });
});

describe('findRenewAndAddConflict', () => {
  const renewalLine = { lineNumber: 1, itemId: 'ITM-1', isNetNew: false, renewedQuantity: null };
  const increase = { ...renewalLine, currentQuantity: 37, renewalQuantity: 53 };
  const decrease = { ...renewalLine, lineNumber: 2, itemId: 'ITM-2', currentQuantity: 10, renewalQuantity: 6 };
  const netNew = {
    lineNumber: 3,
    itemId: 'ITM-3',
    isNetNew: true,
    currentQuantity: null,
    renewalQuantity: 22,
    renewedQuantity: null,
  };

  it('reports both sides when an increase meets a renewal change', () => {
    expect(findRenewAndAddConflict([increase, decrease], 'now')).toEqual({
      renewals: [decrease],
      additions: [increase],
    });
  });

  it('counts a net-new product as an addition', () => {
    expect(findRenewAndAddConflict([decrease, netNew], 'now')).toEqual({
      renewals: [decrease],
      additions: [netNew],
    });
  });

  it('accepts a basket that only renews or only adds', () => {
    expect(findRenewAndAddConflict([decrease], 'now')).toBeNull();
    expect(findRenewAndAddConflict([increase, netNew], 'now')).toBeNull();
  });

  it('counts an unchanged line as a renewal, since it still rides the renew-mode order', () => {
    const unchanged = { ...renewalLine, currentQuantity: 37, renewalQuantity: 37 };

    expect(findRenewAndAddConflict([unchanged, netNew], 'now')).toEqual({
      renewals: [unchanged],
      additions: [netNew],
    });
  });

  it('accepts a new product beside a line already renewed in full', () => {
    const renewed = { ...renewalLine, currentQuantity: 5, renewalQuantity: 5, renewedQuantity: 5 };

    expect(findRenewAndAddConflict([renewed, netNew], 'now')).toBeNull();
  });

  it('accepts a new product beside a line kept at its partly renewed quantity', () => {
    const renewed = { ...renewalLine, currentQuantity: 5, renewalQuantity: 3, renewedQuantity: 3 };

    expect(findRenewAndAddConflict([renewed, netNew], 'now')).toBeNull();
  });

  it('counts a line renewing beyond its renewed quantity as a renewal', () => {
    const renewing = { ...renewalLine, currentQuantity: 5, renewalQuantity: 4, renewedQuantity: 3 };

    expect(findRenewAndAddConflict([renewing, netNew], 'now')).toEqual({
      renewals: [renewing],
      additions: [netNew],
    });
  });

  it('forbids nothing at the anniversary', () => {
    expect(findRenewAndAddConflict([increase, decrease], 'anniversary')).toBeNull();
  });
});

describe('getHeldSkus', () => {
  it('collects the partial SKU of every subscription line', () => {
    const skus = getHeldSkus([
      {
        id: 'SUB-1',
        lines: [
          {
            id: 'ALI-1',
            quantity: 1,
            item: { id: 'ITM-1', name: 'Item', externalIds: { vendor: '65322587CA01A12' } },
          },
        ],
      },
      { id: 'SUB-2' },
    ]);

    expect(skus).toEqual(new Set(['65322587CA']));
  });
});

describe('canRenewAtAnniversary', () => {
  const subscription: Subscription = {
    id: 'SUB-1',
    lines: [
      {
        id: 'ALI-1',
        quantity: 1,
        item: { id: 'ITM-1', name: 'Item', externalIds: { vendor: '65322587CA01A12' } },
      },
    ],
  };

  it('accepts a subscription whose SKU supports auto-renewal', () => {
    expect(canRenewAtAnniversary(subscription, { '65322587CA': true })).toBe(true);
  });

  it('rejects a SKU without support, and one that was never looked up', () => {
    expect(canRenewAtAnniversary(subscription, { '65322587CA': false })).toBe(false);
    expect(canRenewAtAnniversary(subscription, {})).toBe(false);
  });

  it('rejects a subscription carrying no SKU', () => {
    expect(canRenewAtAnniversary({ id: 'SUB-2' }, { '65322587CA': true })).toBe(false);
  });
});

describe('normalizeDiscountCode', () => {
  it('trims and upper-cases the typed code', () => {
    expect(normalizeDiscountCode('  code-one ')).toBe('CODE-ONE');
  });
});

describe('isDiscountAvailable', () => {
  const discount: Discount = { id: 'DSC-1', code: 'CODE-ONE' };

  it('offers a code the customer has not redeemed', () => {
    expect(isDiscountAvailable(discount)).toBe(true);
    expect(isDiscountAvailable({ ...discount, redeemedAt: null })).toBe(true);
  });

  it('takes a redeemed single-use code out of play', () => {
    expect(isDiscountAvailable({ ...discount, redeemedAt: '2026-03-04T10:00:00+00:00' })).toBe(
      false,
    );
  });

  it('keeps a reusable code in play after its redemption', () => {
    expect(
      isDiscountAvailable({
        ...discount,
        reusable: true,
        redeemedAt: '2026-03-04T10:00:00+00:00',
      }),
    ).toBe(true);
  });
});

describe('appliesToRenewal', () => {
  const discount: Discount = { id: 'DSC-1', code: 'CODE-ONE' };

  it('applies an unrestricted code to a renewal', () => {
    expect(appliesToRenewal(discount)).toBe(true);
    expect(appliesToRenewal({ ...discount, applicableOrderTypes: [] })).toBe(true);
  });

  it('applies a code listing the renewal order type', () => {
    expect(appliesToRenewal({ ...discount, applicableOrderTypes: ['NEW', 'RENEWAL'] })).toBe(true);
  });

  it('leaves out a code restricted to other order types', () => {
    expect(appliesToRenewal({ ...discount, applicableOrderTypes: ['NEW'] })).toBe(false);
  });
});

describe('appliesToOffer', () => {
  const discount: Discount = { id: 'DSC-1', code: 'CODE-ONE' };

  it('applies a code with no targets to every line', () => {
    expect(appliesToOffer(discount, '65322651CA02A12')).toBe(true);
    expect(appliesToOffer({ ...discount, targetOfferIds: [] }, '65322651CA02A12')).toBe(true);
  });

  it('applies a targeted code to the offers it lists', () => {
    const targeted = { ...discount, targetOfferIds: ['65322651CA02A12', '11083117CA01A12'] };

    expect(appliesToOffer(targeted, '11083117CA01A12')).toBe(true);
    expect(appliesToOffer(targeted, ' 11083117ca01a12 ')).toBe(true);
  });

  it('reads a target list that arrives as one comma-separated entry', () => {
    const targeted = { ...discount, targetOfferIds: ['65322651CA02A12,11083117CA01A12'] };

    expect(appliesToOffer(targeted, '11083117CA01A12')).toBe(true);
    expect(appliesToOffer(targeted, '30001846CB')).toBe(false);
  });

  it('leaves out a targeted code on another offer', () => {
    const targeted = { ...discount, targetOfferIds: ['65322651CA02A12'] };

    expect(appliesToOffer(targeted, '11083117CA01A12')).toBe(false);
    expect(appliesToOffer(targeted, '')).toBe(false);
  });
});

describe('getDiscountLabel', () => {
  it('reads the code alone when it carries no name', () => {
    expect(getDiscountLabel({ id: 'DSC-1', code: 'CODE-ONE' })).toBe('CODE-ONE');
    expect(getDiscountLabel({ id: 'DSC-1', code: 'CODE-ONE', name: '  ' })).toBe('CODE-ONE');
  });

  it('reads the name in brackets after the code', () => {
    expect(getDiscountLabel({ id: 'DSC-1', code: 'CODE-ONE', name: 'Spring promo' })).toBe(
      'CODE-ONE (Spring promo)',
    );
  });
});

describe('findDiscountByCode', () => {
  const discounts: Discount[] = [{ id: 'DSC-1', code: 'CODE-ONE' }];

  it('matches a known code regardless of its case', () => {
    expect(findDiscountByCode('code-one', discounts)?.id).toBe('DSC-1');
  });

  it('returns nothing for a code the store does not hold', () => {
    expect(findDiscountByCode('CODE-TWO', discounts)).toBeUndefined();
  });
});

const inherited = (overrides: Partial<InheritedDiscount> = {}): InheritedDiscount => ({
  offerId: '65304470CA01A12',
  subscriptionId: '',
  code: 'black_friday',
  adobeId: 'adobe-1',
  eligible: true,
  name: 'Black Friday',
  description: '',
  discountLockEndDate: '',
  discountValues: [],
  ...overrides,
});

describe('inheritedCodesBySku', () => {
  it('keys the eligible codes by partial SKU, normalized', () => {
    const map = inheritedCodesBySku([inherited()]);

    expect(map.get('65304470CA')).toBe('BLACK_FRIDAY');
  });

  it('leaves out an ineligible code', () => {
    const map = inheritedCodesBySku([inherited({ eligible: false })]);

    expect(map.size).toBe(0);
  });

  it('keeps the first eligible code for a SKU', () => {
    const map = inheritedCodesBySku([
      inherited({ code: 'FIRST' }),
      inherited({ code: 'SECOND' }),
    ]);

    expect(map.get('65304470CA')).toBe('FIRST');
  });
});

describe('ineligibleInheritedCodes', () => {
  it('returns only the reusables that no longer qualify', () => {
    const result = ineligibleInheritedCodes([
      inherited({ code: 'KEEP' }),
      inherited({ code: 'DROP', eligible: false }),
    ]);

    expect(result.map((discount) => discount.code)).toEqual(['DROP']);
  });
});

describe('buildInheritedDiscountSelections', () => {
  const subscriptions: Subscription[] = [
    {
      id: 'SUB-1',
      name: 'Subscription One',
      lines: [{ id: 'ALI-1', quantity: 5, item: { id: 'ITM-1', name: 'Item One', externalIds: { vendor: '65304470CA' } } }],
    },
  ];

  it('seeds a renewing line with the eligible reusable it holds', () => {
    const selections = buildInheritedDiscountSelections(subscriptions, [inherited()]);

    expect(selections).toEqual({ 'SUB-1': 'BLACK_FRIDAY' });
  });

  it('seeds nothing when no held reusable matches the line SKU', () => {
    const selections = buildInheritedDiscountSelections(subscriptions, [
      inherited({ offerId: '99999999CA01A12' }),
    ]);

    expect(selections).toEqual({});
  });

  it('seeds nothing for an ineligible reusable', () => {
    const selections = buildInheritedDiscountSelections(subscriptions, [
      inherited({ eligible: false }),
    ]);

    expect(selections).toEqual({});
  });
});

