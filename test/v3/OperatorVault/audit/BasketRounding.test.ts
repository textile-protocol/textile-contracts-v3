/**
 * Found while fixing Hashlock second audit M-01, not in the report — the fee basket's
 * rounding was charged as performance
 *
 * The basket was valued in whole units rounded down, and carried from one supply to
 * the next in whole units. A redemption floors its payout, so the holders keep the
 * rest rounded up: the basket then read one unit under the inventory and the next
 * priced checkpoint charged the performance fee on it. With a whole-token corridor
 * that unit is a token. A redeemer can size the request so its own payout loses
 * nothing, and the fee recipient can be that redeemer, every epoch.
 *
 * Remediation: the basket legs are stored per share rounded down, carried between
 * supplies per share, and valued in whole units rounded up.
 */
import { expect } from 'chai'

import * as math from '../../../../constants/src/operatorVaultMath'
import { WAD, deployOperatorVault, type DeployedVault } from '../fixtures/operatorVault.fixture'
import {
  closeAndProcessDeposit,
  closeAndSettleRedeem,
  seedCorridorShares,
  seedShares,
} from '../helpers/vaultLifecycle'

const PRICE = 100n * WAD // one whole corridor token is worth 100 settlement
const FEE = WAD / 5n

for (const decimals of [18, 6]) {
  describe(`fee basket rounding — ${decimals}-decimal settlement, whole-token corridor`, function () {
    const stable = (n: bigint) => n * 10n ** BigInt(decimals)

    /** 100,000 settlement and 1,000 corridor tokens behind 200,000 shares, no management fee. */
    async function book(perfFloorEnabled = false): Promise<DeployedVault> {
      const ctx = await deployOperatorVault({
        settlementDecimals: decimals,
        corridorDecimals: 0,
        performanceFeeWad: FEE,
        perfFloorEnabled,
        minDepositAssets: stable(100n),
        minDepositCorridor: 1n,
        minRedeemShares: stable(1n),
        maxOrderInputSettlement: stable(1_000_000n),
        maxOrderInputCorridor: 1_000_000n,
      })
      await seedShares(ctx, ctx.lp1, stable(100_000n), PRICE)
      await seedCorridorShares(ctx, ctx.lp2, 1_000n, PRICE)
      return ctx
    }

    /** Every fee share is a performance share: the management fee is off. */
    const feeShares = async ({ vault, feeRecipient, protocolFeeRecipient }: DeployedVault) =>
      (await vault.balanceOf(feeRecipient.address)) + (await vault.balanceOf(protocolFeeRecipient.address))

    /** lp1 redeems the shares that pay out just over five corridor tokens, so the payout floors nothing away. */
    async function redeemFiveTokens(ctx: DeployedVault): Promise<void> {
      const { vault, lp1 } = ctx
      const shares = (5n * (await vault.totalSupply())) / (await vault.freeCorridor()) + 1n
      await vault.connect(lp1).requestRedeem(shares, lp1.address, lp1.address)
      const epochId = await closeAndSettleRedeem(ctx, undefined, PRICE)
      await vault.connect(lp1).claim(epochId, lp1.address, lp1.address)
    }

    /** A priced checkpoint that moves nothing but a minimum deposit. */
    async function checkpoint(ctx: DeployedVault, price = PRICE): Promise<void> {
      const { vault, lp1 } = ctx
      await vault.connect(lp1).requestDeposit(stable(100n), lp1.address, lp1.address)
      await closeAndProcessDeposit(ctx, undefined, price)
    }

    it('charges no performance fee when redemptions leave nothing gained', async function () {
      const ctx = await book()
      const held = await ctx.corridor.balanceOf(ctx.lp1.address)
      for (let epoch = 0; epoch < 3; epoch++) await redeemFiveTokens(ctx)
      await checkpoint(ctx)
      expect(await feeShares(ctx)).to.equal(0n)
      // And no fee minted inside a settlement dilutes the redeemer out of a token.
      expect((await ctx.corridor.balanceOf(ctx.lp1.address)) - held).to.equal(15n)
    })

    it('carries the basket through deposits without losing a unit of it', async function () {
      const ctx = await book()
      const { vault, harness } = ctx
      await redeemFiveTokens(ctx)
      for (let epoch = 0; epoch < 3; epoch++) await checkpoint(ctx)

      const [mark, supply] = await Promise.all([vault.basketMark(), vault.totalSupply()])
      expect(await harness.basketTotal(mark.corridorWad, supply)).to.equal(await vault.freeCorridor())
      expect(await harness.basketTotal(mark.settlementWad, supply)).to.equal(await vault.freeSettlement())
      expect(await feeShares(ctx)).to.equal(0n)
    })

    it('still charges a gain made after a redemption, in full', async function () {
      const ctx = await book()
      const { vault, settlement, corridor } = ctx
      await redeemFiveTokens(ctx)

      // Seven tokens and 300 settlement arrive from trading: a gain of 1,000.
      await corridor.mint(vault.target, 7n)
      await settlement.mint(vault.target, stable(300n))
      const supply = await vault.totalSupply()
      const nav = (await vault.freeSettlement()) + (await vault.freeCorridor()) * stable(100n)
      await checkpoint(ctx)

      expect(await feeShares(ctx)).to.equal(math.performanceFeeShares(nav, supply, stable(1_000n), FEE))
    })

    it('keeps the corridor leg whole when the never-underwater floor caps a charge', async function () {
      const ctx = await book(true)
      const { vault, harness, settlement } = ctx
      await redeemFiveTokens(ctx)

      // The token falls to 90 while trading earns 20,000: over the basket, but only 10,050 over the high.
      await settlement.mint(vault.target, stable(20_000n))
      await checkpoint(ctx, 90n * WAD)
      expect(await feeShares(ctx)).to.be.greaterThan(0n)

      const [mark, supply] = await Promise.all([vault.basketMark(), vault.totalSupply()])
      expect(await harness.basketTotal(mark.corridorWad, supply)).to.equal(await vault.freeCorridor())
    })
  })
}
