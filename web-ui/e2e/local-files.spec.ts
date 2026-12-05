import { expect, test } from '@playwright/test';

import { deleteWithLaunchToken } from './session';

const projectsUrl = `${process.env.STUDIO_E2E_API_URL ?? 'http://127.0.0.1:8765/api/v3'}/projects`;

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
    await project.selectOption(id);
    await expect(project).toHaveValue(id);
    await page.getByRole('button', { name: 'Run batch', exact: true }).click();
    const output = page.getByRole('region', { name: 'Batch output contract_market_value.output' });
    await expect(output.locator('tbody tr')).toHaveCount(2);
    await expect(output.getByRole('cell', { name: '-25000', exact: true })).toBeVisible();
  } finally {
    await deleteWithLaunchToken(page.request, `${projectsUrl}/${id}`);
  }
});

test('compares a local project file without changing storage or the draft', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Load example', exact: true }).click();
  await page.getByRole('button', { name: 'Strategy market value · SQL (batch)' }).click();
  const name = page.getByLabel('Project name', { exact: true });
  await expect(name).toHaveValue(/Strategy market value/);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const selector = page.getByLabel('Project', { exact: true });
  await expect(selector).not.toHaveValue('');
  const url = `${projectsUrl}/${await selector.inputValue()}`;
  const picker = page.getByLabel('Compare project file', { exact: true });
  const dialog = page.getByRole('dialog', { name: 'Compare project file' });
  const setFile = (document: string) => picker.setInputFiles({
    name: 'candidate.json', mimeType: 'application/json', buffer: Buffer.from(document),
  });
  try {
    const saved = await (await page.request.get(url)).json();
    const originalList = await (await page.request.get(projectsUrl)).json();
    await name.fill('Unsaved draft name');
    await setFile(JSON.stringify({ ...saved, name: 'Candidate name' }));
    await expect(dialog.getByRole('row').filter({ hasText: '/name' })).toContainText('Candidate name');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(name).toHaveValue('Unsaved draft name');

    await setFile('invalid JSON');
    await expect(dialog.getByRole('alert')).toContainText('valid project-v3');
    await page.keyboard.press('Escape');
    await expect(name).toHaveValue('Unsaved draft name');

    await page.route('**/compare?format=json', async (route) => {
      await route.abort();
    });
    await setFile(JSON.stringify(saved));
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(name).toHaveValue('Unsaved draft name');
    expect(await (await page.request.get(url)).json()).toEqual(saved);
    expect(await (await page.request.get(projectsUrl)).json()).toEqual(originalList);
  } finally {
    await deleteWithLaunchToken(page.request, url);
  }
});
