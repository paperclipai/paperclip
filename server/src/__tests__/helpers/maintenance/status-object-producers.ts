import assert from 'node:assert/strict';
import type { InstanceExperimentalSettingsWithManaged } from '@paperclipai/shared';
import { createServer } from 'node:http';
import type { startMaintenanceServer } from './server-harness.js';
type Server = Awaited<ReturnType<typeof startMaintenanceServer>>;
async function assertManagedOwnerFeature(server: Server, chosen: 'enableExternalObjects') {
  const settings = await server.api<InstanceExperimentalSettingsWithManaged>('GET', '/instance/settings/experimental');
  assert.equal(settings[chosen], true);
  assert.equal(settings.managedKeys?.[chosen], undefined);
}
export function statusObjectGitHubBoundary() {
  let revision = 1;
  const requests: Array<{ at: number; path: string }> = [];
  const server = createServer((request, response) => {
    requests.push({ at: Date.now(), path: request.url ?? '' });
    const body = request.url === '/repos/acme/sleep-object'
      ? { id: 731, full_name: 'acme/sleep-object', private: false, owner: { login: 'acme' } }
      : request.url === '/repos/acme/sleep-object/issues/7'
        ? { id: 732, number: 7, title: `Useful GitHub object revision ${revision}`, state: 'open',
          html_url: 'https://github.com/acme/sleep-object/issues/7', updated_at: new Date().toISOString(), labels: [] }
        : undefined;
    response.setHeader('Content-Type', 'application/json');
    response.statusCode = body ? 200 : 404;
    response.end(JSON.stringify(body ?? { message: 'Unexpected owned GitHub path' }));
  });
  return { server, requests, revision(value: number) { assert(Number.isSafeInteger(value) && value > revision); revision = value; } };
}
export async function prepareGitHubObject(server: Server, companyId: string) {
  await assertManagedOwnerFeature(server, 'enableExternalObjects');
  const issue = await server.api<{ id: string; companyId: string; description: string | null }>('POST', `/companies/${companyId}/issues`, {
    title: 'Track the ordinary supported GitHub issue', status: 'todo', priority: 'medium',
  });
  assert.equal(issue.companyId, companyId);
  assert(!issue.description?.includes('https://github.com/acme/sleep-object/issues/7'));
  return { issueId: issue.id, async addReference() {
    const description = 'Reference https://github.com/acme/sleep-object/issues/7';
    const updated = await server.api<{ id: string; companyId: string; description: string }>('PATCH', `/issues/${issue.id}`, { description });
    assert.equal(updated.id, issue.id);
    assert.equal(updated.companyId, companyId);
    assert.equal(updated.description, description);
    return updated;
  } };
}
