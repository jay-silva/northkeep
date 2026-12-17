import {
  PROJECT_PROVENANCE_METADATA_KEY,
  applyProjectUpdate,
  projectScope,
  type RememberInput,
  type Vault,
} from '@northkeep/core';


export const DEMO_PASSPHRASE = 'northkeep-demo-vault';

export const DEMO_PROJECT_SLUG = 'lantern-demo';

function demoProjectContent(): string {
  const first = applyProjectUpdate(
    '',
    {
      project: DEMO_PROJECT_SLUG,
      expected_revision: null,
      title: 'Lantern (demo project)',
      what_why:
        'Lantern is a made-up note-taking app used to show how NorthKeep keeps a project. Nothing here is real.',
      status: 'Offline sync works on one device. Next up: merging edits made on two devices.',
      next_actions:
        '- Write a test for two devices editing the same note\n- Pick a merge rule for conflicting titles\n- Try the build on an older phone',
      open_questions: '- Should deleted notes stay in the trash for 30 days or 7?',
      files: [
        {
          type: 'url',
          label: 'Sync design notes (example)',
          locator: 'https://example.com/lantern/sync-notes',
          access: 'unverified',
        },
      ],
      decision: 'Store notes as plain Markdown files so they stay readable without the app.',
      log_entry: 'Started the project and wrote down the goal.',
    },
    new Date('2026-09-20T15:00:00.000Z'),
  ).content;
  return applyProjectUpdate(
    first,
    {
      project: DEMO_PROJECT_SLUG,
      expected_revision: 'demo',
      decision: 'Sync only when the phone is on Wi-Fi, to save data.',
      log_entry: 'Offline sync working on one device.',
    },
    new Date('2026-09-27T15:00:00.000Z'),
  ).content;
}

const demoProject = (): RememberInput => ({
  content: demoProjectContent(),
  type: 'working',
  scope: projectScope(DEMO_PROJECT_SLUG),
  source: 'demo',
  confidence: 1.0,
  metadata: {
    [PROJECT_PROVENANCE_METADATA_KEY]: {
      version: 1,
      host: 'Claude (demo)',
      host_version: null,
      model: null,
      session_id: '00000000-0000-4000-8000-000000000000',
      recorded_at: '2026-09-27T15:00:00.000Z',
    },
  },
});

export function demoSeed(): RememberInput[] {
  return [demoProject(), ...DEMO_MEMORIES];
}

export function seedDemoVault(vault: Pick<Vault, 'remember' | 'replaceProjectContent'>): void {
  for (const memory of demoSeed()) {
    if (memory.type === 'working' && memory.scope === projectScope(DEMO_PROJECT_SLUG)) {
      vault.replaceProjectContent(
        { project: DEMO_PROJECT_SLUG, expected_revision: null, content: memory.content, source: 'demo', ...(memory.metadata ? { metadata: memory.metadata } : {}) },
        { actor: 'owner' },
      );
    } else {
      vault.remember(memory);
    }
  }
}

export const DEMO_MEMORIES: RememberInput[] = [
  {
    content:
      'I prefer plain language over jargon. When something is uncertain, say so directly instead of hedging.',
    type: 'identity',
    scope: 'personal',
    source: 'demo',
    confidence: 1.0,
  },
  {
    content:
      'My AI memory should stay private by default. Nothing leaves my device unless I explicitly share a scope.',
    type: 'semantic',
    scope: 'personal',
    source: 'demo',
    confidence: 1.0,
  },
  {
    content:
      'To brew my usual pour-over: 22 g of coffee, 360 g of water at about 96 C, poured in three stages over roughly three minutes.',
    type: 'procedural',
    scope: 'personal',
    source: 'demo',
    confidence: 0.9,
  },
  {
    content:
      'Working on a side project called Lantern, a note-taking app. Current focus is the offline sync layer.',
    type: 'working',
    scope: 'work',
    source: 'demo',
    confidence: 0.8,
  },
  {
    content:
      'Read "The Left Hand of Darkness" last month and loved it. Looking for more character-driven science fiction next.',
    type: 'episodic',
    scope: 'personal',
    source: 'demo',
    confidence: 1.0,
  },
  {
    content:
      'Prefer TypeScript for new projects, and lean toward small, well-audited dependencies over large frameworks.',
    type: 'semantic',
    scope: 'work',
    source: 'demo',
    confidence: 0.95,
  },
  {
    content:
      'Met Dana at the local trail cleanup in April; they run the weekend hiking group and know the coastal routes well.',
    type: 'episodic',
    scope: 'personal',
    source: 'demo',
    confidence: 0.85,
  },
];
