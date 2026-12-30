/**
 * Each project's current team stamp, in the macOS Keychain (ADR 0113). A team
 * record whose stamp is not here is not a team, so a copy of the file put back
 * later cannot let a chat in or turn handoffs on.
 */
import { execFileSync } from 'node:child_process';
import { keychainAvailable } from './keychain.js';

export interface TeamStamps {
  /** False where there is no Keychain: no teams at all. */
  readonly available: boolean;
  get(project: string): string | null;
  set(project: string, stamp: string): void;
  delete(project: string): void;
}

const SERVICE = 'northkeep-team';
const STAMP = /^[0-9a-f]{32}$/;
const VAULT = /^[0-9a-f]{32}$/;
const PROJECT = /^[a-z0-9-]{1,40}$/;

export const NO_TEAM_STAMPS: TeamStamps = {
  available: false,
  get: () => null,
  set: () => { throw new Error('Teams need the macOS Keychain.'); },
  delete: () => undefined,
};

export function keychainTeamStamps(vaultFingerprint: string): TeamStamps {
  if (!keychainAvailable() || !VAULT.test(vaultFingerprint)) return NO_TEAM_STAMPS;
  const account = (project: string): string => {
    if (!PROJECT.test(project)) throw new Error('That is not a project name.');
    return `${vaultFingerprint}.${project}`;
  };
  const get = (project: string): string | null => {
    try {
      const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', account(project), '-w'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      }).trim();
      return STAMP.test(out) ? out : null;
    } catch {
      return null;
    }
  };
  return {
    available: true,
    get,
    set(project, stamp) {
      if (!STAMP.test(stamp)) throw new Error('Malformed team stamp.');
      // `security -i` exits 0 when the command inside it fails, so read it back.
      execFileSync('/usr/bin/security', ['-i'], {
        input: `add-generic-password -U -s ${SERVICE} -a ${account(project)} -w ${stamp}\n`,
        stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
      });
      if (get(project) !== stamp) throw new Error('The team could not be saved in the Keychain.');
    },
    delete(project) {
      try {
        execFileSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', account(project)], { stdio: 'ignore', timeout: 5000 });
      } catch {
        if (get(project) !== null) throw new Error('The team could not be removed from the Keychain.');
      }
    },
  };
}
