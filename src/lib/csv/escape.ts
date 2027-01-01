// A spreadsheet runs a cell that starts like a formula, even when it is
// quoted, and some of what we export (a contact's WhatsApp profile name)
// is chosen by a stranger.

// =, @, tab and CR always; white space in front of a formula sign too.
const ALWAYS_UNSAFE = /^(?:[=@\t\r]|\s+[=+\-@])/
// A sign followed only by what a number or a phone number is made of.
const PLAIN_NUMBER = /^[+-](?=.*\d)[\d ().-]*$/

/** One CSV field: defused against formulas, then quoted (RFC 4180). */
export function escapeCsvCell(value: string): string {
  const unsafe =
    ALWAYS_UNSAFE.test(value) ||
    (/^[+-]/.test(value) && !PLAIN_NUMBER.test(value))
  return `"${(unsafe ? `'${value}` : value).replace(/"/g, '""')}"`
}
