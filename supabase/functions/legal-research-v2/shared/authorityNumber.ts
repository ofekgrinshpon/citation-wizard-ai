/**
 * detectDockets represents a three-part Israeli file number with slashes.
 * Keep its month and year together across discovery, ledger and recovery.
 * A two-part Supreme Court "number/year" keeps the existing ledger key.
 */
const DOCKET_NUMBER = /(?<![\d/\-])\d{1,6}\s*(?:([/\-])\s*(?:0[1-9]|1[0-2])\s*\1\s*\d{2}|\/\s*\d{2,4})(?!\d|\s*[/\-]\s*\d)/;

export function authorityNumber(input?: string): { literal: string; canonical: string } | undefined {
  const match = input?.match(DOCKET_NUMBER);
  if (!match) return undefined;
  const compact = match[0].replace(/\s/g, "");
  return { literal: match[0], canonical: match[1] ? compact.replaceAll("/", "-") : compact };
}
