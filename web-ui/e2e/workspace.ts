import { expect, type Page } from '@playwright/test';

export const clickButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).click();
export const manage = (page: Page) => page.getByRole('button', { name: /^管理指标 / }).click();
export const closeProject = (page: Page) => clickButton(page, '关闭');
export const configure = (page: Page) => clickButton(page, '运行配置');
export const finish = (page: Page) => clickButton(page, '完成');
export const monitor = (page: Page) => clickButton(page, '任务监控');
export async function projectId(page: Page) {
  await manage(page);
  const selector = page.getByLabel('选择指标', { exact: true });
  await expect(selector).not.toHaveValue('');
  const id = await selector.inputValue();
  await closeProject(page);
  return id;
}
