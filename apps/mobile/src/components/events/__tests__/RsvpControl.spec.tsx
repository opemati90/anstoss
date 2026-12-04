import React from 'react'
import { fireEvent, render } from '@testing-library/react-native'

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))
jest.mock('../../../utils/haptics', () => ({ Haptics: { select: jest.fn() } }))
jest.mock('../UnavailableReasonSheet', () => {
  const { Pressable, Text } = require('react-native')
  return {
    UnavailableReasonSheet: ({ visible, onSubmit }: { visible: boolean; onSubmit: (d: unknown) => void }) =>
      visible ? (
        <Pressable testID="reason-sheet" onPress={() => onSubmit({ reason: 'ILLNESS' })}>
          <Text>sheet</Text>
        </Pressable>
      ) : null,
  }
})

import { RsvpControl } from '../RsvpControl'

describe('RsvpControl', () => {
  it('shows three symbols and no words, with the words as each answer’s name', () => {
    const screen = render(<RsvpControl value={null} onChange={jest.fn()} testID="rsvp" />)

    expect(screen.queryByText('eventFlow.rsvp.yes')).toBeNull()
    expect(screen.queryByText('eventFlow.rsvp.maybe')).toBeNull()
    expect(screen.queryByText('eventFlow.rsvp.no')).toBeNull()
    for (const answer of ['yes', 'maybe', 'no']) {
      expect(screen.getByLabelText(`eventFlow.rsvp.${answer}`)).toBeTruthy()
    }
  })

  it('answers yes and maybe on one tap', () => {
    const onChange = jest.fn()
    const screen = render(<RsvpControl value={null} onChange={onChange} testID="rsvp" />)

    fireEvent.press(screen.getByTestId('rsvp-YES'))
    fireEvent.press(screen.getByTestId('rsvp-MAYBE'))

    expect(onChange.mock.calls).toEqual([['YES'], ['MAYBE']])
  })

  it('asks for the reason before recording a no', () => {
    const onChange = jest.fn()
    const screen = render(<RsvpControl value="YES" onChange={onChange} testID="rsvp" />)

    fireEvent.press(screen.getByTestId('rsvp-NO'))
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.press(screen.getByTestId('reason-sheet'))
    expect(onChange).toHaveBeenCalledWith('NO', { reason: 'ILLNESS' })
  })

  it('records a no straight away when the reason is not asked', () => {
    const onChange = jest.fn()
    const screen = render(<RsvpControl value={null} onChange={onChange} askReason={false} testID="rsvp" />)

    fireEvent.press(screen.getByTestId('rsvp-NO'))
    expect(onChange).toHaveBeenCalledWith('NO')
  })

  it('marks the chosen answer as selected and names the person it is for', () => {
    const screen = render(
      <RsvpControl value="MAYBE" onChange={jest.fn()} subjectName="Mia" testID="rsvp" />,
    )

    expect(screen.getByLabelText('Mia: eventFlow.rsvp.maybe').props.accessibilityState).toMatchObject({
      selected: true,
    })
    expect(screen.getByLabelText('Mia: eventFlow.rsvp.yes').props.accessibilityState).toMatchObject({
      selected: false,
    })
  })

  it('ignores taps while disabled', () => {
    const onChange = jest.fn()
    const screen = render(<RsvpControl value={null} onChange={onChange} disabled testID="rsvp" />)

    fireEvent.press(screen.getByTestId('rsvp-YES'))
    expect(onChange).not.toHaveBeenCalled()
  })
})
