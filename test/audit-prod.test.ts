import { describe, expect, it } from 'vitest';
import {
  ALLOWLIST,
  evaluateAuditReport,
  validateAuditProcessResult,
} from '../scripts/audit-prod.mjs';

function makeReport(vulnerabilities: Record<string, unknown>) {
  return { vulnerabilities };
}

describe('audit-prod allowlist gate', () => {
  it('passes when high advisories are unexpired and scoped strictly under cheerio', () => {
    const report = makeReport({
      domutils: {
        severity: 'high',
        nodes: ['node_modules/cheerio/node_modules/domutils'],
        via: [
          {
            name: 'domutils',
            severity: 'high',
            title: 'removeSubsets CPU',
            url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
          },
        ],
      },
      parse5: {
        severity: 'high',
        nodes: ['node_modules/cheerio/node_modules/parse5'],
        via: [
          {
            name: 'parse5',
            severity: 'high',
            title: 'low-surrogate DoS',
            url: 'https://github.com/advisories/GHSA-wp8c-jm64-5g84',
          },
        ],
      },
    });

    const result = evaluateAuditReport(report, {
      allowlist: ALLOWLIST,
      now: new Date('2026-12-28T00:00:00Z'),
    });

    expect(result.ok).toBe(true);
    expect(result.blocking).toHaveLength(0);
    expect(result.suppressed).toHaveLength(2);
  });

  it('fails when an unallowlisted high or critical advisory appears', () => {
    const report = makeReport({
      axios: {
        severity: 'high',
        nodes: ['node_modules/axios'],
        via: [
          {
            name: 'axios',
            severity: 'high',
            title: 'New high advisory',
            url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
          },
        ],
      },
    });

    const result = evaluateAuditReport(report, {
      allowlist: ALLOWLIST,
      now: new Date('2026-12-28T00:00:00Z'),
    });

    expect(result.ok).toBe(false);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].reason).toBe('not allowlisted');
  });

  it('fails when an allowlisted advisory has expired', () => {
    const report = makeReport({
      parse5: {
        severity: 'high',
        nodes: ['node_modules/cheerio/node_modules/parse5'],
        via: [
          {
            name: 'parse5',
            severity: 'high',
            title: 'low-surrogate DoS',
            url: 'https://github.com/advisories/GHSA-wp8c-jm64-5g84',
          },
        ],
      },
    });

    const result = evaluateAuditReport(report, {
      allowlist: ALLOWLIST,
      now: new Date('2027-02-12T00:00:00Z'),
    });

    expect(result.ok).toBe(false);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].reason).toContain('expired');
  });

  it('fails when an allowlisted GHSA appears outside the cheerio subtree', () => {
    const report = makeReport({
      domutils: {
        severity: 'high',
        nodes: ['node_modules/htmlparser2/node_modules/domutils'],
        via: [
          {
            name: 'domutils',
            severity: 'high',
            title: 'removeSubsets CPU',
            url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
          },
        ],
      },
    });

    const result = evaluateAuditReport(report, {
      allowlist: ALLOWLIST,
      now: new Date('2026-12-28T00:00:00Z'),
    });

    expect(result.ok).toBe(false);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].reason).toContain('outside allowed prefixes');
  });

  it('rejects abnormal npm audit termination (signal or unexpected exit status)', () => {
    expect(validateAuditProcessResult({ status: 0, signal: null }).ok).toBe(true);
    expect(validateAuditProcessResult({ status: 1, signal: null }).ok).toBe(true);
    expect(validateAuditProcessResult({ status: null, signal: 'SIGTERM' }).ok).toBe(false);
    expect(validateAuditProcessResult({ status: 2, signal: null }).ok).toBe(false);
  });
});
