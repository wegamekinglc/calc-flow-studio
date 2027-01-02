import { manage, closeProject, monitor } from './workspace';
import { expect, test, type APIRequestContext } from '@playwright/test';

interface JobRecord {
  id: string;
  project_id: string;
  status: string;
  error_code: string | null;
  reason_code: string | null;
  error: string | null;
  created_at: string;
}

async function latestJob(request: APIRequestContext, projectId: string): Promise<JobRecord | undefined> {
  const listed = await request.get(jobsUrl);
  const jobs = (await listed.json()) as JobRecord[];
  return jobs
    .filter((job) => job.project_id === projectId)
    .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
}
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { deleteWithLaunchToken, postWithLaunchToken } from './session';

const projectsUrl = 'http://127.0.0.1:8765/api/v3/projects';
const jobsUrl = 'http://127.0.0.1:8765/api/v3/jobs';

// The constrained headless renderer otherwise stalls Playwright's stability check.
test.use({
  launchOptions: {
    args: ['--disable-gpu', '--disable-software-rasterizer'],
  },
});

const timestampSchema = [
  { name: 'account_id', data_type: 'string', nullable: false },
  { name: 'event_time', data_type: 'timestamp[us]', nullable: false },
];

const joinOutputSchema = [
  { name: 'left__account_id', data_type: 'string', nullable: false },
  { name: 'left__event_time', data_type: 'timestamp[us]', nullable: false },
  { name: 'right__account_id', data_type: 'string', nullable: false },
  { name: 'right__event_time', data_type: 'timestamp[us]', nullable: false },
];

const fixtureDirectory = resolve('test-results', 'stream-join');

// The backend keys durable worker state by project, so every test process
// uses fresh project IDs: restarted suites must not resume a previous
// run's committed source cursors.
const runTag = `${process.pid}`;

function line(key: string, millis: number): string {
  const seconds = Math.floor(millis / 1000);
  const micros = (millis % 1000) * 1000;
  const stamp = `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.${String(micros).padStart(6, '0')}Z`;
  return `{"account_id":"${key}","event_time":"${stamp}"}`;
}

interface JoinFixture {
  id: string;
  maxMatchesPerBatch: number;
  rowsPerSide: number;
  checkpointIntervalMs: number;
}

async function writeJoinInputs(rowsPerSide: number): Promise<{
  leftPath: string;
  rightPath: string;
}> {
  const leftPath = resolve(fixtureDirectory, 'left.json');
  const rightPath = resolve(fixtureDirectory, 'right.json');
  const leftLines: string[] = [];
  const rightLines: string[] = [];
  for (let index = 0; index < rowsPerSide; index += 1) {
    // `a` rows pair inside [95ms, 105ms]; `b` rows inside [40ms, 50ms].
    leftLines.push(line('a', 95 + index), line('b', 40 + index));
    rightLines.push(line('a', 100 + index), line('b', 50 + index));
  }
  await writeFile(leftPath, `${leftLines.join('\n')}\n`, 'utf8');
  await writeFile(rightPath, `${rightLines.join('\n')}\n`, 'utf8');
  return { leftPath, rightPath };
}

function streamJoinProject(fixture: JoinFixture, leftPath: string, rightPath: string) {
  return {
    format_version: 3,
    id: fixture.id,
    name: 'Stream Join E2E',
    description: 'A saved bounded event-time Join graph with a tumbling window.',
    runtime: {
      mode: 'stream',
      options: { checkpoint_interval_ms: fixture.checkpointIntervalMs },
    },
    graph: {
      name: 'stream-join-e2e',
      nodes: [
        {
          id: 'match',
          operator: {
            kind: 'stream_join',
            spec: {
              join_type: 'inner',
              left_keys: ['account_id'],
              right_keys: ['account_id'],
              left_event_time: 'event_time',
              right_event_time: 'event_time',
              bounds: { before_micros: 0, after_micros: 10_000 },
              limits: {
                max_state_rows_per_side: 100_000,
                max_state_bytes_per_side: 134_217_728,
                max_matches_per_input_batch: fixture.maxMatchesPerBatch,
              },
              left_prefix: 'left',
              right_prefix: 'right',
            },
          },
          input_ports: [
            {
              name: 'left',
              kind: 'table',
              required: true,
              schema: timestampSchema,
            },
            {
              name: 'right',
              kind: 'table',
              required: true,
              schema: timestampSchema,
            },
          ],
          output_ports: [],
          position: { x: 320, y: 160 },
        },
        {
          id: 'agg',
          operator: {
            kind: 'window',
            spec: {
              event_time_column: 'left__event_time',
              group_by: [],
              geometry: { kind: 'tumbling', size_micros: 10_000 },
              aggregates: [{ function: 'count', column: 'left__event_time', output: 'pairs' }],
            },
          },
          input_ports: [
            {
              name: 'input',
              kind: 'table',
              required: true,
              schema: joinOutputSchema,
            },
          ],
          output_ports: [],
          position: { x: 600, y: 160 },
        },
      ],
      edges: [
        {
          source_node: 'match',
          source_port: 'output',
          target_node: 'agg',
          target_port: 'input',
        },
      ],
    },
    sources: [
      {
        binding: 'left',
        connector: {
          provider: 'calc-flow-connectors',
          name: 'file',
          version: '2.0.0',
        },
        options: { path: leftPath, format: 'json', schema: timestampSchema },
        watermark: {
          policy: 'bounded_out_of_orderness',
          column: 'event_time',
          delay_ms: 1,
          emit_interval_ms: 1,
        },
        schema: timestampSchema,
      },
      {
        binding: 'right',
        connector: {
          provider: 'calc-flow-connectors',
          name: 'file',
          version: '2.0.0',
        },
        options: { path: rightPath, format: 'json', schema: timestampSchema },
        watermark: {
          policy: 'bounded_out_of_orderness',
          column: 'event_time',
          delay_ms: 1,
          emit_interval_ms: 1,
        },
        schema: timestampSchema,
      },
    ],
    sinks: [
      {
        binding: 'output',
        connector: {
          provider: 'calc-flow-connectors',
          name: 'file',
          version: '2.0.0',
        },
        options: {
          path: resolve(fixtureDirectory, `${fixture.id}-sink`),
          output: 'results',
        },
        delivery: 'at_least_once',
      },
    ],
    state: {
      root: resolve(fixtureDirectory, `${fixture.id}-state`),
      retention: 3,
    },
  };
}

async function resetProject(
  request: APIRequestContext,
  fixture: JoinFixture,
): Promise<{ leftPath: string; rightPath: string }> {
  await mkdir(fixtureDirectory, { recursive: true });
  await rm(resolve(fixtureDirectory, `${fixture.id}-sink`), {
    recursive: true,
    force: true,
  });
  await rm(resolve(fixtureDirectory, `${fixture.id}-state`), {
    recursive: true,
    force: true,
  });
  const deleted = await deleteWithLaunchToken(request, `${projectsUrl}/${fixture.id}`);
  expect([204, 404]).toContain(deleted.status());
  const paths = await writeJoinInputs(fixture.rowsPerSide);
  const created = await postWithLaunchToken(request, projectsUrl, {
    data: streamJoinProject(fixture, paths.leftPath, paths.rightPath),
  });
  expect(created.status()).toBe(201);
  return paths;
}

test.describe('stream Join studio workflow', () => {
  test.afterEach(async ({ request }) => {
    for (const id of [
      `stream_join_edit_${runTag}`,
      `stream_join_run_${runTag}`,
      `stream_join_fail_${runTag}`,
      `stream_join_poll_${runTag}`,
    ]) {
      await deleteWithLaunchToken(request, `${projectsUrl}/${id}`);
    }
  });

  test('edits, validates, saves, and reloads the saved Join->Window graph', async ({ page, request }) => {
    const fixture: JoinFixture = {
      id: `stream_join_edit_${runTag}`,
      maxMatchesPerBatch: 1_000_000,
      rowsPerSide: 2,
      checkpointIntervalMs: 60_000,
    };
    await resetProject(request, fixture);

    await page.goto('/');
    const project = page.getByLabel('选择指标', { exact: true });
    // Selecting throws when the saved project is missing from the picker.
    await manage(page);
    await project.selectOption(`stream_join_edit_${runTag}`);
    await manage(page);
    await expect(project).toHaveValue(`stream_join_edit_${runTag}`);
    await closeProject(page);

    const inspector = page.locator('aside.inspector');
    const joinNode = page.locator('.react-flow__node').filter({ hasText: 'match' }).first();
    await expect(joinNode).toBeVisible({ timeout: 10_000 });
    await joinNode.click();
    await expect(inspector.getByRole('heading', { name: '限定事件时间范围的关联' })).toBeVisible();
    await expect(inspector.getByLabel('左侧关联键')).toHaveValue('account_id');
    await expect(inspector.getByLabel('右侧事件时间列')).toHaveValue('event_time');

    // Creation coverage: the toolbox stream Join button adds a fresh node the
    // inspector can edit, and deleting it restores the saved graph.
    await page.getByRole('button', { name: /时序关联/i }).scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: /时序关联/i }).click();
    await expect(inspector.getByLabel('左侧关联键')).toHaveValue('');
    await inspector.getByLabel('左侧关联键').fill('account_id');
    await expect(inspector.getByLabel('左侧关联键')).toHaveValue('account_id');
    await page.getByRole('button', { name: '删除节点' }).click();
    await expect(
      page.locator('.react-flow__node:has(.calculation-node:not(.stream):not(.result))'),
    ).toHaveCount(2);

    await page.getByRole('button', { name: '校验', exact: true }).click();
    await expect(page.getByText('计算图编译通过')).toBeVisible();

    // Pointing the event-time column at a missing field is rejected by the
    // strict raw document contract before any typed normalization.
    await expect(joinNode).toBeVisible({ timeout: 10_000 });
    await joinNode.click();
    await inspector.getByLabel('左侧事件时间列').fill('missing_at');
    await page.getByRole('button', { name: '仅校验草稿' }).click();
    const dock = page.locator('.lab-console');
    await expect(dock).toContainText('left_event_time');
    await page.locator('.react-flow__node').filter({ hasText: 'agg' }).first().click();
    await dock.getByRole('button', { name: '定位 match' }).click();
    await expect(inspector.getByLabel('左侧事件时间列')).toHaveValue('missing_at');
    await page.getByRole('button', { name: '校验', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('stored document is invalid');
    await expect(page.getByRole('status')).toContainText('left_event_time');

    await inspector.getByLabel('左侧事件时间列').fill('event_time');
    await page.getByRole('button', { name: '保存' }).click();
    await expect(page.getByRole('status')).toHaveText('指标已保存');

    const saved = await request.get(`${projectsUrl}/${fixture.id}`);
    expect(saved.ok()).toBeTruthy();
    const document = await saved.json();
    expect(document.graph.nodes[0].operator.kind).toBe('stream_join');
    expect(document.graph.nodes[1].operator.kind).toBe('window');
    expect(document.graph.edges).toEqual([
      {
        source_node: 'match',
        source_port: 'output',
        target_node: 'agg',
        target_port: 'input',
      },
    ]);
    expect(document.sources.map((source: { binding: string }) => source.binding)).toEqual(['left', 'right']);

    await page.reload();
    await manage(page);
    await project.selectOption(`stream_join_edit_${runTag}`);
    await manage(page);
    await expect(project).toHaveValue(`stream_join_edit_${runTag}`);
    await closeProject(page);
    await expect(joinNode).toBeVisible({ timeout: 10_000 });
    await joinNode.click();
    await expect(inspector.getByLabel('右侧关联键')).toHaveValue('account_id');
    await expect(inspector.getByLabel('向前范围（微秒）')).toHaveValue('0');

    await deleteWithLaunchToken(request, `${projectsUrl}/${fixture.id}`);
  });

  test('runs the Join->Window job and observes join metrics and sink output', async ({ page, request }) => {
    const fixture: JoinFixture = {
      id: `stream_join_run_${runTag}`,
      maxMatchesPerBatch: 1_000_000,
      rowsPerSide: 2,
      checkpointIntervalMs: 60_000,
    };
    await resetProject(request, fixture);

    await page.goto('/');
    await expect(page.getByRole('button', { name: '运行配置' })).toBeVisible();
    const project = page.getByLabel('选择指标', { exact: true });
    await manage(page);
    await project.selectOption(fixture.id);

    const start = page.getByRole('button', { name: '启动任务' });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    const metrics = page.getByRole('region', { name: '流处理任务指标' });
    await expect(metrics).toBeVisible({ timeout: 20_000 });
    await expect(metrics.getByText('已完成', { exact: true })).toBeVisible({
      timeout: 20_000,
    });

    const samples = page.getByRole('article', { name: 'Join · match' });
    await expect(samples.getByRole('table', { name: '左侧' })).toBeVisible();
    await expect(samples.getByRole('table', { name: '右侧' })).toBeVisible();
    await expect(samples.getByText('保留行')).toHaveCount(2);

    // Join metrics reach the job document through the real worker; the
    // started run is the newest one for the project.
    const joinJob = await latestJob(request, fixture.id);
    expect(joinJob).toBeTruthy();
    expect(joinJob?.status).toBe('completed');
    expect(joinJob?.error_code).toBeNull();
    expect(joinJob?.reason_code).toBeNull();

    // Every legal pair reached the tumbling window: the sink wrote window
    // results instead of dropping them as late (spec AC5/AC7 Playwright row).
    await expect
      .poll(async () => {
        const sinkRoot = resolve(fixtureDirectory, `${fixture.id}-sink`);
        // Test-local output directory, not request-influenced; the
        // non-literal-fs-filename audit targets production path traversal.
        const entries = await readdir(sinkRoot, { recursive: true });
        return entries.filter((entry) => String(entry).endsWith('.parquet')).length;
      })
      .toBeGreaterThan(0);

    // The replayed job event stream carries the Join node's payload-free
    // metrics and the terminal shutdown event for the completed run.
    const events = await request.get(`${jobsUrl}/${joinJob?.id}/events`, {
      headers: { 'Last-Event-ID': '0' },
    });
    expect(events.ok()).toBeTruthy();
    const stream = await events.text();
    expect(stream).toContain('event: progress');
    expect(stream).toContain('event: terminal');
    expect(stream).toContain('"stream_joins"');
    expect(stream).toContain('"emitted_match_rows"');

    await deleteWithLaunchToken(request, `${projectsUrl}/${fixture.id}`);
  });

  test('marks disconnected samples stale, keeps them at completion and clears them on restart', async ({
    page,
    request,
  }) => {
    const projectId = `stream_join_poll_${runTag}`;
    await resetProject(request, {
      id: projectId,
      maxMatchesPerBatch: 1000,
      rowsPerSide: 1,
      checkpointIntervalMs: 60_000,
    });
    const job = {
      id: 'first',
      project_id: projectId,
      status: 'running',
      created_at: '2026-01-01T00:00:00Z',
      started_at: '2026-01-01T00:00:01Z',
      finished_at: null,
      error: null,
      error_code: null,
      reason_code: null,
    };
    const completed = { ...job, status: 'completed', finished_at: '2026-01-01T00:00:07Z' };
    let finish = false;
    await page.addInitScript(() => {
      // Chromium adds Last-Event-ID after route interception. Observe the IDs
      // delivered by each native EventSource through reconnect and close.
      window.EventSource = class extends EventSource {
        private readonly ids: string[] = [];
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          for (const type of ['progress', 'terminal']) {
            this.addEventListener(type, (event) => {
              if (event instanceof MessageEvent) this.ids.push(event.lastEventId);
            });
          }
        }
        close() {
          sessionStorage.setItem('closed:' + new URL(this.url).pathname, this.ids.join(','));
          super.close();
        }
      };
    });
    await page.route('**/api/v3/jobs', (route) =>
      route.fulfill({
        json: route.request().method() === 'GET' ? [] : finish ? { ...job, id: 'second' } : job,
      }),
    );
    await page.route('**/api/v3/jobs/*/outputs', (route) => route.fulfill({ json: { outputs: {} } }));
    await page.route('**/api/v3/jobs/first/checkpoint-usage', (route) => route.fulfill({
      json: {
        status: 'available', sampled_at: new Date(Date.now() - 60_000).toISOString(),
        used_bytes: '80000000', limit_bytes: '100000000',
      },
    }));
    await page.route('**/api/v3/jobs/first', (route) => route.fulfill({ json: finish ? completed : job }));
    await page.route('**/api/v3/jobs/second', (route) => route.fulfill({ json: { ...completed, id: 'second' } }));
    await page.route('**/api/v3/jobs/second/events', (route) => route.fulfill({
      contentType: 'text/event-stream',
      body: 'id: 60\nevent: terminal\ndata: ' + JSON.stringify({
        type: 'terminal', sequence: 60, timestamp: completed.finished_at, message: 'done',
      }) + '\n\n',
    }));
    let streams = 0;
    await page.route('**/api/v3/jobs/first/events', (route) => {
      // After EOF the cursor is older than the retained window. A later HTTP 204 ends SSE.
      if (++streams > 2) return route.fulfill({ status: 204 });
      const side = {
        retained_rows: 1,
        retained_bytes: 0,
        evicted_rows: 0,
        late_rows: 0,
        late_affected_batches: 0,
        max_lateness_micros: null,
        null_event_time_rows: 0,
        null_key_rows: 0,
        watermark_micros: '9007199254740993',
        idle: false,
        ended: false,
      };
      const sequence = streams === 1 ? 2 : 7;
      const event = {
        ...(sequence === 2 && { watermark: '2026-01-01T00:00:02Z' }),
        type: 'progress',
        sequence,
        timestamp: `2026-01-01T00:00:0${sequence}Z`,
        message: 'running',
        stream_joins: [
          {
            node_id: 'match',
            left: { ...side, retained_rows: streams + 1 },
            right: side,
            emitted_match_rows: 1,
            state_limit_failures: 0,
            match_limit_failures: 0,
          },
        ],
      };
      return route.fulfill({
        contentType: 'text/event-stream',
        body: `retry: 50\n\nid: ${sequence}\nevent: progress\ndata: ${JSON.stringify(event)}\n\n`,
      });
    });
    await page.goto('/');
    await manage(page);
    await page.getByLabel('选择指标', { exact: true }).selectOption(projectId);
    const start = page.getByRole('button', { name: '启动任务', exact: true });
    await start.click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    const comparison = page.getByRole('region', { name: '关联进度' });
    await expect(comparison.getByText(/样本已过期/)).toBeVisible();
    const usage = page.getByRole('region', { name: '检查点工作目录总量' });
    await expect(usage).toContainText('已达上限的 80%');
    await expect(usage).toContainText('用量样本已过期');
    await expect(comparison.getByText('+1', { exact: true })).toBeVisible();
    await expect(comparison.getByText('9007199254740993')).toHaveCount(4);
    await expect(comparison).toContainText('两次采样间存在事件断档');
    await expect(page.locator('.metric-card').filter({ hasText: '聚合事件时间' }).locator('strong')).toHaveText('—');
    const timeline = page.getByRole('region', { name: '事件时间线' });
    await expect(timeline).toContainText('从序号 2 开始观察');
    await expect(timeline.getByText(/未观察到序号/)).toHaveText('未观察到序号 3–6');
    await expect(timeline).toContainText('状态轮询');
    expect(streams).toBe(3);
    expect(await page.evaluate(() => sessionStorage.getItem('closed:/api/v3/jobs/first/events'))).toBe('2,7');
    finish = true;
    await expect(start).toBeEnabled();
    await expect(comparison.getByText('+1', { exact: true })).toBeVisible();
    await expect(timeline).toContainText('曾切换为状态轮询');
    await expect(timeline.getByText(/未观察到序号/)).toHaveText('未观察到序号 3–6');
    await start.click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    await expect(page.getByRole('region', { name: '流处理任务指标' })).toContainText('second');
    await expect(comparison).toHaveCount(0);
    await expect(usage).toHaveCount(0);
    await expect(timeline).toContainText('从序号 60 开始观察');
    await expect(timeline.getByRole('cell', { name: '终态' })).toBeVisible();
    await expect(timeline).not.toContainText('未观察到序号');
    await expect(timeline).not.toContainText('状态轮询');
    await expect(start).toBeEnabled();
    expect(await page.evaluate(() => sessionStorage.getItem('closed:/api/v3/jobs/second/events'))).toBe('60');
  });

  test('surfaces the typed join failure reason on the worker path', async ({ page, request }) => {
    const fixture: JoinFixture = {
      id: `stream_join_fail_${runTag}`,
      maxMatchesPerBatch: 1,
      rowsPerSide: 2,
      checkpointIntervalMs: 60_000,
    };
    await resetProject(request, fixture);

    await page.goto('/');
    await expect(page.getByRole('button', { name: '运行配置' })).toBeVisible();
    const picker = page.getByLabel('选择指标', { exact: true });
    await manage(page);
    await picker.selectOption(fixture.id);
    const start = page.getByRole('button', { name: '启动任务' });
    await start.click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    const metrics = page.getByRole('region', { name: '流处理任务指标' });
    await expect(metrics).toBeVisible({ timeout: 20_000 });
    await expect(metrics.getByText('运行失败', { exact: true })).toBeVisible({
      timeout: 20_000,
    });

    // The coarse banner stays worker_failed while the job document carries the
    // exact typed join reason (spec AC24 through the real REST surface).
    const failed = await latestJob(request, fixture.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.error_code).toBe('worker_failed');
    expect(failed?.reason_code).toBe('join_match_limit_exceeded');

    await deleteWithLaunchToken(request, `${projectsUrl}/${fixture.id}`);
  });
});
