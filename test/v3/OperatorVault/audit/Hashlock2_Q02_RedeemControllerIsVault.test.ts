/**
 * Hashlock second audit Q-02 — a redemption could name the vault as its controller
 *
 * Only the controller, or an operator it approved, may claim. The vault never
 * calls `setOperator`, so nothing could claim a redemption queued for the vault
 * itself: its shares were burned at settlement and the payout stayed reserved.
 * `_requestDeposit` already refused the vault as controller; `requestRedeem` did not.
 *
 * Remediation: `VaultPolicy.validateRedeemRequest` rejects it.
 */
import { expect } from 'chai'

import { deployOperatorVault, usdt } from '../fixtures/operatorVault.fixture'
import { closeAndSettleRedeem, seedShares } from '../helpers/vaultLifecycle'

describe('Hashlock 2nd audit Q-02 — a redemption cannot name the vault as controller', function () {
  it('refuses the vault and still takes any other controller', async function () {
    const ctx = await deployOperatorVault()
    const { vault, settlement, lp1, lp2 } = ctx
    await seedShares(ctx, lp1, usdt(1_000n))

    await expect(
      vault.connect(lp1).requestRedeem(usdt(500n), vault.target, lp1.address)
    ).to.be.revertedWithCustomError(vault, 'InvalidParams')
    expect(await vault.balanceOf(lp1.address)).to.equal(usdt(1_000n))

    await vault.connect(lp1).requestRedeem(usdt(500n), lp2.address, lp1.address)
    const epochId = await closeAndSettleRedeem(ctx)
    const before = await settlement.balanceOf(lp2.address)
    await vault.connect(lp2).claim(epochId, lp2.address, lp2.address)
    expect((await settlement.balanceOf(lp2.address)) - before).to.equal(usdt(500n))
    expect(await vault.reservedSettlement()).to.equal(0n)
  })
})
