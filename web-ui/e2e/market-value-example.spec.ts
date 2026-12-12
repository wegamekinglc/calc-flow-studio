import { manage, closeProject, configure, finish, monitor, clickButton } from './workspace';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';

import type { JobResponse, ProjectDocument } from '../src/types';

const apiUrl = 'http://127.0.0.1:8765/api/v3';
const projectsUrl = `${apiUrl}/projects`;

async function examplePythonSource(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${apiUrl}/examples/strategy-market-value/python`);
  expect(response.ok()).toBe(true);
  const { source } = (await response.json()) as { source: string };
  return source;
}

async function expectMarketValues(contracts: Locator, strategy: Locator, priceFactor: number) {
  await expect(contracts.locator('tbody tr')).toHaveCount(8);
  await expect(strategy.locator('tbody tr')).toHaveCount(4);
  await expect(contracts.getByRole('columnheader', { name: /^initial_position/ })).toBeVisible();
  await expect(contracts.getByRole('columnheader', { name: /^cumulative_trade_delta/ })).toBeVisible();
  const firstBetaQuote = contracts
    .getByRole('row')
    .filter({ hasText: 'BETA' })
    .filter({ hasText: '09:00:01' });
  await expect(firstBetaQuote.getByRole('cell', { name: '-2', exact: true })).toHaveCount(2);
  await expect(firstBetaQuote.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  await expect(
    firstBetaQuote.getByRole('cell', { name: String(-25000 * priceFactor), exact: true }),
  ).toBeVisible();
  const finalTotal = strategy.getByRole('row').filter({ hasText: '09:00:04' });
  await expect(
    finalTotal.getByRole('cell', { name: String(33000 * priceFactor), exact: true }),
  ).toBeVisible();
}

test.use({
  launchOptions: { args: ['--disable-gpu', '--disable-software-rasterizer'] },
});

for (const authoring of ['SQL', 'Python'] as const) {
  test(`edits and runs the Parquet strategy market value example in ${authoring}`, async ({ page }) => {
    const originalProjects = await page.request.get(projectsUrl);
    expect(originalProjects.ok()).toBe(true);
    const savedProjects: unknown = await originalProjects.json();
    await page.goto('/');
    await manage(page);
    const examples = page.getByRole('button', { name: '加载示例', exact: true });
    const project = page.getByLabel('选择指标', { exact: true });
    await expect(examples).toBeInViewport();
    await examples.click({ timeout: 8_000 });
    const exampleDialog = page.getByRole('dialog', { name: '加载示例' });
    await exampleDialog.getByRole('button', { name: '策略市值 · 批处理' }).click();
    const projectName = page.getByLabel('指标名称');
    await manage(page);
    await expect(projectName).toHaveValue(/Strategy market value/);
    await closeProject(page);
    await configure(page);
    const inputNote = page.getByRole('note', { name: '策略市值输入' });
    await expect(inputNote).toContainText('期初持仓取自静态快照 initial_positions.parquet');
    await expect(inputNote).toContainText('行情与成交来自两条独立的事件流。');
    await expect(inputNote).toContainText('批处理一次性读取相同的 Parquet 历史数据。');
    await finish(page);
    const python = authoring === 'Python';
    const priceFactor = python ? 2 : 1;
    const minimap = page.locator('.react-flow__minimap');
    const minimapNodes = minimap.locator('.react-flow__minimap-node');
    const minimapEdges = minimap.locator('.flow-minimap-edge');
    await clickButton(page, '缩略图');
    if (!python) {
      await expect(minimapNodes).toHaveCount(7);
      await expect(minimapEdges).toHaveCount(6);
    }
    await page
      .getByRole('tab', { name: python ? 'Python' : '计算图 · SQL', exact: true })
      .click({ timeout: 8_000 });
    const label = python ? 'Python 指标代码' : 'DataFusion SQL';
    const editor = page.getByRole('textbox', { name: label, exact: true });
    await expect(editor.locator('.cm-line span[class]').first()).toBeVisible();
    const source = python ? await examplePythonSource(page.request) : await editor.innerText();
    if (python) {
      await expect(editor).toContainText('def calculate(inputs):');
      expect(source).toContain('format="parquet"');
    }
    await editor.fill(python ? 'de' : 'SEL');
    await editor.press('Control+Space');
    await expect(page.getByRole('option', { name: python ? /^def/ : /^SELECT$/ })).toBeVisible();
    await editor.press('Escape');
    await editor.fill(python ? 'def calculate(inputs)\n    return {}' : 'SELECT (1 FROM input');
    await expect(page.getByRole('list', { name: `${label} 语法错误` })).toContainText(
      python ? "expected ':'" : 'Expected: ), found: FROM',
    );

    const editedSource = python
      ? source.replace('price_cents * contract_multiplier', 'price_cents * contract_multiplier * 2')
      : source;
    if (python) expect(editedSource).not.toBe(source);
    await editor.fill(editedSource);
    const batchSubmitted = page.waitForResponse(
      (response) => response.url().endsWith('/api/v3/previews') && response.request().method() === 'POST',
    );
    await page
      .getByRole('button', {
        name: python ? '构建并运行批处理' : '运行批处理',
        exact: true,
      })
      .click({ timeout: 8_000 });
    const contracts = page.getByRole('region', { name: '批处理输出 contract_market_value.output' });
    const strategy = page.getByRole('region', { name: '批处理输出 strategy_market_value.output' });
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    await expectMarketValues(contracts, strategy, priceFactor);
    const batchResponse = await batchSubmitted;
    expect(batchResponse.status()).toBe(202);
    const batchRequest = batchResponse.request().postDataJSON() as {
      project_id: string;
      project: ProjectDocument;
    };
    expect(batchRequest.project.runtime.mode).toBe('batch');
    await manage(page);
    await expect(project).toHaveValue('');
    await expect(project.locator(`option[value="${batchRequest.project_id}"]`)).toHaveCount(0);

    await closeProject(page);
    const runtime = page.getByRole('group', { name: '运行模式' });
    await runtime.getByRole('button', { name: '流处理', exact: true }).click({ timeout: 8_000 });
    await configure(page);
    await expect(inputNote).toContainText('流处理按事件时间回放 Parquet 文件。');
    await finish(page);
    if (!python) {
      await expect(minimapNodes).toHaveCount(7);
      await expect(minimapEdges).toHaveCount(6);
    }
    const streamSubmitted = page.waitForResponse(
      (response) => response.url().endsWith('/api/v3/jobs') && response.request().method() === 'POST',
    );
    await page
      .getByRole('button', {
        name: python ? '构建并启动任务' : '启动任务',
        exact: true,
      })
      .click({ timeout: 8_000 });
    const streamResponse = await streamSubmitted;
    expect(streamResponse.status()).toBe(202);
    const streamRequest = streamResponse.request().postDataJSON() as {
      project_id: string;
      project: ProjectDocument;
    };
    const { id: jobId }: JobResponse = await streamResponse.json();
    expect(streamRequest.project_id).not.toBe(batchRequest.project_id);
    await manage(page);
    await expect(project).toHaveValue('');
    await expect(project.locator(`option[value="${streamRequest.project_id}"]`)).toHaveCount(0);
    await closeProject(page);
    await monitor(page);
    await expect(
      page.getByRole('region', { name: '流处理任务指标' }).getByText('已完成', { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await page.getByRole('heading', { name: '流式结果' }).scrollIntoViewIfNeeded();
    const streamResults = page.getByRole('region', { name: '流式结果' });
    await expect(streamResults.getByRole('heading', { name: '流式结果' })).toBeInViewport();
    const streamContracts = streamResults.getByRole('region', {
      name: '流处理输出 contract_market_value.output',
    });
    const streamStrategy = streamResults.getByRole('region', {
      name: '流处理输出 strategy_market_value.output',
    });
    await expectMarketValues(streamContracts, streamStrategy, priceFactor);

    expect(streamRequest.project.sources.map((source) => source.options.format)).toEqual([
      'parquet',
      'parquet',
    ]);
    expect(streamRequest.project.sinks).toHaveLength(2);
    for (const { options } of streamRequest.project.sinks) {
      const outputPath = join(String(options.path), 'runs', jobId, String(options.output));
      const files = await readdir(outputPath, { recursive: true });
      expect(files.some((file) => file.endsWith('.parquet'))).toBe(true);
    }
    await page.reload();
    await manage(page);
    await expect(projectName).toHaveValue(/Strategy market value/);
    await closeProject(page);
    await expect(
      page.getByRole('tab', { name: python ? 'Python' : '计算图 · SQL', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await monitor(page);
    await expectMarketValues(streamContracts, streamStrategy, priceFactor);
    const finalProjects = await page.request.get(projectsUrl);
    expect(finalProjects.ok()).toBe(true);
    expect(await finalProjects.json()).toEqual(savedProjects);
  });
}

test('cancels a running market-value example after reloading its unsaved draft', async ({ page }) => {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '加载示例', exact: true }).click();
  await page
    .getByRole('dialog', { name: '加载示例' })
    .getByRole('button', { name: '策略市值 · 流处理' })
    .click();
  const submitted = page.waitForResponse(
    (response) => response.url().endsWith('/api/v3/jobs') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '启动任务', exact: true }).click();
  const started = await submitted;
  expect(started.status()).toBe(202);
  const { id, project_id: projectId }: JobResponse = await started.json();
  await expect(page.getByRole('button', { name: '取消任务' })).toBeEnabled();
  await page.reload();
  const cancel = page.getByRole('button', { name: '取消任务' });
  await expect(cancel).toBeEnabled();
  const requested = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v3/jobs/${id}/cancel`) && response.request().method() === 'POST',
  );
  await cancel.click();
  expect((await requested).ok()).toBe(true);
  await monitor(page);
  await expect(
    page.getByRole('region', { name: '流处理任务指标' }).getByText('已取消', { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  const saved = await page.request.get(`${projectsUrl}/${projectId}`);
  expect(saved.status()).toBe(404);
});
