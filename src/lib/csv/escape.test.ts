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

  it.each([' =1+1', '\n=1+1', '  @SUM(A1)', '\n+SUM(A1)', ' -A1', '\r\n=1', '\u00a0=1', ' -42'])(
    'does not let leading white space hide a formula: %j',
    (value) => {
      expect(escapeCsvCell(value)).toBe(cell(`'${value}`))
    },
  )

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
