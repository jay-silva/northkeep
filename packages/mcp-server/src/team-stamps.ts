/**
 * Each project's current team stamp, in the macOS Keychain (ADR 0113). A team
 * record whose stamp is not here is not a team, so a copy of the file put back
 * later cannot let a chat in or turn handoffs on.
 */
import { execFileSync } from 'node:child_process';
import { TeamError } from '@northkeep/core';
import { keychainAvailable } from './keychain.js';

export interface TeamStamps {
  /** False where there is no Keychain: no teams at all. */
  readonly available: boolean;
  /** Null only when there is certainly none. Throws when the Keychain could not be read. */
  get(project: string): string | null;
  set(project: string, stamp: string): void;
  delete(project: string): void;
}

const SERVICE = 'northkeep-team';
const STAMP = /^[0-9a-f]{32}$/;
const VAULT = /^[0-9a-f]{32}$/;
const PROJECT = /^[a-z0-9-]{1,40}$/;
const NOT_FOUND = 44;

export const NO_TEAM_STAMPS: TeamStamps = {
  available: false,
  get: () => null,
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
  const get = (project: string): string | null => {
    try {
      const out = security(['find-generic-password', '-s', SERVICE, '-a', account(project), '-w']).trim();
      return STAMP.test(out) ? out : null;
    } catch (error) {
      if ((error as { status?: unknown }).status === NOT_FOUND) return null;
      throw new TeamError('team_unreadable', 'The Keychain could not be read just now, so nothing was changed. Try again.');
    }
  };
  return {
    available: true,
    get,
    set(project, stamp) {
      if (!STAMP.test(stamp)) throw new Error('Malformed team stamp.');
      // `security -i` exits 0 when the command inside it fails, so read it back.
      security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${account(project)} -w ${stamp}\n`);
      if (get(project) !== stamp) throw new Error('The team could not be saved in the Keychain.');
    },
    delete(project) {
      try {
        security(['delete-generic-password', '-s', SERVICE, '-a', account(project)]);
      } catch {
        if (get(project) !== null) throw new Error('The team could not be removed from the Keychain.');
      }
    },
  };
}
