import type { ProspectResult } from "@/lib/search";

/**
 * CSV export (RFC 4180) with spreadsheet formula-injection protection.
 * Shared by the client (download button) and tests.
 */

export const CSV_COLUMNS = [
  "rank",
  "fit_score",
  "tier",
  "eligibility",
  "full_name",
  "title",
  "company",
  "company_domain",
  "industry",
  "employees",
  "location",
  "email",
  "email_status",
  "linkedin_url",
  "unverified_criteria",
  "fit_reasons",
  "data_source",
] as const;

export const SYNTHETIC_CSV_LABEL = "SYNTHETIC DEMO DATA - not a real person";

/**
 * Escape a single CSV cell.
 * - Cells starting with = + - @ tab or CR are prefixed with a single quote so
 *   Excel / Google Sheets do not evaluate them as formulas (CSV injection).
 * - Cells containing a quote, comma or newline are quoted, with quotes doubled.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = typeof value === "string" ? value : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsvRow(values: unknown[]): string {
  return values.map(escapeCsvCell).join(",");
}

/**
 * Serialise the rows the user selected (their shortlist). `rank` is the
 * position in the ranked result list, so a shortlist keeps its ordering context.
 */
export function prospectsToCsv(
  rows: (ProspectResult & { rank?: number })[],
  meta: { isSynthetic: boolean; providerLabel: string },
): string {
  const lines = [toCsvRow([...CSV_COLUMNS])];
  rows.forEach((r, i) => {
    lines.push(
      toCsvRow([
        r.rank ?? i + 1,
        r.score,
        r.tier,
        r.eligibility,
        r.fullName,
        r.title,
        r.company,
        r.companyDomain,
        r.industry,
        r.employeeCount ?? r.companySize,
        r.location,
        r.emailLocked ? (r.eligibility === "eligible" ? "LOCKED - requires credits" : "HIDDEN - not fully qualified") : r.email,
        r.emailLocked ? "locked" : r.email ? r.emailStatus : "unavailable",
        r.linkedinUrl,
        [...r.unverified, ...(r.partial ?? []).map((f) => `${f} (close match)`)].join("; "),
        r.reasons.map((x) => `${x.factor}: ${x.evidence} (${x.earned}/${x.max})`).join("; "),
        meta.isSynthetic ? SYNTHETIC_CSV_LABEL : meta.providerLabel,
      ]),
    );
  });
  // CRLF per RFC 4180; trailing newline for tools that expect one.
  return lines.join("\r\n") + "\r\n";
}

export function csvFilename(date = new Date()): string {
  return `prospectpilot-shortlist-${date.toISOString().slice(0, 10)}.csv`;
}
