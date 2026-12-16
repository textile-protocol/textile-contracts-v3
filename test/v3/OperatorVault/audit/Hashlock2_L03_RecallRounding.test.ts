/**
 * Hashlock second audit L-03 — a recall can shave a unit off free settlement
 *
 * `prepareSettlement` is open to anyone and recalls the amount the caller picks.
 * Aave rounds the scaled burn and the balance read half up, so some amounts lower
 * the adapter position by one unit more than they pay out. An attestation signed
 * at the live `freeSettlement` then reverts `InconsistentNav`.
 *
 * No contract change. The rounding is Aave's, `allocateIdle` has it too, and a
 * recall that reverted on it would fail honest fills. The signers attest the
 * settlement floor with a margin instead, as the report recommends first.
 */
import { expect } from 'chai'

import {
  PRICE_1,
  RAY,
  accrueAaveInterest,
  deployOperatorVault,
  usdt,
} from '../fixtures/operatorVault.fixture'
import { closeDeposit, seedShares } from '../helpers/vaultLifecycle'
import { attestationSignatures, freshAttestation } from '../helpers/vaultSignatures'

/** A closed deposit epoch attested at the live floors, then a stranger's 3-unit recall. */
async function recallAfterAttesting() {
  const ctx = await deployOperatorVault({ enableYield: true, minLiquidSettlement: usdt(1_000n) })
  const { vault, lp1, lp2, other } = ctx
  // A position and index at which burning 3 units takes 4 off the aToken balance.
  await seedShares(ctx, lp1, usdt(10_000n) + 7n)
  await vault.allocateIdle()
  await accrueAaveInterest(ctx, (RAY * 11n) / 10n)

  await vault.connect(lp2).requestDeposit(usdt(500n), lp2.address, lp2.address)
  const epochId = await closeDeposit(ctx)
  const attestation = await freshAttestation(vault, epochId, PRICE_1)

  await vault.connect(other).prepareSettlement((await vault.liquidSettlement()) + 3n)
  expect(await vault.freeSettlement()).to.equal(attestation.freeSettlement - 1n)
  return { ctx, epochId, attestation }
}

describe('Hashlock 2nd audit L-03 — attested floors need a margin for adapter rounding', function () {
  it('lets any caller void an attestation signed at the live settlement floor', async function () {
    const { ctx, epochId, attestation } = await recallAfterAttesting()
    await expect(
      ctx.vault.processDepositEpoch(epochId, attestation, ...(await attestationSignatures(ctx, attestation)))
    ).to.be.revertedWithCustomError(ctx.vault, 'InconsistentNav')
  })

  it('leaves an attestation signed one unit under the live floor unaffected', async function () {
    const { ctx, epochId, attestation } = await recallAfterAttesting()
    const withMargin = { ...attestation, freeSettlement: attestation.freeSettlement - 1n }
    await expect(
      ctx.vault.processDepositEpoch(epochId, withMargin, ...(await attestationSignatures(ctx, withMargin)))
    ).to.emit(ctx.vault, 'DepositEpochProcessed')
  })
})
