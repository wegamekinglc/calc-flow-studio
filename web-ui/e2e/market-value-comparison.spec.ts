import { manage } from './workspace';
import { readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import type { components } from '../src/api/schema';
import type { JobResponse, ProjectDocument } from '../src/types';

const apiUrl = process.env.STUDIO_E2E_API_URL ?? 'http://127.0.0.1:8765/api/v3';

test.use({ launchOptions: { args: ['--disable-gpu', '--disable-software-rasterizer'] } });

async function openComparison(page: Page) {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '加载示例', exact: true }).click();
  await page.getByRole('button', { name: '对比批处理与流处理', exact: true }).click();
  return page.getByRole('dialog', { name: '对比批处理与流处理' });
}

test('compares both complete SQL example tables', async ({ page }) => {
  const dialog = await openComparison(page);
  await dialog.getByRole('button', { name: '开始对比' }).click();
  await expect(dialog.getByText('结果一致', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByRole('region', { name: '合约市值' })).toContainText('批处理 8 行 · 流处理 8 行');
  await expect(dialog.getByRole('region', { name: '策略市值' })).toContainText('批处理 4 行 · 流处理 4 行');
  await expect(dialog.getByText('最终策略市值 33,000 分')).toBeVisible();
});

test('displays incomplete results after a committed part disappears', async ({ page }) => {
  const exampleResponse = await page.request.get(`${apiUrl}/examples/strategy-market-value?mode=stream`);
  const example: ProjectDocument = await exampleResponse.json();
  const outputsRoot = dirname(String(example.sinks?.[0]?.options?.path));
  let removed = false;
  await page.route('**/jobs/*/market-value-comparison', async (route) => {
    const match = /\/jobs\/([a-f0-9]+)\/market-value-comparison$/.exec(route.request().url());
    if (match && !removed) {
      const jobResponse = await page.request.get(`${apiUrl}/jobs/${match[1]}`);
      const job: JobResponse = await jobResponse.json();
      if (job.status === 'completed') {
        const sink = join(outputsRoot, job.project_id, 'runs', job.id, 'contract_market_value');
        const part = (await readdir(sink, { recursive: true })).find((path) =>
          /^epoch=\d+[/\\]part-.*\.parquet$/.test(path),
        );
        expect(part).toBeDefined();
        await unlink(join(sink, part!));
        removed = true;
      }
    }
    await route.continue();
  });
  const dialog = await openComparison(page);
  await dialog.getByRole('button', { name: '开始对比' }).click();
  await expect(dialog.getByText('结果不完整', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByRole('region', { name: '合约市值' })).toContainText('批处理 8 行 · 流处理 不完整');
  expect(removed).toBe(true);
});

test('cancels the comparison and its active Stream job', async ({ page }) => {
  const dialog = await openComparison(page);
  const started = page.waitForResponse(
    (response) =>
      response.url().endsWith('/strategy-market-value/comparison') && response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '开始对比' }).click();
  const { job_id: jobId }: components['schemas']['MarketValueComparisonRun'] = await (await started).json();
  const cancelled = page.waitForResponse((response) => response.url().endsWith(`/jobs/${jobId}/cancel`));
  await dialog.getByRole('button', { name: '取消对比' }).click();
  expect((await cancelled).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => {
      const response = await page.request.get(`${apiUrl}/jobs/${jobId}`);
      return (await response.json()).status;
    })
    .toBe('cancelled');
});
