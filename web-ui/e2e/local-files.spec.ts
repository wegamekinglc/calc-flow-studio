import { expect, test } from '@playwright/test';

import { deleteWithLaunchToken } from './session';

const projectsUrl = 'http://127.0.0.1:8765/api/v3/projects';

test.use({ launchOptions: { args: ['--disable-gpu', '--disable-software-rasterizer'] } });

test('confirms and reopens a local Parquet Batch input', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Load example', exact: true }).click();
  await page.getByRole('button', { name: 'Strategy market value · SQL (batch)' }).click();
  const file = 'backend/src/calc_flow_studio/example_data/market_quotes/part-01.parquet';
  const picker = page.getByLabel('Import Parquet 2', { exact: true });
  const dialog = page.getByRole('dialog', { name: 'Import Parquet' });
  const data = page.getByLabel('Data 2 preview').locator('pre');
  const original = await data.innerText();
  await picker.setInputFiles(file);
  await expect(dialog.getByRole('table')).toBeVisible();
  await expect(dialog.getByLabel('Bind Parquet to graph input')).toHaveValue('left');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(data).toHaveText(original);
  await picker.setInputFiles(file);
  await dialog.getByRole('button', { name: 'Confirm import' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const project = page.getByLabel('Project', { exact: true });
  await expect(project).not.toHaveValue('');
  const id = await project.inputValue();
  try {
    const exported = await page.request.get(`${projectsUrl}/${id}/export?format=json`);
    expect(exported.ok()).toBe(true);
    const document = await exported.json();
    expect(document.data_sources[1].format).toBe('arrow_ipc');
    await page.reload();
    await expect(project).toHaveValue(id);
    await page.getByRole('button', { name: 'Run batch', exact: true }).click();
    const output = page.getByRole('region', { name: 'Batch output contract_market_value.output' });
    await expect(output.locator('tbody tr')).toHaveCount(2);
    await expect(output.getByRole('cell', { name: '-25000', exact: true })).toBeVisible();
  } finally {
    await deleteWithLaunchToken(page.request, `${projectsUrl}/${id}`);
  }
});
