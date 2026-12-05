import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { REFERENCE_CHECKSUM, referenceWorkload } from '../reference.mjs'

describe('host-speed reference', () => {
  test('the workload is deterministic and unchanged (else re-measure referenceMs)', () => {
    assert.equal(referenceWorkload(), REFERENCE_CHECKSUM)
    assert.equal(referenceWorkload(), REFERENCE_CHECKSUM)
  })
})
