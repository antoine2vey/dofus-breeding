import { colorsOf, SPECIES_LIST } from '@dd/core'
import { colourIdToName, nameToColourId } from '@dd/protocol'
import { describe, expect, it } from 'vitest'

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
