import fs from 'node:fs'
import path from 'node:path'
import { colorsOf, SPECIES_LIST } from '@dd/core'
import {
  classify,
  colourIdToName,
  createFrameReader,
  decode,
  decodeFocusRequest,
  decodeMountDetailsRequest,
  decodeMoveToken,
  decodeRenameRequest,
  enclosRoster,
  focusToggle,
  frame,
  maskToPositions,
  mountDetails,
  mountMove,
  mountMoveIn,
  mountMoveOut,
  mountRename,
  nameToColourId,
  positionsToMask,
  readFields,
  shapeOf,
  unwrap,
  wrapAny
} from '@dd/protocol'
import { describe, expect, it } from 'vitest'

const fixture = (name: string): Buffer =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'live', name))

const body = (name: string) => fixture(name)

describe('frames', () => {
  it('reassembles the same frames byte-by-byte as in one chunk', () => {
    const stream = fixture('s2c-stream.frame')
    const whole: Buffer[] = []
    createFrameReader((f) => whole.push(f)).push(stream)
    const drip: Buffer[] = []
    const reader = createFrameReader((f) => drip.push(f))
    for (const b of stream) reader.push(Buffer.from([b]))
    expect(whole.length).toBe(8)
    expect(drip.map((f) => f.toString('hex'))).toEqual(whole.map((f) => f.toString('hex')))
  })

  it('needs a reset after a desynchronised stream', () => {
    const good = frame(Buffer.from('hello'))
    const out: Buffer[] = []
    const reader = createFrameReader((f) => out.push(f))
    reader.push(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), good]))
    expect(out).toHaveLength(0)
    reader.reset()
    reader.push(good)
    expect(out.map((f) => f.toString())).toEqual(['hello'])
  })

  it('keeps a partial frame pending until it is complete', () => {
    const f = frame(Buffer.from('partial'))
    const out: Buffer[] = []
    const reader = createFrameReader((x) => out.push(x))
    reader.push(f.subarray(0, 4))
    expect(out).toHaveLength(0)
    reader.push(f.subarray(4))
    expect(out.map((x) => x.toString())).toEqual(['partial'])
  })
})

describe('envelope', () => {
  it('round-trips a wrapped C→S Any', () => {
    const env = unwrap(wrapAny('hti', Buffer.from([0x0a, 0x00])))
    expect(env?.type).toBe('hti')
    expect(env?.env).toBe(2)
    expect(env?.seq).toBe(-1n)
    expect(env?.body.toString('hex')).toBe('0a00')
  })

  it('carries a sequence number and the given channel', () => {
    const env = unwrap(wrapAny('hrk', Buffer.from([0x10]), 3, 95n))
    expect(env?.seq).toBe(95n)
    expect(env?.env).toBe(3)
  })

  it('reads the obfuscated types and channels straight out of the capture', () => {
    const types = new Set<string>()
    const channels = new Set<number | null>()
    createFrameReader((f) => {
      const env = unwrap(f)
      if (!env?.type || env.type === '?') return
      types.add(env.type)
      channels.add(env.env)
    }).push(fixture('s2c-stream.frame'))
    expect([...types].sort()).toContain('hti')
    expect([...types].sort()).toContain('hsp')
    // Channel is per message class, NOT per direction (1 = lists, 3 = enclos ticks, 2 = C→S).
    expect([...channels].sort()).toEqual([1, 2, 3])
  })

  it('reports a non-Any frame as type "?" instead of failing', () => {
    const env = unwrap(Buffer.from([0x0a, 0x02, 0x08, 0x01]))
    expect(env?.type).toBe('?')
  })
})

describe('fingerprints', () => {
  it.each([
    ['s2c-herd-snapshot.body', 'herd-snapshot'],
    ['s2c-enclos-tick.body', 'mount-tick'],
    ['s2c-enclos-fuel.body', 'enclos-fuel'],
    ['s2c-enclos-set.body', 'enclos-set'],
    ['s2c-mount-moved.body', 'mount-moved']
  ])('classifies %s as %s without looking at the type name', (file, kind) => {
    expect(classify(body(file))).toBe(kind)
  })

  it('returns null on junk and on an empty body', () => {
    expect(classify(Buffer.from('not protobuf at all'))).toBeNull()
    expect(classify(Buffer.alloc(0))).toBeNull()
  })

  it('reports the shape for the protocol-changed mails', () => {
    expect(shapeOf(body('s2c-mount-moved.body'))).toBe('1:2')
  })
})

describe('herd snapshot', () => {
  const event = decode(body('s2c-herd-snapshot.body'))

  it('decodes the whole list plus the enclos occupancy array', () => {
    if (event?.kind !== 'herd-snapshot') throw new Error('not a snapshot')
    expect(event.mounts).toHaveLength(68)
    expect(event.enclos).toEqual([
      { index: 1, count: 0 },
      { index: 2, count: 0 },
      { index: 3, count: 0 },
      { index: 4, count: 0 }
    ])
  })

  it('reads the known mount faithfully', () => {
    if (event?.kind !== 'herd-snapshot') throw new Error('not a snapshot')
    const m = event.mounts.find((x) => x.uuid.startsWith('f7723e48'))
    expect(m).toBeDefined()
    expect(m?.name).toBe('ad-m-a-a')
    expect(m?.sex).toBe('M')
    expect(m?.colourId).toBe(33)
    expect(colourIdToName('dragodinde', m?.colourId)).toBe('Amande et Dorée')
    expect(m?.parentColourIds).toEqual([20, 20])
    expect(m?.statusFlag).toBe(false)
    expect(m?.gauges.map((g) => g.kind)).toEqual([2, 1, 0])
  })

  it('keeps every gauge and effect, including the empty-gauge shorthand', () => {
    if (event?.kind !== 'herd-snapshot') throw new Error('not a snapshot')
    const full = event.mounts.find((x) => x.uuid.startsWith('4df20bf8'))
    expect(full?.gauges).toEqual([
      { kind: 2, value: 20000 },
      { kind: 1, value: 20000 },
      { kind: 0, value: 20000 }
    ])
    expect(full?.statusFlag).toBe(true)
    expect(full?.effects.some((e) => e.id === 125)).toBe(true)
  })

  it('treats a missing parents field as a captured mount', () => {
    if (event?.kind !== 'herd-snapshot') throw new Error('not a snapshot')
    const parentless = event.mounts.filter((m) => m.parentColourIds === undefined)
    expect(parentless).toHaveLength(3)
    expect(parentless.map((m) => m.name).sort()).toEqual(['d-f', 'd-f', 'r-f'])
  })

  it('never confuses a protobuf-looking name with a message', () => {
    if (event?.kind !== 'herd-snapshot') throw new Error('not a snapshot')
    expect(event.mounts.every((m) => m.name.length > 0)).toBe(true)
    expect(event.mounts.some((m) => /^[\x20-\x7e]+$/.test(m.name))).toBe(true)
  })
})

describe('enclos tick and fuel', () => {
  it('decodes the ticked mount, the six bars in wire order and the checked mask', () => {
    const event = decode(body('s2c-enclos-tick.body'))
    if (event?.kind !== 'mount-tick') throw new Error('not a tick')
    expect(event.mount.uuid.startsWith('f7723e48')).toBe(true)
    expect(event.bars.map((b) => b.kind)).toEqual([5, 3, 0, 1, 2, 4])
    expect(event.bars.map((b) => b.position)).toEqual([0, 1, 2, 3, 4, 5])
    expect(event.checked).toEqual([0, 2])
    expect(event.bars.map((b) => b.value)).toEqual([81700, 90000, 86440, 82830, 90000, 90000])
  })

  it('decodes fuel alone and the mask points at array positions, not kinds', () => {
    const event = decode(body('s2c-enclos-fuel.body'))
    if (event?.kind !== 'enclos-fuel') throw new Error('not fuel')
    expect(event.bars).toHaveLength(6)
    expect(event.checked).toEqual([0, 2])
    expect(event.bars[event.checked[0]!]?.kind).toBe(5)
    expect(event.bars[event.checked[1]!]?.kind).toBe(0)
  })
})

describe('enclos flags and moves', () => {
  it('decodes which enclos are enabled', () => {
    const event = decode(body('s2c-enclos-set.body'))
    if (event?.kind !== 'enclos-set') throw new Error('not enclos set')
    expect(event.enclos).toEqual([
      { index: 1, enabled: true },
      { index: 2, enabled: true },
      { index: 3, enabled: true },
      { index: 4, enabled: true },
      { index: 5, enabled: false },
      { index: 6, enabled: false }
    ])
  })

  it('decodes a move to the étable (destination 0)', () => {
    const event = decode(body('s2c-mount-moved.body'))
    if (event?.kind !== 'mount-moved') throw new Error('not a move')
    expect(event.uuid.startsWith('5cc3c4f6')).toBe(true)
    expect(event.destination).toBe(0)
  })
})

describe('mask helpers', () => {
  it('round-trips positions through the bitfield', () => {
    for (const positions of [[], [0], [0, 2], [5], [1, 4, 9]]) {
      expect(maskToPositions(positionsToMask(positions))).toEqual(positions)
    }
    expect(positionsToMask([0, 2], 2).toString('hex')).toBe('0500')
  })
})

describe('colours', () => {
  it('maps the verified ids round-trip and refuses unknown ids', () => {
    expect(nameToColourId('dragodinde', 'Orchidée et Pourpre')).toBe(76)
    expect(colourIdToName('dragodinde', 999)).toBeUndefined()
    expect(colourIdToName('muldo', 33)).toBeUndefined()
  })

  it('names every colour of every species with exactly one id (from the client data)', () => {
    for (const species of SPECIES_LIST) {
      for (const c of colorsOf(species)) {
        const id = nameToColourId(species, c.name)
        expect(id, `${species} ${c.name}`).toBeDefined()
        expect(colourIdToName(species, id)).toBe(c.name)
      }
    }
    expect(colourIdToName('volkorne', 176)).toBe('Indigo')
    expect(colourIdToName('muldo', 307)).toBe('Ambre et Roux')
  })
})

describe('wire', () => {
  it('rejects truncated len-delimited fields', () => {
    expect(readFields(Buffer.from([0x0a, 0x05, 0x01]))).toBeNull()
  })
})

describe('encoders (byte-exact against the capture)', () => {
  const uuid = '5cc3c4f6-657a-41f0-8114-0b11fc453394'

  it('rebuilds the captured rename request', () => {
    expect(mountRename({ uuid, name: 'a-f' }).toString('hex')).toBe(
      body('c2s-mount-rename.body').toString('hex')
    )
  })

  it('rebuilds the captured focus check and uncheck bodies identically', () => {
    const captured = body('c2s-focus-check.body')
    expect(focusToggle(2).toString('hex')).toBe(captured.toString('hex'))
    expect(focusToggle(2).toString('hex')).toBe(body('c2s-focus-uncheck.body').toString('hex'))
  })

  it('rebuilds the captured details request, enclos variant and all', () => {
    expect(mountDetails(uuid).toString('hex')).toBe(body('c2s-mount-details.body').toString('hex'))
    expect(mountDetails(uuid, true).toString('hex')).toBe(
      `0801${body('c2s-mount-details.body').toString('hex')}`
    )
  })

  it('rebuilds the captured enclos roster request', () => {
    expect(enclosRoster(3).toString('hex')).toBe(body('c2s-enclos-roster.body').toString('hex'))
  })

  it('decodes what it encodes', () => {
    expect(decodeFocusRequest(focusToggle(4))).toBe(4)
    expect(decodeRenameRequest(mountRename({ uuid, name: 'ad-f-q-q' }))).toEqual({
      uuid,
      name: 'ad-f-q-q'
    })
    expect(decodeMountDetailsRequest(mountDetails(uuid, true))).toEqual({ uuid, fromEnclos: true })
  })
})

describe('move requests carry an opaque token', () => {
  it('round-trips the captured 96-byte token through the decimal field', () => {
    for (const f of ['c2s-mount-move-in.body', 'c2s-mount-move-out.body']) {
      const captured = body(f)
      const token = decodeMoveToken(captured)!
      expect(token).toHaveLength(96)
      expect(mountMove(token).toString('hex')).toBe(captured.toString('hex'))
    }
  })

  it('gives different tokens for the two directions of the same mount', () => {
    expect(decodeMoveToken(body('c2s-mount-move-in.body'))!.toString('hex')).not.toBe(
      decodeMoveToken(body('c2s-mount-move-out.body'))!.toString('hex')
    )
  })
})

describe('mount moves (the real message is the details one)', () => {
  const uuid = '5bfdea39-38cf-4ab3-a6f8-45d780c921b8'

  it('moves into the open enclos with the plain body', () => {
    expect(mountMoveIn(uuid).toString('hex')).toBe(
      body('c2s-mount-move-in.body').toString('hex').slice(0, 0) +
        '1224' +
        Buffer.from(uuid).toString('hex')
    )
  })

  it('moves back to the étable with field 1 = 1', () => {
    expect(mountMoveOut(uuid).toString('hex')).toBe('0801' + mountMoveIn(uuid).toString('hex'))
  })

  it('matches the captured bodies byte for byte', () => {
    const plain = body('c2s-mount-details.body')
    const fromEnclos = body('c2s-mount-details-enclos.body')
    expect(mountMoveIn(decodeMountDetailsRequest(plain)!.uuid).toString('hex')).toBe(
      plain.toString('hex')
    )
    expect(mountMoveOut(decodeMountDetailsRequest(fromEnclos)!.uuid).toString('hex')).toBe(
      fromEnclos.toString('hex')
    )
  })
})
