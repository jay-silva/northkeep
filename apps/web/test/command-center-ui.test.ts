import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'),
  'utf8',
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

describe('Command Center UI (M2)', () => {
  it('compiles client script cleanly', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  it('renders Today / Agent Pulse, Privacy Shield, Omnibar, and Quick Capture HUD surfaces', () => {
    expect(html).toContain('data-view="today"');
    expect(html).toContain('id="view-today"');
    expect(html).toContain('id="privacyShieldCard"');
    expect(html).toContain('id="pulseProposalsCard"');
    expect(html).toContain('id="pulseFeedList"');
    expect(html).toContain('id="omnibarTrigger"');
    expect(html).toContain('id="omnibarOverlay"');
    expect(html).toContain('id="quickCaptureBtn"');
    expect(html).toContain('id="quickCaptureOverlay"');
    expect(html).toContain('body.hud-capture');
    expect(html).toContain('id="liveDot"');
    expect(html).toContain('id="liveToast"');
  });

  it('wires /api/events SSE stream, /api/pulse, /api/omnibar, and proposal accept/dismiss endpoints', () => {
    expect(script).toContain('/api/events');
    expect(script).toContain("api('/api/pulse')");
    expect(script).toContain("'/api/omnibar?q='");
    expect(script).toContain("'/api/pages/proposals/accept'");
    expect(script).toContain("'/api/pages/proposals/dismiss'");
    expect(script).toContain('function connectLiveEvents()');
  });
});
