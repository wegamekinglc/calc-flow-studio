import { manage, projectId, monitor } from './workspace';
import { expect, test, type Page } from '@playwright/test';
import { deleteWithLaunchToken } from './session';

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
