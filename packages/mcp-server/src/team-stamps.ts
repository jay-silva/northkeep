/**
 * Each project's current team stamp, and one for the switches (`_all`), in the
 * macOS Keychain (ADR 0113). A team record whose stamp is not here is not a team, so a copy of the file put back
 * later cannot let a chat in or turn handoffs on.
 */
import { execFileSync } from 'node:child_process';
import { TeamError } from '@northkeep/core';
import { keychainAvailable } from './keychain.js';

export interface TeamStamps {
  /** False where there is no Keychain: no teams at all. */
  readonly available: boolean;
  /**
   * One stamp; two while a change is being written, when either is current.
   * Empty only when there is certainly none. Throws when it could not be read.
   */
  get(project: string): string[];
  /** When this throws, the entry may or may not have been written. */
  set(project: string, stamps: readonly string[]): void;
  delete(project: string): void;
}

const SERVICE = 'northkeep-team';
const STAMPS = /^[0-9a-f]{32}(\.[0-9a-f]{32})?$/;
const VAULT = /^[0-9a-f]{32}$/;
const PROJECT = /^(?:[a-z0-9-]{1,40}|_all)$/;
const NOT_FOUND = 44;

export const NO_TEAM_STAMPS: TeamStamps = {
  available: false,
  get: () => [],
  set: () => { throw new Error('Teams need the macOS Keychain.'); },
  delete: () => undefined,
};

type Security = (args: string[], input?: string) => string;
const runSecurity: Security = (args, input) => execFileSync('/usr/bin/security', args, {
  encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000, input: input ?? '',
});

export function keychainTeamStamps(vaultFingerprint: string, security: Security = runSecurity, available = keychainAvailable()): TeamStamps {
  if (!available || !VAULT.test(vaultFingerprint)) return NO_TEAM_STAMPS;
  const account = (project: string): string => {
    if (!PROJECT.test(project)) throw new Error('That is not a project name.');
    return `${vaultFingerprint}.${project}`;
  };
  const get = (project: string): string[] => {
    try {
      const out = security(['find-generic-password', '-s', SERVICE, '-a', account(project), '-w']).trim();
      return STAMPS.test(out) ? out.split('.') : [];
    } catch (error) {
      if ((error as { status?: unknown }).status === NOT_FOUND) return [];
      throw new TeamError('team_unreadable', 'The Keychain could not be read just now. Try again.');
    }
  };
  return {
    available: true,
    get,
    set(project, stamps) {
      const value = stamps.join('.');
      if (!STAMPS.test(value)) throw new Error('Malformed team stamp.');
      // `security -i` exits 0 when the command inside it fails, so read it back.
      security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${account(project)} -w ${value}\n`);
      if (get(project).join('.') !== value) throw new TeamError('team_unreadable', 'The Keychain did not save the change, so nothing was changed. Try again.');
    },
    delete(project) {
      try {
        security(['delete-generic-password', '-s', SERVICE, '-a', account(project)]);
      } catch {
        if (get(project).length > 0) throw new Error('The team could not be removed from the Keychain.');
      }
    },
  };
}
