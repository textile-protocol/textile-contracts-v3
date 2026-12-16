/**
 * Hashlock second audit M-01 — the basket mark resolved to one corridor token per share
 *
 * Shares take the settlement asset's decimals, so at WAD precision an 18-decimal
 * settlement vault could only record whole corridor atoms per whole share. With a
 * whole-token corridor the mark rounded up to a token per share, the basket read
 * back far above the inventory it stood for, and the performance fee found no gain.
 *
 * Remediation: the basket legs are stored at `VaultLib.BASKET_SCALE` (1e36).
 */
import { expect } from 'chai'

import * as math from '../../../../constants/src/operatorVaultMath'
import { WAD, deployOperatorVault } from '../fixtures/operatorVault.fixture'
import { closeAndProcessDeposit, seedCorridorShares, seedShares } from '../helpers/vaultLifecycle'

const stable = (n: bigint) => n * WAD
const PRICE = stable(100n) // one whole corridor token is worth 100 settlement
const FEE = WAD / 10n

const deploy = () =>
  deployOperatorVault({
    settlementDecimals: 18,
    corridorDecimals: 0,
    performanceFeeWad: FEE,
    minDepositAssets: stable(100n),
    minDepositCorridor: 1n,
    minRedeemShares: stable(1n),
    maxOrderInputSettlement: stable(1_000_000n),
    maxOrderInputCorridor: 1_000_000n,
  })

describe('Hashlock 2nd audit M-01 — the basket mark keeps a whole-token corridor exact', function () {
  it('reads a whole-token basket back to its units at 18-decimal share supply', async function () {
    const { harness } = await deploy()
    const supply = stable(2_000n)
    for (const units of [1n, 10n, 1_999n]) {
      const mark = await harness.basketPerShare(units, supply)
      expect(mark).to.equal(math.basketPerShare(units, supply))
      expect(await harness.basketTotal(mark, supply)).to.equal(units)
      // A settlement deposit that leaves the corridor leg alone must not credit new shares with it.
      const grown = supply + stable(1n)
      expect(await harness.basketTotal(await harness.basketPerShare(units, grown), grown)).to.equal(units)
    }
  })

  it('charges the performance fee on a gain made after a whole-token corridor deposit', async function () {
    const ctx = await deploy()
    const { vault, settlement, lp1, lp2 } = ctx
    await seedShares(ctx, lp1, stable(1_000n), PRICE)
    await seedCorridorShares(ctx, lp2, 10n, PRICE)
    const supply = await vault.totalSupply()
    expect(supply).to.equal(stable(2_000n))

    // 500 of trading profit on a 2,000 basket; the next priced checkpoint owes 10% of it.
    await settlement.mint(vault.target, stable(500n))
    await vault.connect(lp1).requestDeposit(stable(100n), lp1.address, lp1.address)
    await closeAndProcessDeposit(ctx, undefined, PRICE)

    const charged =
      (await vault.balanceOf(ctx.feeRecipient.address)) + (await vault.balanceOf(ctx.protocolFeeRecipient.address))
    expect(charged).to.equal(math.performanceFeeShares(stable(2_500n), supply, stable(500n), FEE))
  })

  it('does not let one donated corridor token hide every later gain', async function () {
    const ctx = await deploy()
    const { vault, settlement, corridor, lp1 } = ctx
    await seedShares(ctx, lp1, stable(200_000n), PRICE)
    const charged = async () =>
      (await vault.balanceOf(ctx.feeRecipient.address)) + (await vault.balanceOf(ctx.protocolFeeRecipient.address))

    // The donation is a 100 gain; charging it re-bases the basket onto 200,000 + one token.
    await corridor.mint(vault.target, 1n)
    await vault.connect(lp1).requestDeposit(stable(100n), lp1.address, lp1.address)
    await closeAndProcessDeposit(ctx, undefined, PRICE)
    const afterDonation = await charged()
    expect(afterDonation).to.be.greaterThan(0n)

    await settlement.mint(vault.target, stable(50_000n))
    await vault.connect(lp1).requestDeposit(stable(100n), lp1.address, lp1.address)
    await closeAndProcessDeposit(ctx, undefined, PRICE)
    // 10% of the 50,000 gain, in shares priced near 1.25: a little under 4,000.
    expect((await charged()) - afterDonation).to.be.greaterThan(stable(3_900n))
  })
})
