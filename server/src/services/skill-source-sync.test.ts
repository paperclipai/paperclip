import { describe, expect, it } from 'vitest';
import { matchesBindingSourceRef, selectBindingSource } from './skill-source-sync.js';

describe('binding source default-branch matching', () => {
  it('matches exact tracking refs regardless of access scope or enabled state', () => {
    expect(matchesBindingSourceRef({ trackingRef: 'HEAD', accessScope: 'projects', enabled: false }, 'HEAD', 'main')).toBe(true);
    expect(matchesBindingSourceRef({ trackingRef: 'release', accessScope: 'teams', enabled: true }, 'release', 'main')).toBe(true);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'company', enabled: false }, 'main', 'main')).toBe(true);
  });

  it('cross-matches HEAD and the default branch only for enabled company sources', () => {
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'company', enabled: true }, 'HEAD', 'main')).toBe(true);
    expect(matchesBindingSourceRef({ trackingRef: 'HEAD', accessScope: 'company', enabled: true }, 'main', 'main')).toBe(true);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'company', enabled: false }, 'HEAD', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'projects', enabled: true }, 'HEAD', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'HEAD', accessScope: 'projects', enabled: true }, 'main', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'teams', enabled: true }, 'HEAD', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'company', enabled: true }, 'release', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'release', accessScope: 'company', enabled: true }, 'HEAD', 'main')).toBe(false);
    expect(matchesBindingSourceRef({ trackingRef: 'main', accessScope: 'company', enabled: true }, 'HEAD', '')).toBe(false);
  });

  it('prefers exact ref matches over enabled company default-branch sources regardless of candidate order', () => {
    const companyMain = { id: 'company-main', trackingRef: 'main', accessScope: 'company' as const, enabled: true };
    const projectHead = { id: 'project-head', trackingRef: 'HEAD', accessScope: 'projects' as const, enabled: true };
    const companyHead = { id: 'company-head', trackingRef: 'HEAD', accessScope: 'company' as const, enabled: true };
    const projectMain = { id: 'project-main', trackingRef: 'main', accessScope: 'projects' as const, enabled: true };

    expect(selectBindingSource([companyMain, projectHead], 'HEAD', 'main')?.id).toBe('project-head');
    expect(selectBindingSource([projectHead, companyMain], 'HEAD', 'main')?.id).toBe('project-head');
    expect(selectBindingSource([companyHead, projectMain], 'main', 'main')?.id).toBe('project-main');
    expect(selectBindingSource([projectMain, companyHead], 'main', 'main')?.id).toBe('project-main');
  });

  it('falls back to enabled company default-branch sources and ignores ineligible candidates', () => {
    const companyMain = { id: 'company-main', trackingRef: 'main', accessScope: 'company' as const, enabled: true };
    const companyHead = { id: 'company-head', trackingRef: 'HEAD', accessScope: 'company' as const, enabled: true };
    const disabledMain = { id: 'disabled-main', trackingRef: 'main', accessScope: 'company' as const, enabled: false };
    const projectMain = { id: 'project-main', trackingRef: 'main', accessScope: 'projects' as const, enabled: true };
    const teamMain = { id: 'team-main', trackingRef: 'main', accessScope: 'teams' as const, enabled: true };

    expect(selectBindingSource([companyMain], 'HEAD', 'main')?.id).toBe('company-main');
    expect(selectBindingSource([companyHead], 'main', 'main')?.id).toBe('company-head');
    expect(selectBindingSource([disabledMain, projectMain, teamMain], 'HEAD', 'main')).toBeUndefined();
    expect(selectBindingSource([companyMain], 'release', 'main')).toBeUndefined();
  });
});
