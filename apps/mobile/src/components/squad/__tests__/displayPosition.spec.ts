import { displayPosition } from '../squadModel'

describe('displayPosition', () => {
  it('keeps German abbreviations for German readers', () => {
    expect(displayPosition('TW', 'de')).toBe('TW')
    expect(displayPosition('IV/RV', 'de')).toBe('IV/RV')
  })

  it('shows the international codes in every other language', () => {
    expect(displayPosition('TW', 'en')).toBe('GK')
    expect(displayPosition('IV', 'fr')).toBe('CB')
    expect(displayPosition('rv', 'tr')).toBe('RB')
    expect(displayPosition('IV/RV', 'en')).toBe('CB/RB')
    expect(displayPosition('ZM, OM', 'pt')).toBe('CM, CAM')
  })

  it('leaves anything else the coach typed untouched', () => {
    expect(displayPosition('Sechser', 'en')).toBe('Sechser')
    expect(displayPosition('IV/Kapitän', 'en')).toBe('IV/Kapitän')
    expect(displayPosition('', 'en')).toBe('')
    expect(displayPosition(null, 'en')).toBe('')
  })
})
