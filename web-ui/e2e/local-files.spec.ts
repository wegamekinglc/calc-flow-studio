import { manage, closeProject, configure, monitor } from './workspace';
import { expect, test } from '@playwright/test';

import { deleteWithLaunchToken } from './session';

const projectsUrl = `${process.env.STUDIO_E2E_API_URL ?? 'http://127.0.0.1:8765/api/v3'}/projects`;

test.use({ launchOptions: { args: ['--disable-gpu', '--disable-software-rasterizer'] } });

test('confirms and reopens a local Parquet Batch input', async ({ page }) => {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '加载示例', exact: true }).click();
  await page.getByRole('button', { name: '策略市值 · 批处理' }).click();
  const file = 'backend/src/calc_flow_studio/example_data/market_quotes/part-01.parquet';
  await configure(page);
  const picker = page.getByLabel('导入 Parquet 2', { exact: true });
  const dialog = page.getByRole('dialog', { name: '导入 Parquet' });
  const data = page.getByLabel('数据 2 预览').locator('pre');
  const original = await data.innerText();
  await picker.setInputFiles(file);
  await expect(dialog.getByRole('table')).toBeVisible();
  await expect(dialog.getByLabel('绑定到输入端口')).toHaveValue('left');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(data).toHaveText(original);
  await picker.setInputFiles(file);
  await dialog.getByRole('button', { name: '确认导入' }).click();
  await expect(dialog).toBeHidden();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await manage(page);
  const project = page.getByLabel('选择指标', { exact: true });
  await expect(project).not.toHaveValue('');
  const id = await project.inputValue();
  try {
    const exported = await page.request.get(`${projectsUrl}/${id}/export?format=json`);
    expect(exported.ok()).toBe(true);
    const document = await exported.json();
    expect(document.data_sources[1].format).toBe('arrow_ipc');
    await page.reload();
    await manage(page);
    await project.selectOption(id);
    await manage(page);
    await expect(project).toHaveValue(id);
    await closeProject(page);
    await page.getByRole('button', { name: '运行批处理', exact: true }).click();
    await expect(page.locator('.resulthead')).toContainText('已完成');
    await monitor(page);
    const output = page.getByRole('region', { name: '批处理输出 contract_market_value.output' });
    await expect(output.locator('tbody tr')).toHaveCount(2);
    await expect(output.getByRole('cell', { name: '-25000', exact: true })).toBeVisible();
  } finally {
    await deleteWithLaunchToken(page.request, `${projectsUrl}/${id}`);
  }
});

test('compares a local project file without changing storage or the draft', async ({ page }) => {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '加载示例', exact: true }).click();
  await page.getByRole('button', { name: '策略市值 · 批处理' }).click();
  await manage(page);
  const name = page.getByLabel('指标名称', { exact: true });
  await expect(name).toHaveValue(/Strategy market value/);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await manage(page);
  const selector = page.getByLabel('选择指标', { exact: true });
  await expect(selector).not.toHaveValue('');
  const url = `${projectsUrl}/${await selector.inputValue()}`;
  const picker = page.getByLabel('对比项目文件', { exact: true });
  const dialog = page.getByRole('dialog', { name: '对比项目文件' });
  const setFile = (document: string) =>
    picker.setInputFiles({
      name: 'candidate.json',
      mimeType: 'application/json',
      buffer: Buffer.from(document),
    });
  try {
    const saved = await (await page.request.get(url)).json();
    const originalList = await (await page.request.get(projectsUrl)).json();
    await name.fill('Unsaved draft name');
    await setFile(JSON.stringify({ ...saved, name: 'Candidate name' }));
    await expect(dialog.getByRole('row').filter({ hasText: '/name' })).toContainText('Candidate name');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(name).toHaveValue('Unsaved draft name');

    await setFile('invalid JSON');
    await expect(dialog.getByRole('alert')).toContainText('valid project-v3');
    await page.keyboard.press('Escape');
    await expect(name).toHaveValue('Unsaved draft name');

    await page.route('**/compare?format=json', async (route) => {
      await route.abort();
    });
    await setFile(JSON.stringify(saved));
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(name).toHaveValue('Unsaved draft name');
    expect(await (await page.request.get(url)).json()).toEqual(saved);
    expect(await (await page.request.get(projectsUrl)).json()).toEqual(originalList);
  } finally {
    await deleteWithLaunchToken(page.request, url);
  }
});
