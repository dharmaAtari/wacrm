import { describe, expect, it } from 'vitest';
import { dedupeByPhone } from './dedupe';
import { parseContactCsv, parseTagCell } from './parse-contact-csv';

describe('parseTagCell', () => {
  it('splits comma-separated tags and trims whitespace', () => {
    expect(parseTagCell(' VIP , Lead ,  ')).toEqual(['VIP', 'Lead']);
  });

  it('splits semicolon-separated tags', () => {
    expect(parseTagCell('VIP; Lead; Customer')).toEqual([
      'VIP',
      'Lead',
      'Customer',
    ]);
  });

  it('de-dupes case-insensitively', () => {
    expect(parseTagCell('vip, VIP, Lead')).toEqual(['vip', 'Lead']);
  });

  it('returns empty for blank values', () => {
    expect(parseTagCell('')).toEqual([]);
    expect(parseTagCell(undefined)).toEqual([]);
  });
});

describe('parseContactCsv', () => {
  it('parses optional tags column', () => {
    const csv = `phone,name,tags
+15551234567,Alice,"VIP, Lead"
+15559876543,Bob,Customer`;

    expect(parseContactCsv(csv)).toEqual({
      hasPhoneColumn: true,
      hasTagsColumn: true,
      hasCompanyColumn: false,
      rows: [
        {
          phone: '+15551234567',
          name: 'Alice',
          email: undefined,
          company: undefined,
          tagNames: ['VIP', 'Lead'],
        },
        {
          phone: '+15559876543',
          name: 'Bob',
          email: undefined,
          company: undefined,
          tagNames: ['Customer'],
        },
      ],
    });
  });

  it('keeps a row with an empty phone cell instead of dropping it silently', () => {
    const csv = `phone,name
+15551234567,Alice
,Bob`;

    const { rows } = parseContactCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      phone: '',
      name: 'Bob',
      email: undefined,
      company: undefined,
      tagNames: [],
    });
  });

  it('returns empty tagNames when tags column is absent', () => {
    const csv = `phone,name
+15551234567,Alice`;

    expect(parseContactCsv(csv)).toEqual({
      hasPhoneColumn: true,
      hasTagsColumn: false,
      hasCompanyColumn: false,
      rows: [
        {
          phone: '+15551234567',
          name: 'Alice',
          email: undefined,
          company: undefined,
          tagNames: [],
        },
      ],
    });
  });

  it('reads Excel exports: byte-order mark, semicolons and tabs', () => {
    const expected = {
      hasPhoneColumn: true,
      hasTagsColumn: true,
      hasCompanyColumn: false,
      rows: [
        { phone: '+5511999990000', name: 'Ana', email: undefined, company: undefined, tagNames: ['VIP', 'Lead'] },
      ],
    };
    expect(parseContactCsv('\uFEFFphone;name;tags\r\n+5511999990000;Ana;"VIP, Lead"')).toEqual(expected);
    expect(parseContactCsv('phone\tname\ttags\n+5511999990000\tAna\tVIP; Lead')).toEqual(expected);
    expect(parseContactCsv('\uFEFFphone,name,tags\n+5511999990000,Ana,"VIP, Lead"')).toEqual(expected);
  });
});

describe('parseContactCsv quoting', () => {
  const names = (csv: string) => parseContactCsv(csv).rows.map((r) => r.name);

  it('keeps apostrophes in names, emails, companies and tags', () => {
    const [row] = parseContactCsv(
      "phone,name,email,company,tags\n+15551234567,O'Brien,o'brien@example.com,Macy's,Men's"
    ).rows;
    expect(row).toEqual({
      phone: '+15551234567',
      name: "O'Brien",
      email: "o'brien@example.com",
      company: "Macy's",
      tagNames: ["Men's"],
    });
  });

  it("still drops Excel's leading apostrophe from a phone number", () => {
    expect(parseContactCsv("phone\n'+15551234567").rows[0].phone).toBe('+15551234567');
  });

  it('reads a quoted field with a line break as one value', () => {
    const csv = 'phone,company,name\r\n+1,"Acme\r\n12 High Street, Leeds",Ana\r\n+2,Beta,Bo';
    const { rows } = parseContactCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0].company).toBe('Acme 12 High Street, Leeds');
    expect(names(csv)).toEqual(['Ana', 'Bo']);
  });

  it('turns a doubled quote into one quote and keeps quotes inside a value', () => {
    expect(names('phone,name\n+1,"Bob ""The"" Builder"\n+2,6" Nails\n+3,""')).toEqual([
      'Bob "The" Builder',
      '6" Nails',
      undefined,
    ]);
  });

  it('treats an unterminated quote as literal text and keeps the other rows', () => {
    expect(names('phone,name\n+1,"Ana\n+2,Bo\n+3,Cy')).toEqual(['"Ana', 'Bo', 'Cy']);
  });

  it('does not let a stray quote close on a later quoted field', () => {
    expect(names('phone,name\n+1,"Ana\n+2,"Bo"\n+3,Cy')).toEqual(['"Ana', 'Bo', 'Cy']);
  });

  it('reads quoted line breaks with semicolons and spaces around quotes', () => {
    const { rows } = parseContactCsv('phone;name;tags\n+1; "Ana\nMaria" ;"VIP; Lead"');
    expect(rows).toEqual([
      { phone: '+1', name: 'Ana Maria', email: undefined, company: undefined, tagNames: ['VIP', 'Lead'] },
    ]);
  });

  it('skips blank lines and keeps quoted headers', () => {
    expect(names('"phone","name"\n\n+1,Ana\n   \n+2,Bo')).toEqual(['Ana', 'Bo']);
  });
});

describe('parseContactCsv rows are never bent into other contacts', () => {
  const A = '+14155550101';
  const B = '+14155550102';
  const C = '+14155550103';

  it('counts a phone cell with a line break as an invalid phone', () => {
    const { rows } = parseContactCsv('phone,name\n"+14155551212\n204",Ana\n"+14155551213\r\n204",Bo');
    expect(rows).toHaveLength(2);
    expect(dedupeByPhone(rows)).toEqual({ unique: [], duplicates: 0, invalid: 2 });
  });

  it('keeps every row when two stray quotes would join them', () => {
    const { rows } = parseContactCsv(`phone,name\n${A},"Ana\n${B},Bo"\n${C},Cy`);
    expect(rows.map((r) => [r.phone, r.name])).toEqual([
      [A, '"Ana'],
      [B, 'Bo"'],
      [C, 'Cy'],
    ]);
  });

  it('finds the other record when the phone column is not first', () => {
    const { rows } = parseContactCsv(
      `name;phone;company\nAna;${A};"Acme\nBo;${B};Beta"\nCy;${C};Gamma`
    );
    expect(rows.map((r) => r.phone)).toEqual([A, B, C]);
  });

  it('still reads a multi-line value whose lines are not records', () => {
    const { rows } = parseContactCsv(`phone,company\n${A},"Acme\n12 High Street, Leeds"\n${B},Beta`);
    expect(rows.map((r) => r.company)).toEqual(['Acme 12 High Street, Leeds', 'Beta']);
  });

  it('collapses line breaks, tabs and runs of spaces in name, email and company', () => {
    const [row] = parseContactCsv(
      `phone,name,email,company\n${A},"Ana\r\n  Maria","ana@\texample.com","Acme \n\n  Ltd"`
    ).rows;
    expect(row).toMatchObject({
      name: 'Ana Maria',
      email: 'ana@ example.com',
      company: 'Acme Ltd',
    });
  });

  it('keeps text after a closing quote in the same field', () => {
    const { rows } = parseContactCsv(`phone,name,company\n${A},"Bo, Jr" Smith,Acme\n${B},Cy,Beta`);
    expect(rows.map((r) => [r.name, r.company])).toEqual([
      ['"Bo, Jr" Smith', 'Acme'],
      ['Cy', 'Beta'],
    ]);
  });

  it('splits tags on line breaks', () => {
    const [row] = parseContactCsv(`phone,tags\n${A},"VIP\r\nLead\nNew, VIP"`).rows;
    expect(row.tagNames).toEqual(['VIP', 'Lead', 'New']);
  });
});

describe('parseContactCsv speed', () => {
  it('does not reread the header for every quoted field', () => {
    const header = `phone,${'x,'.repeat(20_000)}name`;
    const csv = `${header}\n${'+14155550101,"a"\n'.repeat(4_000)}`;
    const started = performance.now();
    expect(parseContactCsv(csv).rows).toHaveLength(4_000);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
