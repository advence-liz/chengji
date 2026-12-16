import { describe, expect, it } from 'vitest';
import { parseAffectedArgs, planAffected } from '../scripts/affected.ts';

describe('affected test selection', () => {
  it('maps the assistant UI to its conversation browser journeys without running unrelated specs', () => {
    const plan = planAffected(['apps/web/src/assistant.tsx']);
    expect(plan.relatedSources).toEqual(['apps/web/src/assistant.tsx']);
    expect(plan.unitFiles).toEqual([]);
    expect(new Set(plan.e2eSpecs)).toEqual(new Set([
      'tests/e2e/agent.spec.ts',
      'tests/e2e/background-tasks.spec.ts',
      'tests/e2e/chat-workers.spec.ts',
      'tests/e2e/conversation-controls.spec.ts',
      'tests/e2e/conversations.spec.ts',
      'tests/e2e/markdown-chat.spec.ts',
      'tests/e2e/memory.spec.ts',
      'tests/e2e/schedule-verification.spec.ts',
      'tests/e2e/streaming-chat.spec.ts',
      'tests/e2e/workspace-agent.spec.ts',
    ]));
  });

  it('runs every browser spec when shared layout styles change', () => {
    const plan = planAffected(['apps/web/src/styles.css']);
    expect(plan.e2eSpecs).toHaveLength(17);
    expect(plan.e2eSpecs).toContain('tests/e2e/workbench.spec.ts');
    expect(plan.e2eSpecs).toContain('tests/e2e/triage.spec.ts');
  });

  it('selects changed tests and fixtures directly', () => {
    const specPlan = planAffected(['tests/e2e/library.spec.ts']);
    expect(specPlan.e2eSpecs).toEqual(['tests/e2e/library.spec.ts']);
    expect(specPlan.unitFiles).toEqual([]);
    expect(specPlan.relatedSources).toEqual([]);

    const unitPlan = planAffected(['apps/web/src/save-queue.test.ts']);
    expect(unitPlan.unitFiles).toEqual(['apps/web/src/save-queue.test.ts']);
    expect(unitPlan.relatedSources).toEqual([]);
    expect(unitPlan.e2eSpecs).toEqual([]);

    const fixturePlan = planAffected(['tests/fixtures/streaming-worker-model.ts']);
    expect(fixturePlan.e2eSpecs).toEqual(['tests/e2e/markdown-chat.spec.ts', 'tests/e2e/streaming-chat.spec.ts']);
    expect(fixturePlan.relatedSources).toEqual(['tests/fixtures/streaming-worker-model.ts']);
  });

  it('maps documentation, mobile and tooling changes to the right checks', () => {
    const docs = planAffected(['doc/guide/assistant.md']);
    expect(docs.unitFiles).toEqual(['tests/docs-site.test.ts']);
    expect(docs.e2eSpecs).toEqual([]);

    const mobile = planAffected(['apps/mobile/App.tsx']);
    expect(mobile.e2eSpecs).toEqual([]);
    expect(mobile.relatedSources).toEqual([]);
    expect(mobile.notes.join('\n')).toContain('maintain check mobile');

    const tooling = planAffected(['playwright.config.ts']);
    expect(tooling.unitFiles).toEqual(['tests/e2e-parallel.test.ts', 'tests/portability.test.ts']);
    expect(tooling.e2eSpecs).toEqual([]);
  });

  it('falls back to all browser journeys for unmapped application source with an explicit note', () => {
    const plan = planAffected(['apps/web/src/api.ts']);
    expect(plan.relatedSources).toEqual(['apps/web/src/api.ts']);
    expect(plan.e2eSpecs).toHaveLength(17);
    expect(plan.notes.join('\n')).toContain('api.ts');
  });

  it('parses bounded execution options', () => {
    expect(parseAffectedArgs(['--dry-run', '--base', 'origin/main', '--unit-only', '--no-checks'])).toEqual({ base: 'origin/main', dryRun: true, unitOnly: true, e2eOnly: false, checks: false });
    expect(parseAffectedArgs([])).toEqual({ base: 'HEAD', dryRun: false, unitOnly: false, e2eOnly: false, checks: true });
    expect(() => parseAffectedArgs(['--unit-only', '--e2e-only'])).toThrow(/不能同时/);
    expect(() => parseAffectedArgs(['--unknown'])).toThrow(/未知参数/);
  });
});
