/**
 * Hashlock second audit Q-03 — an admin and a signer could be the same address
 *
 * Only `operatorAdmin != riskAdmin` and `strategySigner != riskSigner` were
 * enforced. The risk admin could point `riskSigner` at the operator admin, or an
 * admin role could move to a signer's address: one key then holds a signer and the
 * power to rotate the other, which is both signatures an order or attestation needs.
 *
 * Remediation: no signer may be an admin, at deploy and on every rotation or handover.
 */
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { expect } from 'chai'

import { DAY, defaultInit, deployOperatorVault } from '../fixtures/operatorVault.fixture'

describe('Hashlock 2nd audit Q-03 — admins and signers stay distinct addresses', function () {
  it('rejects a deploy where a signer is also an admin', async function () {
    const ctx = await deployOperatorVault()
    const base = defaultInit(ctx)
    base.settlementAsset = await ctx.settlement.getAddress()
    base.corridorAsset = await ctx.corridor.getAddress()
    const overlaps = [
      { strategySigner: base.operatorAdmin },
      { strategySigner: base.riskAdmin },
      { riskSigner: base.operatorAdmin },
      { riskSigner: base.riskAdmin },
    ]
    for (const overlap of overlaps) {
      await expect(
        ctx.factory.connect(ctx.operatorAdmin).deployVault({ ...base, ...overlap })
      ).to.be.revertedWithCustomError(ctx.vault, 'InvalidParams')
    }
  })

  it('rejects a signer rotation onto an admin', async function () {
    const { vault, operatorAdmin, riskAdmin, other } = await deployOperatorVault()
    for (const admin of [operatorAdmin, riskAdmin]) {
      await expect(
        vault.connect(operatorAdmin).setStrategySigner(admin.address)
      ).to.be.revertedWithCustomError(vault, 'InvalidParams')
      await expect(vault.connect(riskAdmin).proposeRiskSigner(admin.address)).to.be.revertedWithCustomError(
        vault,
        'InvalidParams'
      )
    }

    // A pending signer that takes an admin role before its delay runs out cannot activate.
    await vault.connect(riskAdmin).proposeRiskSigner(other.address)
    await vault.connect(operatorAdmin).transferOperatorAdmin(other.address)
    await vault.connect(other).acceptOperatorAdmin()
    await time.increase(DAY)
    await expect(vault.acceptRiskSigner()).to.be.revertedWithCustomError(vault, 'InvalidParams')
  })

  it('rejects an admin handover to a signer', async function () {
    const { vault, operatorAdmin, riskAdmin, strategy, risk, other } = await deployOperatorVault()
    for (const signer of [strategy, risk]) {
      await expect(
        vault.connect(operatorAdmin).transferOperatorAdmin(signer.address)
      ).to.be.revertedWithCustomError(vault, 'InvalidParams')
      await expect(vault.connect(riskAdmin).transferRiskAdmin(signer.address)).to.be.revertedWithCustomError(
        vault,
        'InvalidParams'
      )
    }

    // A proposed admin that becomes a signer before accepting cannot take the role.
    await vault.connect(riskAdmin).transferRiskAdmin(other.address)
    await vault.connect(operatorAdmin).setStrategySigner(other.address)
    await expect(vault.connect(other).acceptRiskAdmin()).to.be.revertedWithCustomError(vault, 'InvalidParams')
  })
})
