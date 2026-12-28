import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * Temporary, expiring allowlist strictly scoped to unpatched transitive
 * advisories pulled in by cheerio@1.2.0 (also hard-pinned by juice@12.2.9).
 * Upgrading cheerio/domutils/parse5 via overrides breaks cheerio-select@2.1.0
 * (css-select@7 removes _compileToken; domutils@4 breaks adapter.isTag in
 * css-select@5).
 */
export const ALLOWLIST = [
  {
    ghsa: 'GHSA-42h4-gpjh-8xhf',
    package: 'domutils',
    allowedPrefixes: ['node_modules/cheerio/', 'node_modules/cheerio-select/'],
    reason: 'Transitive via cheerio@1.2.0 (hard-pinned by juice@12.2.9); no compatible fix yet',
    upstream: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf',
    expiresAt: '2027-02-11',
  },
  {
    ghsa: 'GHSA-67qx-9g9r-35qr',
    package: 'domutils',
    allowedPrefixes: ['node_modules/cheerio/', 'node_modules/cheerio-select/'],
    reason: 'Transitive via cheerio@1.2.0; getFeed() is never called by @rbbtsn0w/wechat-markdown',
    upstream: 'https://github.com/advisories/GHSA-67qx-9g9r-35qr',
    expiresAt: '2027-02-11',
  },
  {
    ghsa: 'GHSA-wp8c-jm64-5g84',
    package: 'parse5',
    allowedPrefixes: ['node_modules/cheerio/'],
    reason:
      'Transitive via cheerio@1.2.0 (hard-pinned by juice@12.2.9); parse5@8 requires cheerio upgrade',
    upstream: 'https://github.com/advisories/GHSA-wp8c-jm64-5g84',
    expiresAt: '2027-02-11',
  },
];

const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

/**
 * Extract a GHSA identifier from an advisory URL.
 * @param {string | undefined} url
 * @returns {string | null}
 */
function extractGhsa(url) {
  if (typeof url !== 'string') return null;
  const match = url.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
  return match ? match[0].toUpperCase() : null;
}

/**
 * Evaluate a parsed `npm audit --omit=dev --json` report against the allowlist.
 * @param {{ vulnerabilities?: Record<string, any>, error?: any }} report
 * @param {{ allowlist?: typeof ALLOWLIST, now?: Date }} [options]
 */
export function evaluateAuditReport(report, options = {}) {
  const allowlist = options.allowlist ?? ALLOWLIST;
  const nowMs = (options.now ?? new Date()).getTime();

  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      blocking: [{ package: '<audit>', ghsa: null, severity: 'error', reason: 'invalid report' }],
      suppressed: [],
    };
  }
  if (report.error) {
    return {
      ok: false,
      blocking: [
        {
          package: '<audit>',
          ghsa: null,
          severity: 'error',
          reason: report.error.summary || report.error.code || 'npm audit error',
        },
      ],
      suppressed: [],
    };
  }
  if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    return {
      ok: false,
      blocking: [
        {
          package: '<audit>',
          ghsa: null,
          severity: 'error',
          reason: 'missing vulnerabilities field in npm audit JSON output',
        },
      ],
      suppressed: [],
    };
  }

  const blocking = [];
  const suppressed = [];

  for (const [pkgName, vuln] of Object.entries(report.vulnerabilities)) {
    const viaList = Array.isArray(vuln?.via) ? vuln.via : [];
    const nodes = Array.isArray(vuln?.nodes) ? vuln.nodes : [];

    for (const item of viaList) {
      if (!item || typeof item !== 'object') continue;
      if (!BLOCKING_SEVERITIES.has(item.severity)) continue;

      const ghsa = extractGhsa(item.url);
      const entry = ghsa
        ? allowlist.find(
            (candidate) => candidate.ghsa.toUpperCase() === ghsa && candidate.package === pkgName,
          )
        : undefined;

      if (!entry) {
        blocking.push({
          package: pkgName,
          ghsa,
          severity: item.severity,
          title: item.title || '',
          nodes,
          reason: 'not allowlisted',
        });
        continue;
      }

      const expiryMs = Date.parse(`${entry.expiresAt}T23:59:59.999Z`);
      if (Number.isNaN(expiryMs) || nowMs > expiryMs) {
        blocking.push({
          package: pkgName,
          ghsa,
          severity: item.severity,
          title: item.title || '',
          nodes,
          reason: `allowlist entry expired on ${entry.expiresAt}`,
        });
        continue;
      }

      const allWithinAllowedSubtree =
        nodes.length > 0 &&
        nodes.every((node) => entry.allowedPrefixes.some((prefix) => node.startsWith(prefix)));
      if (!allWithinAllowedSubtree) {
        blocking.push({
          package: pkgName,
          ghsa,
          severity: item.severity,
          title: item.title || '',
          nodes,
          reason: `vulnerable node outside allowed prefixes (${entry.allowedPrefixes.join(', ')})`,
        });
        continue;
      }

      suppressed.push({
        package: pkgName,
        ghsa,
        severity: item.severity,
        title: item.title || '',
        expiresAt: entry.expiresAt,
        upstream: entry.upstream,
        reason: entry.reason,
        nodes,
      });
    }
  }

  return { ok: blocking.length === 0, blocking, suppressed };
}

export function runAuditProd() {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npmBin, ['audit', '--omit=dev', '--json'], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.error) {
    console.error(`Failed to execute npm audit: ${result.error.message}`);
    process.exit(1);
  }

  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    if (result.stderr) console.error(result.stderr.trim());
    console.error(`Failed to parse npm audit JSON output: ${error.message}`);
    process.exit(1);
  }

  const evaluation = evaluateAuditReport(report);

  if (evaluation.suppressed.length > 0) {
    console.log(
      `Suppressed ${evaluation.suppressed.length} allowlisted high advisory(ies) under cheerio@1.2.0:`,
    );
    for (const item of evaluation.suppressed) {
      console.log(
        `  - ${item.ghsa} (${item.package}, ${item.severity}, expires ${item.expiresAt}): ${item.reason}`,
      );
    }
  }

  if (!evaluation.ok) {
    console.error(`Production dependency audit failed (${evaluation.blocking.length} blocking):`);
    for (const item of evaluation.blocking) {
      console.error(
        `  - ${item.ghsa ?? 'NO-GHSA'} (${item.package}, ${item.severity}): ${item.reason}`,
      );
      if (item.title) console.error(`    ${item.title}`);
      if (Array.isArray(item.nodes) && item.nodes.length > 0) {
        console.error(`    nodes: ${item.nodes.join(', ')}`);
      }
    }
    process.exit(1);
  }

  console.log('Production dependency audit passed (no unallowlisted high/critical advisories).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAuditProd();
}
