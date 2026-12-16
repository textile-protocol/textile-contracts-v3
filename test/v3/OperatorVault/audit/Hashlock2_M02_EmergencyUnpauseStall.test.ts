/**
 * Hashlock second audit M-02 — the guardian could stall the emergency in-kind exit
 *
 * Past `emergencyExitTimeout` a closed redemption epoch settles only through
 * `settleRedeemEmergencyInKind`, which pauses on its first call and settles on a
 * later one. The guardian, or one the operator admin installs, could unpause in
 * between: the next call paused again and returned, the shares still in escrow.
 *
 * Remediation: the exit records its epoch, and `unpause` reverts until that epoch settles.
 */
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { expect } from 'chai'
import { network } from 'hardhat'

import { deployOperatorVault, usdt } from '../fixtures/operatorVault.fixture'
import { closeRedeem, seedShares } from '../helpers/vaultLifecycle'

async function closedRedeem() {
  const ctx = await deployOperatorVault()
  await seedShares(ctx, ctx.lp1, usdt(10_000n))
  await ctx.vault.connect(ctx.lp1).requestRedeem(usdt(4_000n), ctx.lp1.address, ctx.lp1.address)
  return { ctx, epochId: await closeRedeem(ctx) }
}

describe('Hashlock 2nd audit M-02 — the emergency exit cannot be stalled by unpausing', function () {
  it('holds the pause from the first exit call until the epoch settles', async function () {
    const { ctx, epochId } = await closedRedeem()
    const { vault, guardian, operatorAdmin, lp1, lp2, other } = ctx
    await time.increase(await vault.emergencyExitTimeout())

    await expect(vault.connect(other).settleRedeemEmergencyInKind(epochId))
      .to.emit(vault, 'Paused')
      .and.not.to.emit(vault, 'RedeemEpochSettled')
    await expect(vault.connect(guardian).unpause()).to.be.revertedWithCustomError(vault, 'PauseRequired')
    // Nor can the operator admin route around it with a guardian of its own.
    await vault.connect(operatorAdmin).setGuardian(lp2.address)
    await expect(vault.connect(lp2).unpause()).to.be.revertedWithCustomError(vault, 'PauseRequired')

    await expect(vault.connect(other).settleRedeemEmergencyInKind(epochId))
      .to.emit(vault, 'RedeemEpochSettled')
      .withArgs(epochId, usdt(4_000n), usdt(4_000n), 0n)
    await vault.connect(lp1).claim(epochId, lp1.address, lp1.address)

    // Settled, the epoch no longer needs the pause.
    await expect(vault.connect(lp2).unpause()).to.emit(vault, 'Unpaused')
  })

  it('holds a pause the guardian set in the same block as the first exit call', async function () {
    const { ctx, epochId } = await closedRedeem()
    const { vault, guardian, other } = ctx
    await time.increase(await vault.emergencyExitTimeout())

    await network.provider.send('evm_setAutomine', [false])
    try {
      await vault.connect(guardian).pause()
      const exit = await vault.connect(other).settleRedeemEmergencyInKind(epochId, { gasLimit: 5_000_000 })
      await network.provider.send('evm_mine')
      await expect(exit).to.not.emit(vault, 'RedeemEpochSettled')
    } finally {
      await network.provider.send('evm_setAutomine', [true])
    }
    await expect(vault.connect(guardian).unpause()).to.be.revertedWithCustomError(vault, 'PauseRequired')
    await expect(vault.connect(other).settleRedeemEmergencyInKind(epochId)).to.emit(vault, 'RedeemEpochSettled')
  })

  it('leaves the guardian free to unpause while no exit has been called', async function () {
    const { ctx, epochId } = await closedRedeem()
    const { vault, guardian, other } = ctx
    await vault.connect(guardian).pause()
    await expect(vault.connect(other).settleRedeemEmergencyInKind(epochId)).to.be.revertedWithCustomError(
      vault,
      'TimeoutNotReached'
    )
    await expect(vault.connect(guardian).unpause()).to.emit(vault, 'Unpaused')
  })
})
