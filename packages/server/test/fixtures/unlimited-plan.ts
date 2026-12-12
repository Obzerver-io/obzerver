// For tests of features rather than plans: a stand-in for Obzerver Plus with no limits, so a test can make more
// projects, SLOs or status pages, or keep more history, than Free allows. Plans are tested in plan.test.ts.
export const UNLIMITED_PLAN = {
  name: 'test-unlimited', version: 'test',
  activate: () => ({ tier: 'plus', licensee: 'Tests', expires: null, limits: { accounts: null, projects: null, slosPerProject: null, statusPagesPerProject: null, historyDays: 3650, statusBranding: true } }),
} as never;
