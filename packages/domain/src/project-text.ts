/**
 * Unified project-document text rules shared between core, local MCP server,
 * and the hosted connector server.
 */
import { PROJECT_STATUS_AGENT_MAX_CHARS, projectStatusTooLongMessage as statusTooLong } from './agent-write-limits.js';
import { PROJECT_DOC_MAX_CHARS } from './project-doc.js';

export const PROJECT_FIELD_MAX_CHARS = PROJECT_DOC_MAX_CHARS;

export function projectTextError(value: string, field: string, allowEmpty: boolean): string | null {
  if (typeof value !== 'string') return `${field} must be a string.`;
  if (value.length > PROJECT_FIELD_MAX_CHARS) {
    return `${field} is ${value.length} characters; the limit is ${PROJECT_FIELD_MAX_CHARS}.`;
  }
  if (/\r/.test(value)) return `${field} cannot contain a carriage return; use plain line breaks (\\n).`;
  if (/^\n|\n$/.test(value)) return `${field} cannot start or end with a line break.`;
  if (/^( {0,3})#{1,6}[ \t]+\S/m.test(value)) {
    return `${field} cannot contain a Markdown heading (a line starting with # and a space); it would split the project document.`;
  }
  if (!allowEmpty && value.trim().length === 0) return `${field} must not be empty.`;
  if (value.length > 0 && value.trim().length === 0) {
    return `${field} cannot contain only whitespace; send an empty string to clear it.`;
  }
  return null;
}

/**
 * The first refusal among the given fields, in argument order. `undefined`
 * fields are skipped: an omitted optional argument is not a value to check.
 */
export function firstProjectTextError(
  fields: Array<[field: string, value: string | undefined, allowEmpty: boolean]>,
): string | null {
  for (const [field, value, allowEmpty] of fields) {
    if (value === undefined) continue;
    const error = projectTextError(value, field, allowEmpty);
    if (error !== null) return error;
  }
  return null;
}

/** Hosted Current Status guidance in tool schemas. */
export const STATUS_TEXT_RULES =
  `At most ${PROJECT_STATUS_AGENT_MAX_CHARS} characters. Start with one short plain sentence saying where the project ` +
  'stands, with no commit hashes or ids; the user sees that line first.';

/** Local MCP Current Status guidance in tool schemas (mentions agent_detail). */
export const LOCAL_STATUS_TEXT_RULES = `${STATUS_TEXT_RULES} Technical detail goes in agent_detail.`;

export const HOSTED_SECTION_TEXT_RULES =
  'Markdown without headings: a line starting with # and a space is refused. ' +
  'It must not start or end with a line break, and CRLF line endings are refused.';

export const LOCAL_SECTION_TEXT_RULES =
  'Markdown without headings: a line starting with # and a space is refused. ' +
  'Line breaks at either end are removed and CRLF becomes LF.';

/** Hosted Current Status length check. */
export function hostedProjectStatusTooLongMessage(status: string | undefined): string | null {
  return statusTooLong(status, { hosted: true });
}

export const PROJECT_DONE_PATTERN = /^(?:done|complete|completed)(?:$|[.:!])/i;

/**
 * The hosted mirror of core's isProjectDone (ADR 0054): the first line of
 * Current Status that is not empty once invisible characters are removed
 * begins with Done, Complete or Completed.
 */
export function isProjectStatusDone(status: string): boolean {
  for (const raw of status.split(/\r\n|[\r\n\u0085\u2028\u2029]/)) {
    const line = raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').replace(/\s+/g, ' ').trim();
    if (line.length > 0) return PROJECT_DONE_PATTERN.test(line);
  }
  return false;
}

export { isProjectStatusDone as isProjectDone };
