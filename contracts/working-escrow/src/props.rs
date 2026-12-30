use super::*;
extern crate std;
use proptest::prelude::*;
use soroban_sdk::I256;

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
        prop_assert_eq!(ceiling_of(collateral * 100_000_000_000, note, cash, 18, 7, c, l), seven);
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

    /// Whatever a closing spent, the escrow never owes the caller more than
    /// the buyer's cash left. The fee never pushes the buyer above what it
    /// may spend. The caller pays only what the buyer could not, plus at
    /// most the stroops of Blend's rounding when the buyer has none left to
    /// bear them.
    #[test]
    fn settle_split_stays_inside_the_cash(
        funds in 0i128..2_000 * SCALAR_7,
        cap in 0i128..2_000 * SCALAR_7,
        max_topup in 0i128..2_000 * SCALAR_7,
        share in 0i128..=1_000,
        lost in 0i128..4,
        debt in 0i128..4_000 * SCALAR_7,
        earns_fee in any::<bool>(),
    ) {
        let usable = funds.min(cap);
        let lost = lost.min(funds + max_topup);
        let spent = (funds + max_topup - lost) * share / 1_000;
        let left = funds + max_topup - spent - lost;
        let used = (spent - usable).max(0);
        match settle_split(funds, usable, max_topup, left, lost, debt, earns_fee) {
            Ok((due, fee)) => {
                prop_assert!(due >= 0 && due <= left, "due {} left {}", due, left);
                prop_assert!(fee >= 0 && fee <= due);
                prop_assert!(earns_fee || fee == 0);
                let buyer_paid = funds - (left - due);
                prop_assert!(buyer_paid <= spent.min(usable) + lost + fee);
                prop_assert!(fee == 0 || buyer_paid <= usable);
                let caller_paid = max_topup - (due - fee);
                prop_assert!(caller_paid >= used && caller_paid <= used + lost);
            }
            Err(error) => {
                prop_assert_eq!(error, EscrowError::TopupTooLow);
                prop_assert!(used > max_topup);
            }
        }
    }

    /// A withdrawal of `free_cash_of` passes Blend's check at any bToken
    /// rate from 1 to 5 cash units, and lends nothing out it does not hold.
    #[test]
    fn free_cash_passes_blend_check_at_any_b_rate(
        b_supply in 1i128..1_000_000_000 * SCALAR_7,
        b_rate in 1_000_000_000_000i128..5_000_000_000_000,
        used in 0i128..=1_000,
        d_rate in 1_000_000_000_000i128..6_000_000_000_000,
    ) {
        let supplied = b_supply * b_rate / 1_000_000_000_000;
        let d_supply = supplied * used / 1_000 * 1_000_000_000_000 / d_rate;
        let free = free_cash_of(b_supply, b_rate, d_supply, d_rate);
        if free > 0 {
            prop_assert!(super::test::blend_lets_out(b_supply, b_rate, d_supply, d_rate, free));
        }
    }

    /// `mul_div` gives the host's 256-bit quotient and remainder, for
    /// products that fit an i128 and for those that do not.
    #[test]
    fn mul_div_matches_256_bit_arithmetic(
        a in prop_oneof![0i128..1i128 << 40, 0i128..i128::MAX],
        b in prop_oneof![0i128..1i128 << 40, 0i128..1i128 << 80],
        d in prop_oneof![1i128..1i128 << 40, 1i128..i128::MAX],
    ) {
        let e = Env::default();
        let product = I256::from_i128(&e, a).mul(&I256::from_i128(&e, b));
        let divisor = I256::from_i128(&e, d);
        let quotient = product.div(&divisor);
        if let Some(q) = quotient.to_i128() {
            let r = product.sub(&quotient.mul(&divisor)).to_i128().unwrap();
            prop_assert_eq!(mul_div(a, b, d), (q, r));
        }
    }
}
