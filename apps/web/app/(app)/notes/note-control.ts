/**
 * The size of the controls around a note: the notebook select, Preview, the note's "..." menu, Move,
 * New note and the sidebar button. One height each, so the row reads as one: 40px with a mouse, and
 * 44px below the md breakpoint or with a coarse pointer, the same two conditions the Notes text size
 * uses (TOUCH_FIELD_TEXT in page.tsx). Not `touch-target`: that shared utility is 44px at every
 * width and Calendar and Contacts rely on it.
 */

/** For a button: a minimum height and width, with its icon or label centered. */
export const NOTE_CONTROL = 'flex min-h-10 min-w-10 items-center justify-center max-md:min-h-[44px] max-md:min-w-[44px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]'

/** For the notebook select: a fixed height, since a select draws its own text. */
export const NOTE_CONTROL_HEIGHT = 'h-10 max-md:h-[44px] [@media(pointer:coarse)]:h-[44px]'
