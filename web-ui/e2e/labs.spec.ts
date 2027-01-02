import { manage, projectId, monitor } from './workspace';
import { expect, test, type Page } from '@playwright/test';
import { deleteWithLaunchToken, postWithLaunchToken } from './session';

const apiUrl = process.env.STUDIO_E2E_API_URL ?? 'http://127.0.0.1:8765/api/v3';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const lab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name, exact: true }).click();
const shot = async (page: Page, name: string) => {
  if (process.env.STUDIO_SCREENSHOTS)
    await page.screenshot({ path: process.env.STUDIO_SCREENSHOTS + '/' + name + '.png' });
};

test('publishes typed data, executes an indicator and traces a snapshot to its version', async ({ page }) => {
  const key = 'ticks_' + Date.now();
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('button')).toHaveText([
    '数据',
    '计算',
    '输出',
  ]);
  await lab(page, '数据');
  await button(page, '接入数据源').click();
  await page.getByLabel('数据源名称').fill('成交行情');
  await page.getByLabel('数据源标识').fill(key);
  await page
    .getByLabel('表数据', { exact: true })
    .fill(
      'time,symbol,price\n2026-01-01T09:00:01Z,ALPHA,502\n2026-01-01T09:00:02Z,ALPHA,530\n2026-01-01T09:00:03Z,ALPHA,491',
    );
  await button(page, '下一步').click();
  await expect(page.getByLabel('数据类型 1')).toHaveValue('timestamp[us, UTC]');
  await page.getByLabel('字段角色 1').selectOption('event_time');
  await button(page, '校验并预览').click();
  await button(page, '发布 v1').click();
  await expect(page.locator('.identity .tag').filter({ hasText: 'v1' })).toBeVisible();
  await shot(page, 'data');
  await button(page, '新建指标').click();
  await button(page, '确认').click();
  await expect(page.locator('.titlebtn')).toContainText('成交行情 · 指标');
  await button(page, '运行批处理').click();
  const id = await projectId(page);
  await monitor(page);
  try {
    await expect(page.getByRole('cell', { name: '530' })).toBeVisible();
    await button(page, '预览草稿').click();
    await expect(page.getByText(/草稿预览 ·/)).toBeVisible();
    await expect(page.locator('.lab-console').getByText('已完成', { exact: true })).toBeVisible();
    await lab(page, '输出');
    await expect(page.getByRole('cell', { name: '491' })).toBeVisible();
    await button(page, '时序图').click();
    await expect(page.getByLabel('时间轴')).toHaveValue('time');
    await page.getByLabel('批次对比').selectOption({ index: 1 });
    await expect(page.locator('.plot polyline')).toHaveCount(2);
    await shot(page, 'chart');
    await page.getByRole('img', { name: '时序图' }).click();
    await page.getByRole('img', { name: '时序图' }).press('ArrowLeft');
    await expect(page.locator('.sampleHead')).toContainText('选中记录');
    await expect(page.locator('.res-table tbody tr')).toHaveCount(1);
    await button(page, '追踪血缘').click();
    await expect(page.locator('.lineage-node')).toHaveCount(3);
    await page.locator('.lineage-node').filter({ hasText: '成交行情' }).click();
    await shot(page, 'source-lineage');
    await button(page, '查看数据源 v1').click();
    await page.getByRole('button', { name: /下游指标/ }).click();
    await expect(page.locator('.detail .dialog-row')).toContainText('成交行情 · 指标');
    await button(page, '概览').click();
    await button(page, '编辑字段').click();
    await page.getByLabel('描述 3').fill('每股价格');
    await button(page, '校验并预览').click();
    await button(page, '发布 v2').click();
    await expect(page.locator('.identity .tag').filter({ hasText: 'v2' })).toBeVisible();
    await lab(page, '输出');
    await button(page, '数据血缘').click();
    await page.locator('.lineage-node').filter({ hasText: '成交行情' }).click();
    await expect(button(page, '查看数据源 v1')).toBeVisible();
  } finally {
    await deleteWithLaunchToken(page.request, apiUrl + '/projects/' + id);
  }
});

for (const mode of ['batch', 'stream']) {
  test('explores market value ' + mode + ' time series and reconciles an output row', async ({ page }) => {
    await page.goto('/');
    await manage(page);
    await button(page, '加载示例').click();
    await page
      .getByRole('dialog')
      .getByRole('button', {
        name: mode === 'batch' ? '策略市值 · 批处理' : '策略市值 · 流处理',
      })
      .click();
    await expect(page.locator('.titlebtn')).toContainText('策略市值');
    await button(page, mode === 'batch' ? '运行批处理' : '启动任务').click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await lab(page, '输出');
    if (mode === 'stream') {
      await button(page, '暂停跟随').click();
      await expect(page.getByText(/已暂停 ·/)).toBeVisible();
      await button(page, '恢复跟随').click();
    }
    await expect(page.locator('.identity').getByText('已完成', { exact: true })).toBeVisible({
      timeout: 20000,
    });
    await button(page, '策略市值汇总').click();
    await button(page, '时序图').click();
    await expect(page.getByLabel('时间轴')).toHaveValue('valuation_time');
    await expect(page.locator('svg[aria-label="时序图"]')).toBeVisible();
    const chart = page.getByRole('img', { name: '时序图' });
    for (let i = 0; i < 3; i++) await chart.press('ArrowLeft');
    await button(page, '设为起点').click();
    for (let i = 0; i < 3; i++) await chart.press('ArrowRight');
    await button(page, '设为终点').click();
    const comparison = page.getByRole('group', { name: '两点差额' });
    await expect(comparison).toContainText(/起点 .*09:00:01 UTC.*25000/);
    await expect(comparison).toContainText(/终点 .*09:00:04 UTC.*33000/);
    await expect(comparison).toContainText('差额 +8,000 分');
    await shot(page, 'market-' + mode);
    if (mode === 'stream' && (await button(page, '批处理').isEnabled())) {
      await button(page, '批处理').click();
      await expect(page.getByLabel('批次对比')).toBeVisible();
      await button(page, '实时').click();
      await expect(button(page, '1 分钟')).toBeVisible();
    }
    await button(page, '结果数据').click();
    await page.getByRole('row').filter({ hasText: '33000' }).getByRole('button', { name: '血缘' }).click();
    await expect(page.locator('.lineage-node').filter({ hasText: '合约市值' })).toHaveCount(1);
    await expect(page.getByText(/ALPHA .*BETA .* = 33000/)).toBeVisible();
    await shot(page, 'lineage-' + mode);
  });
}

test('binds a new file stream to a runnable metric', async ({ page }) => {
  const key = 'flow_' + Date.now();
  const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'calc-flow-lab-'));
  const path = join(dir, 'events.json');
  await writeFile(path, '{"event_time":"2026-01-01T09:00:01.000000Z","price":1278}\n');
  let id = '';
  try {
    await page.goto('/');
    await lab(page, '数据');
    await button(page, '接入数据源').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /流式数据/ })
      .click();
    await page.getByLabel('数据源名称').fill('行情推送');
    await page.getByLabel('数据源标识').fill(key);
    await page.getByLabel('输入格式').selectOption('json');
    await page.getByLabel('服务端文件或目录').fill(path);
    await button(page, '下一步').click();
    await page.getByLabel('字段名 1').fill('event_time');
    await page.getByLabel('数据类型 1').selectOption('timestamp[us]');
    await page.getByLabel('字段角色 1').selectOption('event_time');
    await button(page, '添加字段').click();
    await page.getByLabel('字段名 2').fill('price');
    await page.getByLabel('数据类型 2').selectOption('int64');
    await button(page, '校验并预览').click();
    await button(page, '发布 v1').click();
    await button(page, '新建指标').click();
    await button(page, '确认').click();
    await button(page, '启动任务').click();
    id = await projectId(page);
    await lab(page, '输出');
    await expect(page.getByRole('cell', { name: '1278' })).toBeVisible({ timeout: 15000 });
    await button(page, '时序图').click();
    await expect(page.getByLabel('时间轴')).toHaveValue('event_time');
    await button(page, '数据血缘').click();
    await page.locator('.lineage-node').filter({ hasText: '行情推送' }).click();
    await button(page, '查看数据源 v1').click();
    await expect(page.getByLabel('接入速率时间范围')).toBeVisible();
  } finally {
    if (id) await deleteWithLaunchToken(page.request, apiUrl + '/projects/' + id);
    await rm(dir, { recursive: true, force: true });
  }
});

test('imports Parquet and preserves the data source form while switching labs', async ({ page }) => {
  const key = 'quotes_' + Date.now();
  await page.goto('/');
  await lab(page, '数据');
  await button(page, '接入数据源').click();
  await page.getByRole('button', { name: /文件.*Parquet/ }).click();
  await page.getByLabel('数据源标识').fill(key);
  await button(page, '暂存草稿').click();
  await lab(page, '计算');
  await lab(page, '数据');
  await button(page, '继续编辑').click();
  await expect(page.getByLabel('数据源标识')).toHaveValue(key);
  await page
    .locator('.lab-upload input')
    .setInputFiles('backend/src/calc_flow_studio/example_data/market_quotes/part-01.parquet');
  await button(page, '下一步').click();
  await expect(page.getByLabel('字段名 1')).not.toHaveValue('');
  await button(page, '校验并预览').click();
  await button(page, '发布 v1').click();
  await button(page, '样例数据').click();
  await expect(page.locator('.lab-scroll tbody')).toContainText('ALPHA');
  await button(page, '绑定当前指标').click();
  await button(page, '确认').click();
  await expect(page.locator('.binding').first()).toContainText(key + 'v1');
});

test('runs the built-in minute quotes without setup and traces the result back to the sample', async ({
  page,
}) => {
  await page.goto('/');
  await button(page, '浏览样例数据').click();
  await expect(page.locator('.identity h1')).toHaveText('分时行情');
  await expect(page.locator('.lab-scroll tbody tr')).toHaveCount(60);
  await expect(button(page, '编辑配置')).toHaveCount(0);
  await shot(page, 'samples');
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button(page, '新建指标')).toBeInViewport({ ratio: 1 });
  expect(await page.locator('#root').evaluate((root) => root.scrollWidth)).toBe(390);
  await page.setViewportSize(desktop);
  await button(page, '新建指标').click();
  await button(page, '确认').click();
  await button(page, '运行批处理').click();
  const id = await projectId(page);
  try {
    await lab(page, '输出');
    await expect(page.locator('.lab-scroll:visible tbody tr')).toHaveCount(60);
    await expect(page.locator('.lab-scroll:visible thead')).toContainText('turnover');
    await button(page, '时序图').click();
    await expect(page.getByLabel('时间轴')).toHaveValue('event_time');
    await expect(page.locator('.legend')).toContainText('60 个点');
    await shot(page, 'sample-chart');
    await button(page, '数据血缘').click();
    await page.locator('.lineage-node').filter({ hasText: '分时行情' }).click();
    await button(page, '查看样例数据').click();
    await button(page, '复制为数据源').click();
    await expect(page.getByLabel('数据源标识')).toHaveValue(/^intraday_quotes_copy/);
    await expect(page.getByRole('textbox', { name: '表数据', exact: true })).toHaveValue(/ALPHA,10[.]00,80/);
    await button(page, '下一步').click();
    await button(page, '校验并预览').click();
    await button(page, '发布 v1').click();
    await expect(page.locator('.identity h1')).toHaveText('分时行情 · 副本');
    await page.locator('.tree .item[title=intraday_quotes]').click();
    await expect(page.locator('.lab-scroll tbody tr')).toHaveCount(60);
  } finally {
    await deleteWithLaunchToken(page.request, apiUrl + '/projects/' + id);
  }
});

test('trials a price change on a saved indicator without publishing or changing its v1 input', async ({ page }) => {
  const key = 'quotes_' + Date.now();
  await page.goto('/');
  await button(page, '浏览样例数据').click();
  await button(page, '复制为数据源').click();
  await page.getByLabel('数据源标识').fill(key);
  await button(page, '下一步').click();
  await button(page, '校验并预览').click();
  await button(page, '发布 v1').click();
  await button(page, '新建指标').click();
  await button(page, '确认').click();
  const editor = page.getByRole('textbox', { name: 'DataFusion SQL', exact: true });
  const sql = 'SELECT price * volume AS turnover FROM input ORDER BY event_time';
  await editor.fill(sql);
  await button(page, '运行批处理').click();
  const id = await projectId(page);
  const url = apiUrl + '/projects/' + id;
  try {
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    const saved: unknown = await (await page.request.get(url)).json();
    await editor.fill('SELECT * FROM input');
    await lab(page, '数据');
    await page.locator('.tree .item[title="' + key + '"]').click();
    await button(page, '编辑配置').click();
    const content = page.getByRole('textbox', { name: '表数据', exact: true });
    await content.fill((await content.inputValue()).replace('ALPHA,10.00,80', 'ALPHA,11.00,80'));
    await button(page, '下一步').click();
    await button(page, '校验并预览').click();
    const target = page.getByRole('combobox', { name: '试算指标与端口' });
    await expect(target).toBeVisible();
    await target.selectOption({ index: 1 });
    const submitted = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/previews'));
    await button(page, '确认试算').click();
    const trial = (await submitted).postDataJSON() as { project_id: string; project: { id: string } };
    expect(trial.project.id).toBe(trial.project_id);
    expect(trial.project_id).not.toBe(id);
    const preview = page.getByRole('region', { name: '下游试算' });
    await expect(preview).toContainText('60 行');
    await expect(preview.locator('tbody tr').first()).toHaveText('880');
    await shot(page, 'source-trial');
    expect((await page.request.get(apiUrl + '/projects/' + trial.project_id)).status()).toBe(404);
    expect(await (await page.request.get(url)).json()).toEqual(saved);
    expect((await page.request.get(apiUrl + '/labs/sources/' + key + '/2')).status()).toBe(404);
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
    await lab(page, '输出');
    await expect(page.locator('.tree')).toContainText('试算');
    await lab(page, '计算');
    await expect(editor).toHaveText('SELECT * FROM input');
    await editor.fill(sql);
    const rerun = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/previews'));
    await button(page, '运行批处理').click();
    expect((await rerun).status()).toBe(202);
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await lab(page, '输出');
    await expect(page.locator('.lab-scroll tbody tr').first().getByRole('cell', { name: '800', exact: true })).toBeVisible();
  } finally {
    await deleteWithLaunchToken(page.request, url);
  }
});

test('trials one port while retaining the inferred double and signature of another input', async ({ page, request }) => {
  const key = 'prices_' + Date.now();
  const published = await postWithLaunchToken(request, apiUrl + '/labs/sources', { data: {
    key, name: key, kind: 'table', format: 'csv', content: 'price\n10', origin: '', parent: 0, delay_ms: 0,
    fields: [{ name: 'price', data_type: 'int64', nullable: false, role: 'value', description: '' }],
  } });
  expect(published.status()).toBe(201);
  const { sample } = await published.json() as { sample: { ipc: string } };
  const project = {
    format_version: 3, id: key + '_metric', name: 'Two inputs', runtime: { mode: 'batch', options: {} },
    graph: { name: 'two-inputs', nodes: [{ id: 'calc', operator: {
      kind: 'sql', query: 'SELECT price, x FROM prices CROSS JOIN factors', aliases: ['prices', 'factors'],
    } }] },
    data_sources: [
      { id: key + '__v1_1', input: 'prices', format: 'arrow_ipc', data: sample.ipc },
      { id: 'other', input: 'factors', format: 'inline_json', data: 'inline-records' },
    ],
  };
  const created = await postWithLaunchToken(request, apiUrl + '/projects/import?format=json', {
    headers: { 'Content-Type': 'application/json' },
    data: JSON.stringify(project).replace('"inline-records"', '[{"x":1.0}]'),
  });
  expect(created.status(), await created.text()).toBe(201);
  try {
    interface Inputs { inputs: { port: string; signature: string }[] }
    const refs = await (await request.get(apiUrl + '/labs/references')).json() as (Inputs & { id: string })[];
    const other = refs.find((ref) => ref.id === project.id)?.inputs.find((input) => input.port === 'factors');
    expect(other?.signature).toBeTruthy();
    await page.goto('/');
    await lab(page, '数据');
    await page.locator('.tree .item[title="' + key + '"]').click();
    await button(page, '编辑配置').click();
    await page.getByRole('textbox', { name: '表数据', exact: true }).fill('price\n11');
    await button(page, '下一步').click();
    await button(page, '校验并预览').click();
    await page.getByRole('combobox', { name: '试算指标与端口' }).selectOption({ index: 1 });
    const submitted = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/previews'));
    await button(page, '确认试算').click();
    const response = await submitted;
    expect(response.status(), await response.text()).toBe(202);
    const { id } = await response.json() as { id: string };
    const trial = await (await request.get(apiUrl + '/labs/executions/' + id)).json() as Inputs;
    expect(trial.inputs.find((input) => input.port === 'factors')).toEqual(other);
    const preview = page.getByRole('region', { name: '下游试算' });
    await expect(preview.getByRole('columnheader', { name: /^x/ })).toContainText('double');
    await expect(preview.getByRole('cell', { name: '11', exact: true })).toBeVisible();
  } finally {
    await deleteWithLaunchToken(request, apiUrl + '/projects/' + project.id);
  }
});

test('runs the bundled Parquet stream and opens the full example from its lineage', async ({ page }) => {
  await page.goto('/');
  await lab(page, '数据');
  await page.locator('.tree .item[title=market_quotes_stream]').click();
  await expect(page.locator('.identity h1')).toHaveText('合约行情回放');
  await expect(page.locator('.lab-scroll tbody tr')).toHaveCount(8);
  await button(page, '新建指标').click();
  await button(page, '确认').click();
  await button(page, '启动任务').click();
  const id = await projectId(page);
  try {
    await lab(page, '输出');
    await expect(page.locator('.lab-scroll:visible tbody tr')).toHaveCount(8, { timeout: 20000 });
    await button(page, '数据血缘').click();
    await page.locator('.lineage-node').filter({ hasText: '合约行情回放' }).click();
    await button(page, '查看样例数据').click();
    await button(page, '打开样例指标').click();
    await button(page, '确认').click();
    await expect(page.locator('.titlebtn')).toContainText('策略市值');
    await expect(button(page, '启动任务')).toBeEnabled();
  } finally {
    await deleteWithLaunchToken(page.request, apiUrl + '/projects/' + id);
  }
});

test('reconciles saved and same-ID draft outputs and drops a pending comparison on batch switch', async ({
  page, request,
}) => {
  const id = 'compare_' + Date.now();
  const project = {
    id, format_version: 3, name: '订单核对', runtime: { mode: 'batch', options: {} },
    graph: { name: 'orders', nodes: [{
      id: 'orders', operator: { kind: 'sql', query: 'SELECT id, amount FROM input', aliases: ['input'] },
    }] },
    data_sources: [{ id: 'orders', input: 'input', format: 'inline_json',
      data: [{ id: 'A', amount: 3 }, { id: 'B', amount: 5 }] }],
  };
  const created = await postWithLaunchToken(request, apiUrl + '/projects', { data: project });
  expect(created.status()).toBe(201);
  try {
    const submit = async (draft?: typeof project) => {
      const response = await postWithLaunchToken(request, apiUrl + '/previews', {
        data: { project_id: id, project: draft },
      });
      expect(response.status()).toBe(202);
      const { id: runId } = await response.json();
      await expect.poll(async () => (await (await request.get(apiUrl + '/previews/' + runId)).json()).status,
        { timeout: 15_000 }).toBe('completed');
      return runId as string;
    };
    const saved = await submit();
    const draft = await submit({
      ...project, data_sources: [{ ...project.data_sources[0]!,
        data: [{ id: 'C', amount: 7 }, { id: 'A', amount: 4 }] }],
    });
    await page.goto('/');
    await lab(page, '输出');
    const current = page.getByLabel('运行批次');
    await current.selectOption(draft);
    await button(page, '按键对账').click();
    const baseline = page.getByLabel('基准批次');
    await baseline.selectOption(saved);
    await expect(page.getByLabel('业务键列')).toHaveValue('id');
    await expect(page.getByLabel('整数值列')).toHaveValue('amount');
    const differences = page.getByRole('table', { name: '对账差异' });
    await expect(differences.getByRole('row').filter({ hasText: '差额' }).last()).toContainText('+1');
    await expect(differences.getByRole('row').filter({ hasText: '缺失' })).toContainText('B');
    await expect(differences.getByRole('row').filter({ hasText: '新增' })).toContainText('C');

    await baseline.selectOption('');
    const url = '**/api/v3/previews/' + saved;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    await page.route(url, async (route) => {
      const response = await route.fetch();
      await pending;
      await route.fulfill({ response });
    }, { times: 1 });
    const started = page.waitForRequest(url);
    await baseline.selectOption(saved);
    await started;
    await current.selectOption(saved);
    release();
    await baseline.selectOption(draft);
    await expect(differences.getByRole('cell', { name: '-1', exact: true })).toBeVisible();
    await expect(differences.getByRole('cell', { name: '+1', exact: true })).toHaveCount(0);
  } finally {
    await deleteWithLaunchToken(request, apiUrl + '/projects/' + id);
  }
});
