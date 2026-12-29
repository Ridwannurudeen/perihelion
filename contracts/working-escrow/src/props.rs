use super::*;
extern crate std;
use proptest::prelude::*;

const SCALAR_14: i128 = 100_000_000_000_000;

/// The same rule rounded down at every step.
fn floor_ceiling(collateral: i128, note: i128, cash: i128, c: i128, l: i128) -> i128 {
    collateral * note / cash * c / SCALAR_7 * l / SCALAR_7
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2_000))]

    /// `ceiling_of` never falls below the rule rounded down and exceeds it by
    /// at most one stroop per rounding, so `open` never accepts cash below
    /// the debt at which Blend lets a liquidation start.
    #[test]
    fn ceiling_rounds_up_by_at_most_three_stroops(
        collateral in 0i128..1_000_000_000 * SCALAR_7,
        note in 1i128..10 * SCALAR_14,
        cash in SCALAR_14 / 2..2 * SCALAR_14,
        c in 0i128..=SCALAR_7,
        l in 0i128..=SCALAR_7,
    ) {
        let up = ceiling_of(collateral, note, cash, 7, 7, c, l);
        let down = floor_ceiling(collateral, note, cash, c, l);
        prop_assert!(up >= down);
        prop_assert!(up <= down + 3);
        // Exact in rationals: up >= collateral * note * c * l / (cash * 10^14).
        // Checked step by step, since the full product overflows i128.
        let value = (collateral * note + cash - 1) / cash;
        prop_assert!(value * cash >= collateral * note);
        let value_c = (value * c + SCALAR_7 - 1) / SCALAR_7;
        prop_assert!(value_c * SCALAR_7 >= value * c);
        prop_assert!(up * SCALAR_7 >= value_c * l);
    }

    /// More shares or a higher share price never lower the ceiling.
    #[test]
    fn ceiling_is_monotone(
        collateral in 0i128..1_000_000_000 * SCALAR_7,
        extra in 0i128..1_000 * SCALAR_7,
        note in 1i128..10 * SCALAR_14,
        rise in 0i128..SCALAR_14,
        cash in SCALAR_14 / 2..2 * SCALAR_14,
        c in 0i128..=SCALAR_7,
        l in 0i128..=SCALAR_7,
    ) {
        let base = ceiling_of(collateral, note, cash, 7, 7, c, l);
        prop_assert!(ceiling_of(collateral + extra, note, cash, 7, 7, c, l) >= base);
        prop_assert!(ceiling_of(collateral, note + rise, cash, 7, 7, c, l) >= base);
    }

    /// Blend values each reserve in its own decimals: a NOTE unit at 6
    /// decimals is worth ten at 7, and one at 8 a tenth, and cash at 18
    /// decimals counts each 7-decimal unit as 10^11.
    #[test]
    fn ceiling_follows_each_reserve_decimals(
        collateral in 0i128..100_000_000 * SCALAR_7,
        note in 1i128..10 * SCALAR_14,
        cash in SCALAR_14 / 2..2 * SCALAR_14,
        c in 0i128..=SCALAR_7,
        l in 0i128..=SCALAR_7,
    ) {
        let seven = ceiling_of(collateral, note, cash, 7, 7, c, l);
        prop_assert_eq!(ceiling_of(collateral, note, cash, 6, 7, c, l), ceiling_of(collateral * 10, note, cash, 7, 7, c, l));
        prop_assert_eq!(ceiling_of(collateral * 10, note, cash, 8, 7, c, l), seven);
        let wide = ceiling_of(collateral, note, cash, 7, 18, c, l);
        let down = floor_ceiling(collateral, note, cash, c, l);
        prop_assert!(wide >= down * 100_000_000_000);
        prop_assert!(wide <= seven * 100_000_000_000);
    }
    /// The fee is never negative, never above the spare cash and never above
    /// ten basis points of the debt.
    #[test]
    fn closer_fee_stays_inside_its_bounds(
        debt in 0i128..1_000_000_000 * SCALAR_7,
        spare in -1_000 * SCALAR_7..1_000_000 * SCALAR_7,
    ) {
        let fee = closer_fee(debt, spare);
        prop_assert!(fee >= 0);
        prop_assert!(fee <= spare.max(0));
        prop_assert!(fee * 10_000 <= debt * CLOSER_FEE_BPS);
        if spare >= debt {
            prop_assert_eq!(fee, debt * CLOSER_FEE_BPS / 10_000);
        }
    }
}
