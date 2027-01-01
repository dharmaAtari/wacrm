import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { escapeCsvCell } from './escape'

const cell = (value: string) => `"${value}"`

describe('escapeCsvCell', () => {
  it('prefixes a formula so a spreadsheet shows it as text', () => {
    expect(escapeCsvCell('=HYPERLINK("https://x.example","Open")')).toBe(
      cell(`'=HYPERLINK(""https://x.example"",""Open"")`),
    )
  })

  it.each(['@SUM(A1)', '\tdata', '\rdata', '+SUM(A1)', '-A1+B2', '+1+cmd|x', '+', '-\n1'])(
    'prefixes %j',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(`'${value}`))
    },
  )

  it.each([' =1+1', '  @SUM(A1)', ' -A1', '\u00a0=1', ' -42'])(
    'does not let leading white space hide a formula: %j',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(`'${value}`))
    },
  )

  // A newline also starts a new cell, so the formula after it is defused too.
  it.each([
    ['\n=1+1', "'\n'=1+1"],
    ['\n+SUM(A1)', "'\n'+SUM(A1)"],
    ['\r\n=1', "'\r\n'=1"],
  ])('defuses both ends of a leading newline in %j', (value, expected) => {
    expect(escapeCsvCell(value)).toBe(cell(expected))
  })

  it.each(['+91 98765 43210', '-42', '+1 (555) 010-9999', '+44.20.7946.0958', '-3.5'])(
    'leaves the number or phone number %j unchanged',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(value))
    },
  )

  it.each(['', 'Ana', ' Ana', 'a=b', 'x@example.com', '2027-01-02T10:00:00Z'])(
    'leaves ordinary text %j unchanged',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(value))
    },
  )

  // Excel in a semicolon locale, and a paste, split one value into cells.
  it.each([
    ['x;=cmd', "x;'=cmd"],
    ['x; @SUM(A1)', "x;' @SUM(A1)"],
    ['x\t+SUM(A1)', "x\t'+SUM(A1)"],
    ['x\n-A1', "x\n'-A1"],
    ['x\r\n=1', "x\r\n'=1"],
    ['a;=1;=2', "a;'=1;'=2"],
    [';=1', ";'=1"],
    ['x;＝1', "x;'＝1"],
    ['=x;=y', "'=x;'=y"],
  ])('defuses a formula after a cell break in %j', (value, expected) => {
    expect(escapeCsvCell(value)).toBe(cell(expected))
  })

  it.each(['x;-42', 'x;-42  ', 'x;+1 (555)', 'Home; +91 98765 43210', 'x;+44 20;+1 (555) 010', 'a;b', 'x,=1', 'a\nLisbon'])(
    'leaves %j unchanged',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(value))
    },
  )

  it.each(['＝1+1', '＋SUM(A1)', '－A1', '＠SUM(A1)', ' ＝1', ' ＋1'])(
    'treats full-width signs like the plain ones: %j',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(`'${value}`))
    },
  )

  it.each([
    ['x;"=1+1;', 'x;\'""=1+1;'],
    ['x; "=1', 'x;\' ""=1'],
    ['x;"+SUM(A1);', 'x;\'""+SUM(A1);'],
    ['x\t"=1', 'x\t\'""=1'],
  ])('looks past a double quote after a cell break in %j', (value, expected) => {
    expect(escapeCsvCell(value)).toBe(cell(expected))
  })

  it.each([
    ['x;-1-', "x;'-1-"],
    ['x;-1-(', "x;'-1-("],
  ])('does not take an unfinished sum after a cell break for a number: %j', (value, expected) => {
    expect(escapeCsvCell(value)).toBe(cell(expected))
  })

  it('stays fast on a long run of newlines', () => {
    const value = '\n'.repeat(40_000)
    const started = performance.now()
    expect(escapeCsvCell(value)).toBe(cell(value))
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('keeps quotes, commas and newlines inside one field', () => {
    expect(escapeCsvCell('Ana "A", Ltd\nLisbon')).toBe(cell('Ana ""A"", Ltd\nLisbon'))
  })
})

describe('broadcast export', () => {
  it('escapes every cell with escapeCsvCell', () => {
    const page = readFileSync('src/app/(dashboard)/broadcasts/[id]/page.tsx', 'utf8')
    expect(page).toContain("import { escapeCsvCell } from '@/lib/csv/escape'")
    expect(page).toContain('r.map(escapeCsvCell)')
  })
})
