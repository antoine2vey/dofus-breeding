import { describe, expect, it } from 'vitest'
import { hasImm32, pickIdleReset, storedOffsets } from '../packages/live/src/keepalive.js'

const T = [0x50, 0x58, 0x60]
const store = (off: number) => [0x48, 0x89, 0x5f, off] // mov [rdi+off],rbx
const imm = (v: number) => [0xb9, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff] // mov ecx,imm32
const code = (...parts: number[][]) => Uint8Array.from(parts.flat())
const DELAYS = [imm(1_800_000), imm(1_200_000)]

describe('storedOffsets / hasImm32', () => {
  it('sees field stores, not loads or stack stores', () => {
    const c = code(
      store(0x50),
      [0x48, 0x8b, 0x4f, 0x58],
      [0x48, 0x89, 0x74, 0x24, 0x60],
      store(0x58)
    )
    expect([...storedOffsets(c, T)].sort()).toEqual([0x50, 0x58])
  })
  it('sees disp32 stores and imm32 constants', () => {
    expect(storedOffsets(code([0x4c, 0x89, 0x87, 0x60, 0, 0, 0]), T).has(0x60)).toBe(true)
    expect(hasImm32(code(imm(1_200_000)), 1_200_000)).toBe(true)
    expect(hasImm32(code(imm(1_200_001)), 1_200_000)).toBe(false)
  })
})

describe('pickIdleReset', () => {
  const setup = {
    name: 'jzr',
    params: [],
    code: code(store(0x50), store(0x58), store(0x60), ...DELAYS)
  }
  const reset = { name: 'sum', params: [], code: code(store(0x50), store(0x58), ...DELAYS) }
  const lookalike = { name: 'kla', params: [], code: code(store(0x50), store(0x58), imm(500)) }
  const trap = { name: 'Reset', params: [], code: code(store(0x50), store(0x58), ...DELAYS) }
  const withArg = {
    name: 'sui',
    params: ['System.Boolean'],
    code: code(store(0x50), store(0x58), ...DELAYS)
  }

  it('finds the one parameterless 2-timer method with the setup delays', () => {
    expect(pickIdleReset([setup, reset, lookalike, trap, withArg], T)).toEqual({
      setup: 'jzr',
      reset: 'sum',
      resets: [0x50, 0x58]
    })
  })
  it('fails closed on ambiguity or absence', () => {
    expect(pickIdleReset([setup, reset, { ...reset, name: 'sum2' }], T)).toHaveProperty('error')
    expect(pickIdleReset([setup, lookalike], T)).toHaveProperty('error')
    expect(pickIdleReset([reset], T)).toHaveProperty('error') // no setup to vouch for it
  })
})
