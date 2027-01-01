// A spreadsheet runs a cell that starts like a formula, even when it is
// quoted, and some of what we export (a contact's WhatsApp profile name)
// is chosen by a stranger.

// The full-width forms count too: some locales run them.
// =, @, tab and CR always; white space in front of a formula sign too.
const ALWAYS_UNSAFE = /^(?:[=@＝＠\t\r]|\s+[=+\-@＝＋－＠])/
const SIGN = /^[+\-＋－]/
// A sign followed only by what a number or a phone number is made of.
const PLAIN_NUMBER = /^[+\-＋－](?=.*\d)[\d ().-]*$/
// Excel in a semicolon locale, or a paste, starts a new cell at these.
// Captures what that new cell would begin with.
const CELL_BREAK = /(?:\r\n|[;\t\r\n])(?=\s*([=+\-@＝＋－＠][^;\t\r\n]*))/g

/** One CSV field: defused against formulas, then quoted (RFC 4180). */
export function escapeCsvCell(value: string): string {
  const unsafe =
    ALWAYS_UNSAFE.test(value) ||
    (SIGN.test(value) && !PLAIN_NUMBER.test(value))
  const safe = value.replace(CELL_BREAK, (brk, next: string) =>
    PLAIN_NUMBER.test(next) ? brk : `${brk}'`,
  )
  return `"${(unsafe ? `'${safe}` : safe).replace(/"/g, '""')}"`
}
