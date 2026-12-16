import { aggregateReactions } from './chat.gateway'

describe('aggregateReactions (history must show reactions given before the chat was opened)', () => {
  it('groups by emoji with who and how many', () => {
    expect(
      aggregateReactions([
        { emoji: '👍', userId: 'a' },
        { emoji: '👍', userId: 'b' },
        { emoji: '❤️', userId: 'a' },
      ]),
    ).toEqual([
      { emoji: '👍', userIds: ['a', 'b'], count: 2 },
      { emoji: '❤️', userIds: ['a'], count: 1 },
    ])
  })
  it('does not double count the same person', () => {
    expect(aggregateReactions([{ emoji: '👍', userId: 'a' }, { emoji: '👍', userId: 'a' }])).toEqual([
      { emoji: '👍', userIds: ['a'], count: 1 },
    ])
  })
  it('gives an empty list when there are none or the field is missing', () => {
    expect(aggregateReactions([])).toEqual([])
    expect(aggregateReactions(undefined)).toEqual([])
  })
})
