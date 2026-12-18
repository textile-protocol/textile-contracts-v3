/**
 * Hashlock second audit, fix review — what a redemption rounds away was charged as performance
 *
 * A redemption epoch is paid each leg's share of the inventory, rounded down. The
 * fraction of a unit that rounds away stays with the remaining holders, and nothing
 * told the fee basket. The basket rounds up where it is valued, which hides less than
 * one unit, but the fractions of successive epochs add up. With a whole-token corridor,
 * a small request added to someone else's epoch makes that fraction 0.99 of a token
 * every time, and every second epoch the performance fee was charged on a whole token
 * that nobody earned. The fee recipient can be the one who adds the request.
 *
 * The absolute mark had the same gap. When the never-underwater floor is the fee
 * threshold, the fraction lifted NAV over the mark and was charged at every epoch.
 *
 * Remediation: the checkpoint that settles a redemption epoch adds what its payout
 * rounds away to the basket, and its value to the absolute mark.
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
  describe(`Hashlock 2nd audit fix review — redemption rounding, ${decimals}-decimal settlement`, function () {
    const stable = (n: bigint) => n * 10n ** BigInt(decimals)

    /** 100,000 settlement and 1,000 whole corridor tokens behind 200,000 shares, no management fee. */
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

    /**
     * lp1 redeems the shares owed exactly 50 corridor tokens. lp2 adds a request that
     * brings the epoch to 50.99 tokens, so its payout rounds 0.99 of a token away.
     */
    async function redeemJustUnderAToken(ctx: DeployedVault, price = PRICE): Promise<void> {
      const { vault, lp1, lp2 } = ctx
      const [supply, tokens] = await Promise.all([vault.totalSupply(), vault.freeCorridor()])
      const fifty = (50n * supply + tokens - 1n) / tokens
      const added = (5_099n * supply) / (100n * tokens) - fifty
      await vault.connect(lp1).requestRedeem(fifty, lp1.address, lp1.address)
      await vault.connect(lp2).requestRedeem(added, lp2.address, lp2.address)
      const reserved = await vault.reservedCorridor()
      await closeAndSettleRedeem(ctx, undefined, price)
      expect((await vault.reservedCorridor()) - reserved).to.equal(50n)
    }

    /** A priced checkpoint that moves nothing but a minimum deposit. */
    async function checkpoint(ctx: DeployedVault, price = PRICE): Promise<void> {
      const { vault, lp1 } = ctx
      await vault.connect(lp1).requestDeposit(stable(100n), lp1.address, lp1.address)
      await closeAndProcessDeposit(ctx, undefined, price)
    }

    it('charges no performance fee on what redemptions round away', async function () {
      const ctx = await book()
      for (let epoch = 0; epoch < 4; epoch++) {
        await redeemJustUnderAToken(ctx)
        await checkpoint(ctx)
      }
      expect(await feeShares(ctx)).to.equal(0n)
    })

    it('charges none of it while the never-underwater floor is the fee threshold', async function () {
      const ctx = await book(true)
      // The token falls to 90 and trading earns 30,000. The 20,000 over the high is charged
      // and the rest stays owed, so from here the absolute mark is the threshold.
      const low = 90n * WAD
      await ctx.settlement.mint(ctx.vault.target, stable(30_000n))
      await checkpoint(ctx, low)
      const charged = await feeShares(ctx)
      expect(charged).to.be.greaterThan(0n)

      for (let epoch = 0; epoch < 4; epoch++) {
        await redeemJustUnderAToken(ctx, low)
        await checkpoint(ctx, low)
      }
      // The marks are stored rounded down, which leaves dust: under a billionth of a share.
      expect(await feeShares(ctx)).to.be.closeTo(charged, stable(1n) / 10n ** 9n)
    })

    it('keeps the basket on the inventory through those redemptions', async function () {
      const ctx = await book()
      const { vault, harness } = ctx
      for (let epoch = 0; epoch < 2; epoch++) await redeemJustUnderAToken(ctx)

      const [mark, supply] = await Promise.all([vault.basketMark(), vault.totalSupply()])
      expect(await harness.basketTotal(mark.corridorWad, supply)).to.equal(await vault.freeCorridor())
      expect(await harness.basketTotal(mark.settlementWad, supply)).to.equal(await vault.freeSettlement())
    })

    it('still charges a gain made after such redemptions, in full', async function () {
      const ctx = await book()
      const { vault, settlement, corridor } = ctx
      for (let epoch = 0; epoch < 2; epoch++) await redeemJustUnderAToken(ctx)

      // Seven tokens and 300 settlement arrive from trading: a gain of 1,000.
      await corridor.mint(vault.target, 7n)
      await settlement.mint(vault.target, stable(300n))
      const supply = await vault.totalSupply()
      const nav = (await vault.freeSettlement()) + (await vault.freeCorridor()) * stable(100n)
      await checkpoint(ctx)

      expect(await feeShares(ctx)).to.equal(math.performanceFeeShares(nav, supply, stable(1_000n), FEE))
    })
  })
}
