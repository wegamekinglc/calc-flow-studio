import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';

import type { JobResponse, ProjectDocument } from '../src/types';

const apiUrl = 'http://127.0.0.1:8765/api/v3';
const projectsUrl = `${apiUrl}/projects`;

async function examplePythonSource(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${apiUrl}/examples/strategy-market-value/python`);
  expect(response.ok()).toBe(true);
  const { source } = await response.json() as { source: string };
  return source;
}

async function expectMarketValues(contracts: Locator, strategy: Locator, priceFactor: number) {
  await expect(contracts.locator('tbody tr')).toHaveCount(8);
  await expect(strategy.locator('tbody tr')).toHaveCount(4);
  await expect(contracts.getByRole('columnheader', { name: /^initial_position/ })).toBeVisible();
  await expect(contracts.getByRole('columnheader', { name: /^cumulative_trade_delta/ })).toBeVisible();
  const firstBetaQuote = contracts.getByRole('row').filter({ hasText: 'BETA' }).filter({ hasText: '09:00:01' });
  await expect(firstBetaQuote.getByRole('cell', { name: '-2', exact: true })).toHaveCount(2);
  await expect(firstBetaQuote.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  await expect(firstBetaQuote.getByRole('cell', { name: String(-25000 * priceFactor), exact: true })).toBeVisible();
  const finalTotal = strategy.getByRole('row').filter({ hasText: '09:00:04' });
  await expect(finalTotal.getByRole('cell', { name: String(33000 * priceFactor), exact: true })).toBeVisible();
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
    const examples = page.getByRole('button', { name: 'Load example', exact: true });
    const project = page.getByLabel('Project', { exact: true });
    await expect(examples).toBeInViewport();
    await examples.click({ timeout: 8_000 });
    const exampleDialog = page.getByRole('dialog', { name: 'Load example' });
    await exampleDialog.getByRole('button', { name: 'Strategy market value · SQL (batch)' }).click();
    const projectName = page.getByLabel('Project name');
    await expect(projectName).toHaveValue(/Strategy market value/);
    const inputNote = page.getByRole('note', { name: 'Strategy market value inputs' });
    await expect(inputNote).toContainText('fixed cross-sectional snapshot in initial_positions.parquet');
    await expect(inputNote).toContainText('Market quotes and trade flows are separate event streams.');
    await expect(inputNote).toContainText('Batch reads the same Parquet history in bulk.');
    const python = authoring === 'Python';
    const priceFactor = python ? 2 : 1;
    const minimap = page.getByRole('img', { name: 'Mini Map' });
    const minimapNodes = minimap.locator('.react-flow__minimap-node');
    const minimapEdges = minimap.locator('.flow-minimap-edge');
    if (!python) {
      await expect(minimapNodes).toHaveCount(6);
      await expect(minimapEdges).toHaveCount(5);
    }
    await page.getByRole('tab', { name: authoring, exact: true }).click({ timeout: 8_000 });
    const label = python ? 'Python project code' : 'DataFusion SQL';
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
    await expect(page.getByRole('list', { name: `${label} syntax errors` }))
      .toContainText(python ? "expected ':'" : 'Expected: ), found: FROM');

    const editedSource = python
      ? source.replace('price_cents * contract_multiplier', 'price_cents * contract_multiplier * 2')
      : source;
    if (python) expect(editedSource).not.toBe(source);
    await editor.fill(editedSource);
    const batchSubmitted = page.waitForResponse((response) =>
      response.url().endsWith('/api/v3/previews') && response.request().method() === 'POST');
    await page.getByRole('button', {
      name: python ? 'Build & run batch' : 'Run batch', exact: true,
    }).click({ timeout: 8_000 });
    const contracts = page.getByRole('region', { name: 'Batch output contract_market_value.output' });
    const strategy = page.getByRole('region', { name: 'Batch output strategy_market_value.output' });
    await expectMarketValues(contracts, strategy, priceFactor);
    const batchResponse = await batchSubmitted;
    expect(batchResponse.status()).toBe(202);
    const batchRequest = batchResponse.request().postDataJSON() as { project_id: string; project: ProjectDocument };
    expect(batchRequest.project.runtime.mode).toBe('batch');
    await expect(project).toHaveValue('');
    await expect(project.locator(`option[value="${batchRequest.project_id}"]`)).toHaveCount(0);

    const runtime = page.getByRole('group', { name: 'Runtime mode' });
    await runtime.getByRole('button', { name: 'Stream', exact: true }).click({ timeout: 8_000 });
    await expect(inputNote).toContainText('Stream replays their Parquet files with event-time processing.');
    if (!python) {
      await expect(minimapNodes).toHaveCount(7);
      await expect(minimapEdges).toHaveCount(6);
    }
    const streamSubmitted = page.waitForResponse((response) =>
      response.url().endsWith('/api/v3/jobs') && response.request().method() === 'POST');
    await page.getByRole('button', {
      name: python ? 'Build & start job' : 'Start job', exact: true,
    }).click({ timeout: 8_000 });
    const streamResponse = await streamSubmitted;
    expect(streamResponse.status()).toBe(202);
    const streamRequest = streamResponse.request().postDataJSON() as { project_id: string; project: ProjectDocument };
    const { id: jobId }: JobResponse = await streamResponse.json();
    expect(streamRequest.project_id).not.toBe(batchRequest.project_id);
    await expect(project).toHaveValue('');
    await expect(project.locator(`option[value="${streamRequest.project_id}"]`)).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Continuous job metrics' })
      .getByText('completed', { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('link', { name: 'View results' }).click();
    const streamResults = page.getByRole('region', { name: 'Streaming results' });
    await expect(streamResults.getByRole('heading', { name: 'Streaming results' })).toBeInViewport();
    const streamContracts = streamResults.getByRole('region', { name: 'Stream output contract_market_value.output' });
    const streamStrategy = streamResults.getByRole('region', { name: 'Stream output strategy_market_value.output' });
    await expectMarketValues(streamContracts, streamStrategy, priceFactor);

    expect(streamRequest.project.sources.map((source) => source.options.format)).toEqual(['parquet', 'parquet']);
    expect(streamRequest.project.sinks).toHaveLength(2);
    for (const { options } of streamRequest.project.sinks) {
      const outputPath = join(String(options.path), 'runs', jobId, String(options.output));
      const files = await readdir(outputPath, { recursive: true });
      expect(files.some((file) => file.endsWith('.parquet'))).toBe(true);
    }
    await page.reload();
    await expect(projectName).toHaveValue(/Strategy market value/);
    await expect(page.getByRole('tab', { name: authoring, exact: true }))
      .toHaveAttribute('aria-selected', 'true');
    await expectMarketValues(streamContracts, streamStrategy, priceFactor);
    const finalProjects = await page.request.get(projectsUrl);
    expect(finalProjects.ok()).toBe(true);
    expect(await finalProjects.json()).toEqual(savedProjects);
  });
}

test('cancels a running market-value example after reloading its unsaved draft', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Load example', exact: true }).click();
  await page.getByRole('dialog', { name: 'Load example' })
    .getByRole('button', { name: 'Strategy market value · Streaming' }).click();
  const submitted = page.waitForResponse((response) =>
    response.url().endsWith('/api/v3/jobs') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Start job', exact: true }).click();
  const started = await submitted;
  expect(started.status()).toBe(202);
  const { id, project_id: projectId }: JobResponse = await started.json();
  await expect(page.getByRole('button', { name: 'Cancel job' })).toBeEnabled();
  await page.reload();
  const cancel = page.getByRole('button', { name: 'Cancel job' });
  await expect(cancel).toBeEnabled();
  const requested = page.waitForResponse((response) =>
    response.url().endsWith(`/api/v3/jobs/${id}/cancel`) && response.request().method() === 'POST');
  await cancel.click();
  expect((await requested).ok()).toBe(true);
  await expect(page.getByRole('region', { name: 'Continuous job metrics' })
    .getByText('cancelled', { exact: true })).toBeVisible({ timeout: 15_000 });
  const saved = await page.request.get(`${projectsUrl}/${projectId}`);
  expect(saved.status()).toBe(404);
});
