/**
 * Learning Charging Engine M1 with the flag at its default (off): the
 * endpoints don't exist for anyone, admins included.
 */
import { startApi, TestApi } from './support/app';
import { adminToken, call, provision, signup } from './support/http';

let t: TestApi;
let admin: string;

beforeAll(async () => {
  // Not set at all: the default must be off.
  delete process.env.INTELLIGENCE_FEATURE_VIEW_ENABLED;
  t = await startApi();
  admin = await adminToken(t.api);
});
afterAll(() => t.close());

it('answers 404 to admins while INTELLIGENCE_FEATURE_VIEW_ENABLED is not "true"', async () => {
  const owner = await signup(t.api, 'intel-off');
  const p = await provision(t.api, admin, owner.user.id);
  for (const path of ['hours', 'quality']) {
    const r = await call(
      t.api,
      'GET',
      `/admin/intelligence/sites/${p.site.id}/${path}`,
      { token: admin },
    );
    expect(r.status).toBe(404);
  }
  // Customers are still refused by role first.
  const r = await call(
    t.api,
    'GET',
    `/admin/intelligence/sites/${p.site.id}/hours`,
    { token: owner.token },
  );
  expect(r.status).toBe(403);
});
