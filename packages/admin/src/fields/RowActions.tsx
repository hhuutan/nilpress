import { t } from '../lib/i18n'
import { Button, Icon } from '../ui'

/** Move up, move down and remove buttons for a row of an ordered list. */
export function RowActions(props: {
  /** What the row is (its text, title or file name), so each button says which row it acts on. */
  name: string
  index: number
  count: number
  disabled: boolean
  onMove: (by: number) => void
  onRemove: () => void
}) {
  return (
    <>
      <Button
        variant="ghost"
        icon
        aria-label={t('list.move_up_named', { name: props.name })}
        disabled={props.disabled || props.index === 0}
        onClick={() => props.onMove(-1)}
      >
        <Icon name="arrow-up" />
      </Button>
      <Button
        variant="ghost"
        icon
        aria-label={t('list.move_down_named', { name: props.name })}
        disabled={props.disabled || props.index === props.count - 1}
        onClick={() => props.onMove(1)}
      >
        <Icon name="arrow-down" />
      </Button>
      <Button
        variant="ghost"
        icon
        aria-label={t('list.remove_row', { name: props.name })}
        disabled={props.disabled}
        onClick={props.onRemove}
      >
        <Icon name="trash" />
      </Button>
    </>
  )
}
