import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBackgroundWorkerJob,
  deployBackgroundWorkerJob,
} from './deploy-background-worker-v2.mjs';

const validEnv = {
  GCP_PROJECT_ID: 'grapit-491806',
  GCP_REGION: 'asia-northeast3',
  AR_REPO: 'grabit',
  API_SERVICE: 'grabit-api',
  BACKGROUND_WORKER_JOB: 'grabit-background-worker',
  DEPLOY_SHA: '5e2f263d0875a7688a16edfba012f49b26015a3e',
  VALKEY_MODE: 'standalone',
  CLOUD_RUN_WEB_URL: 'https://heygrabit.com',
  PAYPAL_KRW_USD_RATE: '0.00068',
  DB_POOL_MAX: '2',
  CLOUD_SQL_CONNECTION_NAME: 'grapit-491806:asia-northeast3:grabit-db-managed-demo',
};

test('renders one bounded v2 Job with secret references and managed-demo settings', () => {
  const job = buildBackgroundWorkerJob(validEnv);
  const task = job.template.template;
  const container = task.containers[0];

  assert.equal(
    container.image,
    'asia-northeast3-docker.pkg.dev/grapit-491806/grabit/grabit-api:5e2f263d0875a7688a16edfba012f49b26015a3e',
  );
  assert.equal(container.resources.cpuIdle, false);
  assert.equal(task.maxRetries, 1);
  assert.equal(task.timeout, '120s');
  assert.deepEqual(task.volumes[0].cloudSqlInstance.instances, [
    'grapit-491806:asia-northeast3:grabit-db-managed-demo',
  ]);

  const redisUrl = container.env.find(({ name }) => name === 'REDIS_URL');
  assert.deepEqual(container.env.find(({ name }) => name === 'TOSS_FOREIGN_EASY_PAY_LOOKUP_SECRET_KEY')?.valueSource.secretKeyRef,
    { secret: 'toss-foreign-easy-pay-lookup-secret-key', version: 'latest' });
  assert.deepEqual(redisUrl, {
    name: 'REDIS_URL',
    valueSource: {
      secretKeyRef: {
        secret: 'redis-url',
        version: 'latest',
      },
    },
  });
  assert.equal(container.env.find(({ name }) => name === 'VALKEY_MODE').value, 'standalone');
  assert.equal(container.env.find(({ name }) => name === 'DB_POOL_MAX').value, '2');
  assert.equal(
    container.env.find(({ name }) => name === 'BACKGROUND_PROCESSING_ENABLED').value,
    'true',
  );
});

test('passes pg-boss and session limits to the worker only when set (u18a → u20 handoff)', () => {
  const envNames = (env) =>
    buildBackgroundWorkerJob(env).template.template.containers[0].env.map(({ name }) => name);
  const unset = envNames({ ...validEnv, RUNTIME_DB_STATEMENT_TIMEOUT_MS: '' });
  for (const name of ['PGBOSS_POOL_MAX', 'DB_STATEMENT_TIMEOUT_MS', 'DB_APPLICATION_NAME']) {
    assert.ok(!unset.includes(name), `${name} keeps the worker code default`);
  }

  const container = buildBackgroundWorkerJob({
    ...validEnv,
    RUNTIME_PGBOSS_POOL_MAX: '3',
    RUNTIME_PGBOSS_START_MAX_ATTEMPTS: '5',
    RUNTIME_DB_STATEMENT_TIMEOUT_MS: '30000',
    RUNTIME_DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: '120000',
    RUNTIME_SMS_ALLOWED_COUNTRIES: 'KR',
    RUNTIME_PAYMENT_HANDOFF_ABANDON_SWEEP_ENABLED: 'false',
  }).template.template.containers[0];
  const value = (name) => container.env.find((entry) => entry.name === name)?.value;
  assert.equal(value('PGBOSS_POOL_MAX'), '3');
  assert.equal(value('PGBOSS_START_MAX_ATTEMPTS'), '5');
  assert.equal(value('DB_STATEMENT_TIMEOUT_MS'), '30000');
  assert.equal(value('DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS'), '120000');
  assert.equal(value('SMS_ALLOWED_COUNTRIES'), undefined);
  // The staged abandoned-handoff rollout survives Job redeploys (the spec is rebuilt each time).
  assert.equal(value('PAYMENT_HANDOFF_ABANDON_SWEEP_ENABLED'), 'false');

  assert.throws(
    () => buildBackgroundWorkerJob({ ...validEnv, RUNTIME_DB_STATEMENT_TIMEOUT_MS: '30s' }),
    /RUNTIME_DB_STATEMENT_TIMEOUT_MS must be an integer/,
  );
});

test('an API pool increase does not enlarge an explicitly bounded worker pool', () => {
  const container = buildBackgroundWorkerJob({
    ...validEnv, DB_POOL_MAX: '5', WORKER_DB_POOL_MAX: '2',
  }).template.template.containers[0];
  assert.equal(container.env.find(({ name }) => name === 'DB_POOL_MAX').value, '2');
  for (const value of ['', '0', 'not-a-number']) {
    assert.throws(() => buildBackgroundWorkerJob({ ...validEnv, WORKER_DB_POOL_MAX: value }), /WORKER_DB_POOL_MAX/);
  }
});

test('uses the shared BOOKING_ENABLED gate instead of a hardcoded true', () => {
  const envValue = (env) =>
    buildBackgroundWorkerJob(env)
      .template.template.containers[0].env.find(({ name }) => name === 'BOOKING_ENABLED').value;

  assert.equal(envValue({ ...validEnv, BOOKING_ENABLED: 'false' }), 'false');
  assert.equal(envValue({ ...validEnv, BOOKING_ENABLED: 'true' }), 'true');
  // Unset keeps the historical production behaviour.
  assert.equal(envValue(validEnv), 'true');
  assert.throws(
    () => buildBackgroundWorkerJob({ ...validEnv, BOOKING_ENABLED: 'flase' }),
    /BOOKING_ENABLED must be exactly "true" or "false"/,
  );
});

test('binds the domestic individual API secret only for the enabled escrow worker', () => {
  const env = enabled => buildBackgroundWorkerJob({ ...validEnv, TOSS_ESCROW_DELIVERY_ENABLED: enabled })
    .template.template.containers[0].env;
  assert.equal(env('false').some(item => item.name === 'TOSS_ESCROW_SECRET_KEY'), false);
  assert.equal(env('true').find(item => item.name === 'TOSS_ESCROW_SECRET_KEY').valueSource.secretKeyRef.secret, 'toss-escrow-secret-key');
  assert.equal(env('true').find(item => item.name === 'TOSS_ESCROW_DELIVERY_ENABLED').value, 'true');
});

test('rejects drift-prone or unsafe deployment inputs', () => {
  assert.throws(
    () => buildBackgroundWorkerJob({ ...validEnv, VALKEY_MODE: 'pico' }),
    /VALKEY_MODE must be cluster or standalone/,
  );
  assert.throws(
    () => buildBackgroundWorkerJob({ ...validEnv, CLOUD_RUN_WEB_URL: 'https://heygrabit.com/path' }),
    /CLOUD_RUN_WEB_URL must be an HTTPS origin/,
  );
  assert.throws(
    () => buildBackgroundWorkerJob({ ...validEnv, CLOUD_SQL_CONNECTION_NAME: 'other:region:db' }),
    /CLOUD_SQL_CONNECTION_NAME must match/,
  );
});

test('allows validate and apply patches to recreate a missing Job', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const expectedImage = buildBackgroundWorkerJob(validEnv).template.template.containers[0].image;

  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method ?? 'GET' });
    const body = options.method === 'PATCH'
      ? { name: 'operations/test', done: true }
      : {
          template: {
            template: {
              containers: [{ image: expectedImage }],
            },
          },
        };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    await deployBackgroundWorkerJob({
      ...validEnv,
      GOOGLE_OAUTH_ACCESS_TOKEN: 'test-token',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  const patchRequests = requests.filter(({ method }) => method === 'PATCH');
  assert.equal(patchRequests.length, 2);
  for (const { url } of patchRequests) {
    assert.equal(new URL(url).searchParams.get('allowMissing'), 'true');
  }
  assert.equal(new URL(patchRequests[0].url).searchParams.get('validateOnly'), 'true');
  assert.equal(new URL(patchRequests[1].url).searchParams.has('validateOnly'), false);
});
