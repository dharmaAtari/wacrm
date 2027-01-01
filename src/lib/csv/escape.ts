// A spreadsheet runs a cell that starts like a formula, even when it is
// quoted, and some of what we export (a contact's WhatsApp profile name)
// is chosen by a stranger.

// The full-width forms count too: some locales run them.
// =, @, tab and CR always; white space in front of a formula sign too.
const ALWAYS_UNSAFE = /^(?:[=@＝＠\t\r]|\s+[=+\-@＝＋－＠])/
const SIGN = /^[+\-＋－]/
// A sign followed only by what a number or a phone number is made of.
const PLAIN_NUMBER = /^[+\-＋－](?=.*\d)[\d ().-]*$/
// Excel in a semicolon locale, or a paste, starts a new cell at these. The
// group keeps them in the result of split().
const CELL_BREAK = /(\r\n|[;\t\r\n])/
// What may stand between a cell break and the sign that still starts a formula.
const SKIPPED = /^[\s"]+/
const FORMULA_START = /^[=+\-@＝＋－＠]/
// A number in a later cell also has to end like one: "-1-" is a formula.
const NUMBER_END = /[\d)] *$/

// Puts ' after every cell break that leads to a formula. One pass from the
// end, so a long run of blank cells costs no more than any other text.
function defuseCellBreaks(value: string): string {
  // Text at even places, breaks at odd ones.
  const parts = value.split(CELL_BREAK)
  let formula = false
  for (let i = parts.length - 1; i >= 2; i -= 2) {
    const rest = parts[i].replace(SKIPPED, '')
    // A blank cell keeps the verdict of what follows it.
    if (rest) {
      const number = PLAIN_NUMBER.test(rest) && NUMBER_END.test(rest)
      formula = FORMULA_START.test(rest) && !number
    }
    if (formula) parts[i - 1] += "'"
  }
  return parts.join('')
}

/** One CSV field: defused against formulas, then quoted (RFC 4180). */
export function escapeCsvCell(value: string): string {
  const unsafe =
    ALWAYS_UNSAFE.test(value) ||
    (SIGN.test(value) && !PLAIN_NUMBER.test(value))
  const safe = defuseCellBreaks(value)
  return `"${(unsafe ? `'${safe}` : safe).replace(/"/g, '""')}"`
}
