import { manage, closeProject, configure, finish, monitor } from './workspace';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { deleteWithLaunchToken, postWithLaunchToken } from './session';

const projectsUrl = 'http://127.0.0.1:8765/api/v3/projects';
const twoSourceProjectUrl = `${projectsUrl}/two_source_e2e`;
const streamProjectUrl = `${projectsUrl}/stream_job_e2e`;
const streamFixtureDirectory = resolve('test-results', 'continuous-job');
const streamSourcePath = resolve(streamFixtureDirectory, 'input.json');
const streamSinkPath = resolve(streamFixtureDirectory, 'sink');

// The constrained headless renderer otherwise stalls Playwright's stability check.
test.use({
  launchOptions: {
    args: ['--disable-gpu', '--disable-software-rasterizer'],
  },
});

const twoSourceProject = {
  format_version: 3,
  id: 'two_source_e2e',
  name: 'Two source E2E',
  description: 'Two independent saved sources join downstream.',
  runtime: {
    mode: 'batch',
    options: {
      max_input_bytes: 10485760,
      max_rows: 100000,
      timeout_seconds: 30,
      memory_limit_mb: 512,
      output_rows: 1000,
    },
  },
  graph: {
    name: 'Two source pipeline',
    nodes: [
      {
        id: 'left_branch',
        operator: {
          kind: 'sql',
          query: 'SELECT id, value * 2 AS left_value FROM left_source',
          aliases: ['left_source'],
          udfs: [],
        },
        input_ports: [],
        output_ports: [],
        position: { x: 80, y: 80 },
      },
      {
        id: 'right_branch',
        operator: {
          kind: 'sql',
          query: 'SELECT id, adjustment AS right_value FROM right_source',
          aliases: ['right_source'],
          udfs: [],
        },
        input_ports: [],
        output_ports: [],
        position: { x: 80, y: 280 },
      },
      {
        id: 'join_result',
        operator: {
          kind: 'sql',
          query:
            'SELECT l.id, l.left_value, r.right_value, l.left_value + r.right_value AS total FROM left l JOIN right r ON l.id = r.id ORDER BY l.id',
          aliases: ['left', 'right'],
          udfs: [],
        },
        input_ports: [],
        output_ports: [],
        position: { x: 480, y: 180 },
      },
    ],
    edges: [
      {
        source_node: 'left_branch',
        source_port: 'output',
        target_node: 'join_result',
        target_port: 'left',
      },
      {
        source_node: 'right_branch',
        source_port: 'output',
        target_node: 'join_result',
        target_port: 'right',
      },
    ],
    datafusion: { batch_size: 8192, target_partitions: 1 },
  },
  data_sources: [
    {
      id: 'left',
      input: 'left_source',
      format: 'inline_json',
      data: [
        { id: 1, value: 3 },
        { id: 2, value: 5 },
      ],
    },
    {
      id: 'right',
      input: 'right_source',
      format: 'inline_json',
      data: [
        { id: 1, adjustment: 10 },
        { id: 2, adjustment: 20 },
      ],
    },
  ],
  sources: [],
  sinks: [],
  state: { root: '.calc-flow-state', retention: 3 },
};

const streamProject = {
  format_version: 3,
  id: 'stream_job_e2e',
  name: 'Continuous job E2E',
  description: 'A finite file source exercises the persistent Studio job lifecycle.',
  runtime: {
    mode: 'stream',
    options: { checkpoint_interval_ms: 60_000 },
  },
  graph: {
    name: 'continuous-job-e2e',
    nodes: [
      {
        id: 'calculate',
        operator: {
          kind: 'expression',
          expression: 'result = value + 1',
        },
      },
    ],
  },
  sources: [
    {
      binding: 'input',
      connector: {
        provider: 'calc-flow-connectors',
        name: 'file',
        version: '2.0.0',
      },
      options: { path: streamSourcePath, format: 'json' },
      watermark: { policy: 'disabled' },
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
      options: { path: streamSinkPath, output: 'results' },
      delivery: 'at_least_once',
    },
  ],
  state: { root: resolve(streamFixtureDirectory, 'state'), retention: 3 },
};

async function deleteTwoSourceProject(request: APIRequestContext): Promise<number> {
  const response = await deleteWithLaunchToken(request, twoSourceProjectUrl);
  expect([204, 404]).toContain(response.status());
  return response.status();
}

async function panelWidth(page: Page, selector: string): Promise<number> {
  return page.locator(selector).evaluate((element) => element.getBoundingClientRect().width);
}

async function dragSeparator(page: Page, label: string, deltaX: number): Promise<void> {
  const separator = page.getByRole('separator', { name: label });
  await separator.scrollIntoViewIfNeeded();
  const box = await separator.boundingBox();
  expect(box).not.toBeNull();
  const centerX = box!.x + box!.width / 2;
  const centerY = box!.y + box!.height / 2;
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX + deltaX, centerY, { steps: 5 });
  await page.mouse.up();
}

interface MeasuredControl {
  readonly label: string;
  readonly locator: Locator;
}

interface ElementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const toolbarControls = (page: Page): MeasuredControl[] => [
  { label: '新建指标', locator: page.getByRole('button', { name: '新建指标', exact: true }) },
  { label: '导入', locator: page.getByLabel('导入项目').locator('..') },
  {
    label: '导出 JSON',
    locator: page.getByRole('button', { name: '导出 JSON', exact: true }),
  },
  {
    label: '导出 YAML',
    locator: page.getByRole('button', { name: '导出 YAML', exact: true }),
  },
  {
    label: '删除指标',
    locator: page.getByRole('button', { name: '删除指标', exact: true }),
  },
  { label: '保存', locator: page.getByRole('button', { name: '保存', exact: true }) },
  {
    label: '校验',
    locator: page.getByRole('button', { name: '校验', exact: true }),
  },
  { label: '仅校验草稿', locator: page.getByRole('button', { name: '仅校验草稿' }) },
  { label: '预览草稿', locator: page.getByRole('button', { name: '预览草稿' }) },
  {
    label: '运行批处理',
    locator: page.getByRole('button', { name: '运行批处理', exact: true }),
  },
];

async function measuredBox(locator: Locator, label: string): Promise<ElementBox> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} should have a layout box`).not.toBeNull();
  return box!;
}

const boxesOverlap = (left: ElementBox, right: ElementBox): boolean => {
  const epsilon = 0.5;
  return (
    left.x < right.x + right.width - epsilon &&
    left.x + left.width > right.x + epsilon &&
    left.y < right.y + right.height - epsilon &&
    left.y + left.height > right.y + epsilon
  );
};

async function expectToolbarInsideViewport(page: Page, projectDialog = false): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const controls = toolbarControls(page).filter(
    ({ label }) =>
      projectDialog === ['新建指标', '导入', '导出 JSON', '导出 YAML', '删除指标'].includes(label),
  );
  const boxes = await Promise.all(
    controls.map(async ({ label, locator }) => ({
      label,
      box: await measuredBox(locator, label),
    })),
  );

  for (const { label, box } of boxes) {
    expect(box.x, `${label} left edge`).toBeGreaterThanOrEqual(0);
    expect(box.y, `${label} top edge`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${label} right edge`).toBeLessThanOrEqual(viewport!.width);
    expect(box.y + box.height, `${label} bottom edge`).toBeLessThanOrEqual(viewport!.height);
    expect(box.height, `${label} control height`).toBeGreaterThanOrEqual(30);
  }

  for (let leftIndex = 0; leftIndex < boxes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < boxes.length; rightIndex += 1) {
      const left = boxes[leftIndex];
      const right = boxes[rightIndex];
      expect(boxesOverlap(left.box, right.box), `${left.label} must not overlap ${right.label}`).toBe(false);
      const sameRow = Math.abs(left.box.y - right.box.y) < 1;
      if (sameRow) {
        expect(left.box.y + left.box.height, `${left.label} and ${right.label} row bottom`).toBeCloseTo(
          right.box.y + right.box.height,
          0,
        );
      }
    }
  }
}

async function expectDialogInsideViewport(page: Page, includeError: boolean): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const dialog = page.getByRole('dialog', { name: '编辑数据源 sample' });
  const measured = [
    { label: 'dialog', locator: dialog },
    { label: 'dialog heading', locator: dialog.getByRole('heading') },
    {
      label: 'dialog editor',
      locator: dialog.getByRole('textbox', { name: /数据源内容/ }),
    },
    { label: 'dialog actions', locator: dialog.locator('.data-source-dialog-actions') },
    { label: '取消', locator: dialog.getByRole('button', { name: '取消' }) },
    { label: '确认', locator: dialog.getByRole('button', { name: '确认' }) },
  ];
  if (includeError) {
    measured.push({
      label: 'validation error',
      locator: dialog.getByText('内嵌 JSON 格式无效'),
    });
  }
  for (const { label, locator } of measured) {
    const box = await measuredBox(locator, label);
    expect(box.x, `${label} left edge`).toBeGreaterThanOrEqual(0);
    expect(box.y, `${label} top edge`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${label} right edge`).toBeLessThanOrEqual(viewport!.width);
    expect(box.y + box.height, `${label} bottom edge`).toBeLessThanOrEqual(viewport!.height);
  }
  const dimensions = await dialog.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  const editorBox = await measuredBox(dialog.getByRole('textbox', { name: /数据源内容/ }), 'dialog editor');
  expect(editorBox.height).toBeGreaterThanOrEqual(180);
}

async function expectFocusContained(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dialog = document.querySelector('.data-source-dialog[open]');
        return Boolean(dialog?.contains(document.activeElement));
      }),
    )
    .toBe(true);
}

test.describe('Data source dialog and toolbar layout', () => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`keeps controls, modal drafts, and focus safe at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(page.getByRole('button', { name: '运行配置' })).toBeVisible();
      // Another spec may create and select a persisted project through the
      // shared E2E backend. Establish this layout test's blank-project state
      // explicitly so file-level workers cannot race its precondition.
      await manage(page);
      await page.getByRole('button', { name: '新建指标', exact: true }).click();
      await manage(page);
      await expect(page.getByLabel('选择指标', { exact: true })).toHaveValue('');
      await expectToolbarInsideViewport(page, true);
      await closeProject(page);
      await expectToolbarInsideViewport(page);

      await configure(page);
      const opener = page.getByRole('button', { name: '编辑数据源 sample' });
      const preview = page.getByLabel('数据 1 预览');
      await opener.scrollIntoViewIfNeeded();
      const committedBefore = await preview.textContent();

      await opener.focus();
      await opener.click();
      const dialog = page.getByRole('dialog', { name: '编辑数据源 sample' });
      const editor = dialog.getByRole('textbox', {
        name: '数据源内容 sample',
      });
      await expect(editor).toBeFocused();
      await expectDialogInsideViewport(page, false);

      for (let cycle = 0; cycle < 10; cycle += 1) {
        await page.keyboard.press('Tab');
        await expectFocusContained(page);
      }
      for (let cycle = 0; cycle < 10; cycle += 1) {
        await page.keyboard.press('Shift+Tab');
        await expectFocusContained(page);
      }

      const discard = async (text: string, close: () => Promise<void>): Promise<void> => {
        await editor.fill(text);
        await close();
        await expect(dialog).toBeHidden();
        await expect(preview).toHaveText(committedBefore ?? '');
        await expect(opener).toBeFocused();
      };

      await discard('escape draft', async () => page.keyboard.press('Escape'));

      await opener.click();
      await discard('cancel draft', async () => {
        await dialog.getByRole('button', { name: '取消' }).click();
      });

      await opener.click();
      await discard('close draft', async () => {
        await dialog.getByRole('button', { name: '关闭数据源编辑器' }).click();
      });

      await opener.click();
      await editor.fill('backdrop draft');
      await page.mouse.click(2, 2);
      await expect(dialog).toBeHidden();
      await expect(preview).toHaveText(committedBefore ?? '');
      await expect(opener).toBeFocused();

      const validText = '[{"a":9,"b":1}]';
      await opener.click();
      await editor.fill(validText);
      await dialog.getByRole('button', { name: '确认' }).click();
      await expect(dialog).toBeHidden();
      await expect(preview).toContainText(validText);
      await expect(opener).toBeFocused();

      await opener.click();
      await editor.fill('[{');
      await dialog.getByRole('button', { name: '确认' }).click();
      await expect(dialog).toBeVisible();
      await expect(editor).toHaveValue('[{');
      await expect(editor).toHaveAttribute('aria-invalid', 'true');
      await expect(editor).toHaveAccessibleDescription('内嵌 JSON 格式无效');
      await expect(preview).toContainText(validText);
      await expectDialogInsideViewport(page, true);
      await dialog.getByRole('button', { name: '取消' }).click();
      await expect(opener).toBeFocused();
    });
  }
});

test('preserves floating point division when previewing and saving inline data', async ({ page, request }) => {
  const id = 'floating_input_e2e';
  const document = {
    format_version: 3, id, name: 'Floating input', runtime: { mode: 'batch', options: {} },
    graph: {
      name: 'division',
      nodes: [{
        id: 'calculate',
        operator: { kind: 'sql', query: 'SELECT value / 2 AS half FROM input', aliases: ['input'] },
      }],
    },
    data_sources: [{ id: 'sample', input: 'input', format: 'inline_json', data: [{ value: 1 }] }],
  };
  const created = await postWithLaunchToken(request, projectsUrl, {
    headers: { 'Content-Type': 'application/json' },
    data: JSON.stringify(document).replace('"value":1', '"value":1.0'),
  });
  expect(created.status()).toBe(201);
  try {
    await page.goto('/');
    await manage(page);
    await page.getByLabel('选择指标', { exact: true }).selectOption(id);
    const half = page.getByRole('region', { name: '批处理输出 output' }).locator('tbody td');
    await page.getByRole('button', { name: '预览草稿' }).click();
    await expect(half).toHaveText(['0.5'], { timeout: 15_000 });

    await configure(page);
    await page.getByRole('button', { name: '编辑数据源 sample' }).click();
    const dialog = page.getByRole('dialog', { name: '编辑数据源 sample' });
    await dialog.getByRole('textbox').fill('[{"value":3.0}]');
    await dialog.getByRole('button', { name: '确认' }).click();
    await finish(page);
    await page.getByRole('button', { name: '运行批处理', exact: true }).click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    await expect(half).toHaveText(['1.5'], { timeout: 15_000 });
    await expect(page.getByTitle('value · float64')).toBeVisible();
    expect(await (await request.get(projectsUrl + '/' + id)).text()).toMatch(/"value":\s*3\.0/);
  } finally {
    await deleteWithLaunchToken(request, projectsUrl + '/' + id);
  }
});

test('validates new and saved drafts without writes or execution', async ({ page, request }) => {
  const original = await (await request.get(projectsUrl)).json();
  await page.goto('/');
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
  const fresh = page.getByRole('button', { name: '新建指标', exact: true });
  const project = page.getByLabel('选择指标', { exact: true });
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() !== 'GET' && req.url().includes('/api/')) writes.push(new URL(req.url()).pathname);
  });
  const validate = async () => {
    writes.length = 0;
    const result = page.waitForResponse((res) => res.url().endsWith('/validate'));
    await page.getByRole('button', { name: '仅校验草稿' }).click();
    const response = await result;
    const { id } = response.request().postDataJSON().project;
    await expect(page.locator('.lab-console').getByText('校验通过', { exact: true })).toBeVisible();
    expect(writes).toEqual([`/api/v3/projects/${id}/validate`]);
    return id;
  };
  await manage(page);
  await fresh.click();
  const id = await validate();
  expect(await (await request.get(projectsUrl)).json()).toEqual(original);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('指标已保存')).toBeVisible();
  try {
    const expression = page.getByLabel('计算表达式');
    await expression.fill('total = a * b');
    expect(await validate()).toBe(id);
    await manage(page);
    await fresh.click();
    await manage(page);
    await project.selectOption(id);
    await expect(expression).toHaveValue('total = a + b');
  } finally {
    await deleteWithLaunchToken(request, `${projectsUrl}/${id}`);
  }
});

test('previews a new draft and a changed formula without writing either to the project store', async ({
  page,
  request,
}) => {
  const original = await (await request.get(projectsUrl)).json();
  await page.goto('/');
  const project = page.getByLabel('选择指标', { exact: true });
  const preview = page.getByRole('button', { name: '预览草稿' });
  const fresh = page.getByRole('button', { name: '新建指标', exact: true });
  const expression = page.getByLabel('计算表达式');
  const totals = page.getByRole('region', { name: '批处理输出 output' }).locator('tbody tr td:last-child');
  await expect(page.getByRole('tab', { name: '计算图 · SQL' })).toBeEnabled();
  await manage(page);
  await fresh.click();
  await preview.click();
  await expect(totals).toHaveText(['3', '7'], { timeout: 15_000 });
  await manage(page);
  await expect(project).toHaveValue('');
  await closeProject(page);
  expect(await (await request.get(projectsUrl)).json()).toEqual(original);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await manage(page);
  await expect(project).toHaveValue(/^project_/);
  const id = await project.inputValue();
  await closeProject(page);
  try {
    await expression.fill('total = a * b');
    await preview.click();
    await expect(totals).toHaveText(['2', '12'], { timeout: 15_000 });
    await manage(page);
    await fresh.click();
    await manage(page);
    await project.selectOption(id);
    await expect(expression).toHaveValue('total = a + b');
    await page.getByRole('button', { name: '运行批处理', exact: true }).click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    await expect(totals).toHaveText(['3', '7'], { timeout: 15_000 });
  } finally {
    await deleteWithLaunchToken(request, `${projectsUrl}/${id}`);
  }
});

test('orders node timings and locates nodes only on the matching canvas', async ({ page, request }) => {
  const data = {
    ...twoSourceProject,
    id: 'timings_e2e',
    runtime: {
      ...twoSourceProject.runtime,
      options: { ...twoSourceProject.runtime.options, output_rows: 1 },
    },
  };
  const created = await postWithLaunchToken(request, projectsUrl, { data });
  expect(created.status()).toBe(201);
  try {
    await page.goto('/');
    await manage(page);
    await page.getByLabel('选择指标', { exact: true }).selectOption(data.id);
    const submitted = page.waitForResponse((response) => response.url().endsWith('/previews'));
    await page.getByRole('button', { name: '预览草稿' }).click();
    const { id } = await (await submitted).json();
    const panel = page.getByRole('region', { name: '节点耗时' });
    await expect(panel).toBeVisible({ timeout: 15_000 });
    const result = await (await request.get(`http://127.0.0.1:8765/api/v3/previews/${id}`)).json();
    const timings: Record<string, { duration_ns: number }> = result.result.node_timings;
    const ranked = Object.keys(timings).sort((a, b) => timings[b].duration_ns - timings[a].duration_ns);
    expect(ranked).toHaveLength(3);
    await expect(panel.locator('article > .node-timing > strong')).toHaveText(ranked);
    await expect(page.locator('.output-card tbody tr')).toHaveCount(1);
    const join = panel.getByRole('article', { name: 'join_result' });
    await expect(join.getByText('left · 2')).toBeVisible();
    const locate = join.getByRole('button', { name: '定位 join_result' });
    await locate.click();
    await expect(page.getByLabel('节点名称', { exact: true })).toHaveValue('join_result');
    await expect(page.locator('.react-flow__node.selected')).toContainText('join_result');
    await page.getByRole('textbox', { name: 'DataFusion SQL', exact: true }).fill('SELECT * FROM left');
    await expect(page.getByText('来自先前草稿')).toBeVisible();
    await expect(locate).toBeDisabled();
  } finally {
    await deleteWithLaunchToken(request, `${projectsUrl}/${data.id}`);
  }
});

test('runs the default batch example and shows its calculated rows', async ({ page }) => {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '新建指标', exact: true }).click();
  const run = page.getByRole('button', { name: '运行批处理', exact: true });
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.locator('.open-output:enabled').first()).toBeVisible();
  await monitor(page);
  const output = page.getByRole('region', { name: '批处理输出 output' });
  await expect(output).toBeVisible({ timeout: 15_000 });
  await expect(output.locator('tbody tr').nth(0).locator('td').last()).toHaveText('3');
  await expect(output.locator('tbody tr').nth(1).locator('td').last()).toHaveText('7');
  await expect(run).toBeEnabled();
  await manage(page);
  const projectId = await page.getByLabel('选择指标', { exact: true }).inputValue();
  await deleteWithLaunchToken(page.request, `${projectsUrl}/${projectId}`);
});

test('rejects unsafe inline integers and exports an exact large batch result', async ({ page }) => {
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '新建指标', exact: true }).click();
  await configure(page);
  await page.getByRole('button', { name: '编辑数据源 sample' }).click();
  const editor = page.getByRole('textbox', { name: '数据源内容 sample' });
  const confirm = page.getByRole('button', { name: '确认', exact: true });
  await editor.fill('[{"a":9007199254740993,"b":0}]');
  await confirm.click();
  await expect(editor).toHaveAccessibleDescription(/安全整数/);
  await expect(editor).toHaveValue('[{"a":9007199254740993,"b":0}]');
  await editor.fill(
    '[{"a":9007199254740991,"b":2,"-123":1,"label":"-9007199254740995"},' +
    '{"a":-9007199254740991,"b":-2,"-123":2,"label":"=1+1"}]',
  );
  await confirm.click();
  await finish(page);
  await page.getByRole('button', { name: '预览草稿' }).click();
  const output = page.getByRole('region', { name: '批处理输出 output' });
  await expect(output.getByRole('cell', { name: '9007199254740993', exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '输出' }).click();
  await expect(page.getByRole('cell', { name: '9007199254740993', exact: true })).toBeVisible();
  const downloadCsv = async () => {
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出 CSV' }).click();
    return readFile(await (await download).path(), 'utf8');
  };
  const csv = await downloadCsv();
  expect(csv).toContain('"9007199254740993"');
  expect(csv).toContain('"-9007199254740993"');
  expect(csv).toContain(`"'-123"`);
  expect(csv).toContain(`"'-9007199254740995"`);
  expect(csv).toContain(`"'=1+1"`);
  await page.getByRole('button', { name: '时序图', exact: true }).click();
  expect(await downloadCsv()).toBe(csv);
});

test('switches the default batch example to a working file stream', async ({ page }) => {
  const directory = resolve('test-results', 'default-stream-switch');
  const inputPath = resolve(directory, 'input.json');
  const outputPath = resolve(directory, 'output');
  await mkdir(directory, { recursive: true });
  await writeFile(inputPath, '{"a":1,"b":2}\n{"a":3,"b":4}\n');
  await page.goto('/');
  await manage(page);
  await page.getByRole('button', { name: '新建指标', exact: true }).click();
  await page.getByRole('button', { name: '流处理', exact: true }).click();
  await configure(page);
  await expect(page.getByLabel('计算图名称', { exact: true })).toHaveValue('main-pipeline');
  await page
    .getByRole('textbox', { name: '配置参数', exact: true })
    .nth(0)
    .fill(JSON.stringify({ path: inputPath, format: 'json' }));
  await page
    .getByRole('textbox', { name: '配置参数', exact: true })
    .nth(1)
    .fill(JSON.stringify({ path: outputPath, output: 'results' }));
  await finish(page);
  await page.getByRole('button', { name: '启动任务' }).click();
  await expect(page.locator('.open-output:enabled').first()).toBeVisible();
  await monitor(page);
  await expect(page.locator('.status-pill.completed')).toBeVisible({ timeout: 15_000 });

  await expect
    .poll(
      async () =>
        (await readdir(outputPath, { recursive: true })).filter((path) => path.endsWith('.parquet')).length,
    )
    .toBeGreaterThan(0);
  await manage(page);
  const projectId = await page.getByLabel('选择指标', { exact: true }).inputValue();
  await deleteWithLaunchToken(page.request, `${projectsUrl}/${projectId}`);
});

test('persists and validates a DataFusion UDF graph without browser code', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: '运行配置' })).toBeVisible();
  await manage(page);
  await page.getByRole('button', { name: '新建指标', exact: true }).click();
  await page.getByText('自定义函数', { exact: true }).click();
  await expect(page.getByText('double_value', { exact: true })).toBeVisible();

  await page.getByLabel('计算表达式').fill('doubled = double_value(a)');
  await page.locator('.udf-option input[type="checkbox"]').check({ force: true });
  await page.getByRole('button', { name: '校验', exact: true }).click({ force: true });
  await expect(page.getByText('计算图编译通过')).toBeVisible();
  await monitor(page);
  await expect(page.getByRole('heading', { name: '基准测试对比' })).toBeVisible();

  const projects = await page.request.get('http://127.0.0.1:8765/api/v3/projects');
  expect(projects.ok()).toBeTruthy();
  const summaries: { id: string }[] = await projects.json();
  await manage(page);
  const selectedId = await page.getByLabel('选择指标', { exact: true }).inputValue();
  const summary = summaries.find(({ id }) => id === selectedId);
  expect(summary).toBeDefined();
  if (summary === undefined) {
    throw new Error('created project summary is missing');
  }
  const project = await page.request.get(`http://127.0.0.1:8765/api/v3/projects/${summary.id}`);
  expect(project.ok()).toBeTruthy();
  const document = await project.json();
  expect(document.format_version).toBe(3);
  expect(document.graph.nodes[0].operator.udfs).toEqual([
    {
      provider: 'python',
      name: 'double_value',
      version: '1',
      kind: 'data_fusion_scalar',
    },
  ]);
  expect(JSON.stringify(document)).not.toContain('def double_value');

  const validation = await postWithLaunchToken(
    page.request,
    `http://127.0.0.1:8765/api/v3/projects/${summary.id}/validate`,
  );
  expect(validation.ok()).toBeTruthy();
  expect(await validation.json()).toMatchObject({ valid: true, issues: [] });

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 JSON' }).click({ force: true });
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(`${summary.id}.json`);
  const downloadStream = await download.createReadStream();
  const downloadChunks: Buffer[] = [];
  for await (const chunk of downloadStream) {
    downloadChunks.push(Buffer.from(chunk));
  }

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByLabel('导入项目').setInputFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/json',
    buffer: Buffer.concat(downloadChunks),
  });
  await expect(page.getByText('指标已导入')).toBeVisible();

  page.once('dialog', (dialog) => dialog.accept());
  await manage(page);
  await page.getByRole('button', { name: '删除指标', exact: true }).click({ force: true });
  await expect(page.getByText('指标已删除')).toBeVisible();
  const remaining = await page.request.get('http://127.0.0.1:8765/api/v3/projects');
  const remainingSummaries: { id: string }[] = await remaining.json();
  expect(remainingSummaries.map(({ id }) => id)).not.toContain(summary.id);
});

test('starts and observes a persistent continuous file job', async ({ page, request }) => {
  await rm(streamFixtureDirectory, { recursive: true, force: true });
  await mkdir(streamSinkPath, { recursive: true });
  await writeFile(streamSourcePath, '{"value":1}\n{"value":2}\n', 'utf8');
  await deleteWithLaunchToken(request, streamProjectUrl);

  try {
    const created = await postWithLaunchToken(request, projectsUrl, { data: streamProject });
    expect(created.status()).toBe(201);

    await page.goto('/');
    await manage(page);
    const project = page.getByLabel('选择指标', { exact: true });
    await expect(project.locator('option[value="stream_job_e2e"]')).toHaveCount(1);
    await project.selectOption('stream_job_e2e');

    await manage(page);
    await expect(project).toHaveValue('stream_job_e2e');
    await closeProject(page);

    await page.getByRole('button', { name: '校验', exact: true }).click();
    await expect(page.getByText('计算图编译通过')).toBeVisible();

    const start = page.getByRole('button', { name: '启动任务' });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.locator('.open-output:enabled').first()).toBeVisible();
    await monitor(page);
    const metrics = page.getByRole('region', { name: '流处理任务指标' });
    await expect(metrics).toBeVisible({ timeout: 20_000 });
    await expect(metrics.getByText('已完成', { exact: true })).toBeVisible();

    await expect
      .poll(async () => {
        const entries = await readdir(streamSinkPath, { recursive: true });
        return entries.some((entry) => entry.endsWith('.parquet'));
      })
      .toBe(true);
  } finally {
    await deleteWithLaunchToken(request, streamProjectUrl);
    await rm(streamFixtureDirectory, { recursive: true, force: true });
  }
});

test('renames an aligned snapshot input and round-trips both source bindings', async ({ page, request }) => {
  const id = 'aligned_alias_e2e';
  const url = `${projectsUrl}/${id}`;
  const schema = [{ name: 'value', data_type: 'int64', nullable: true }];
  const port = (name: string) => ({ name, kind: 'table', required: true, schema });
  const aliases = ['lhs', 'rhs'];
  const query = (right: string) => `SELECT lhs.value + ${right}.value AS value FROM lhs CROSS JOIN ${right}`;
  const project = {
    ...streamProject,
    id,
    graph: {
      name: 'aligned-alias',
      nodes: [{
        id: 'aligned',
        operator: { kind: 'aligned_snapshot_sql', query: query('rhs'), aliases },
        input_ports: aliases.map(port),
        output_ports: [port('output')],
      }],
    },
    sources: aliases.map((binding) => ({
      ...streamProject.sources[0], binding, schema, options: { path: binding + '.json', format: 'json' },
    })),
  };
  const created = await postWithLaunchToken(request, projectsUrl, { data: project });
  expect(created.status(), await created.text()).toBe(201);
  try {
    await page.goto('/');
    await manage(page);
    await page.getByLabel('选择指标', { exact: true }).selectOption(id);
    await expect(page.getByLabel('节点名称', { exact: true })).toHaveValue('aligned');
    await expect(page.getByRole('group', { name: 'Edge from input:rhs to aligned' })).toBeVisible();
    await page.locator('.props summary').filter({ hasText: '输入别名' }).click();
    const alias = page.getByRole('textbox', { name: '输入别名 2', exact: true });
    await alias.fill('prices');
    await alias.press('Enter');
    await expect(page.getByRole('group', { name: 'Edge from input:prices to aligned' })).toBeVisible();
    await page.getByRole('textbox', { name: 'DataFusion SQL', exact: true }).fill(query('prices'));
    const save = page.waitForResponse(
      (res) => res.url().endsWith(`/projects/${id}`) && res.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: '校验', exact: true }).click();
    const saved = await save;
    expect(saved.status(), await saved.text()).toBe(200);
    await expect(page.getByText('计算图编译通过')).toBeVisible();
    const document = await saved.json();
    expect(document.sources).toMatchObject([
      { binding: 'lhs', options: { path: 'lhs.json' } },
      { binding: 'prices', options: { path: 'rhs.json' } },
    ]);
    for (const format of ['json', 'yaml']) {
      const exported = await request.get(`${url}/export?format=${format}`);
      expect(exported.ok()).toBeTruthy();
      const imported = await postWithLaunchToken(request, `${projectsUrl}/import?format=${format}&replace=true`, {
        data: await exported.body(),
      });
      expect(imported.status(), await imported.text()).toBe(201);
      expect(await imported.json()).toEqual(document);
    }
  } finally {
    await deleteWithLaunchToken(request, url);
  }
});

test.describe('persisted two-source SQL join', () => {
  test.beforeEach(async ({ request }) => {
    await deleteTwoSourceProject(request);
  });

  test.afterEach(async ({ request }) => {
    await deleteTwoSourceProject(request);
  });

  test('edits and validates through two saved sources', async ({ page, request }) => {
    const created = await postWithLaunchToken(request, projectsUrl, { data: twoSourceProject });
    expect(created.status()).toBe(201);

    await page.goto('/');

    await manage(page);
    const project = page.getByLabel('选择指标', { exact: true });
    await expect(project).toBeVisible();
    await expect(project).toBeEnabled();
    await project.selectOption('two_source_e2e');
    await manage(page);
    await expect(project).toHaveValue('two_source_e2e');
    await expect(page.getByLabel('指标名称')).toHaveValue('Two source E2E');
    await closeProject(page);

    await configure(page);
    const sources = page.getByRole('region', { name: '项目输入' });
    await expect(sources.getByRole('article')).toHaveCount(2);
    await expect(page.getByLabel('输入端口 1')).toHaveValue('left_source');
    await expect(page.getByLabel('输入端口 2')).toHaveValue('right_source');

    await finish(page);
    const toolboxBefore = await panelWidth(page, '.labgrid > .side');
    await dragSeparator(page, '调整输入区宽度', 40);
    const toolboxWidth = await panelWidth(page, '.labgrid > .side');
    expect(toolboxWidth).toBeGreaterThan(toolboxBefore + 30);

    const inspectorBefore = await panelWidth(page, '.inspector');
    await dragSeparator(page, '调整节点面板宽度', -32);
    const inspectorWidth = await panelWidth(page, '.inspector');
    expect(inspectorWidth).toBeGreaterThan(inspectorBefore + 22);

    const addSql = page.getByRole('button', { name: /DataFusion SQL/i });
    await addSql.scrollIntoViewIfNeeded();
    await addSql.click();
    const firstAlias = page.getByRole('textbox', { name: '输入别名 1', exact: true });
    await page.locator('.props summary').filter({ hasText: '输入别名' }).click();
    await expect(firstAlias).toHaveValue('input');
    await page.getByRole('button', { name: '添加输入别名' }).click();
    const secondAlias = page.getByRole('textbox', { name: '输入别名 2', exact: true });
    await expect(secondAlias).toHaveValue('input_2');
    await secondAlias.fill('right');
    await secondAlias.press('Enter');
    await expect(secondAlias).toHaveValue('right');
    await page.getByRole('button', { name: '删除节点' }).click();

    await page.locator('.react-flow__node').filter({ hasText: 'join_result' }).click();
    const aliases = page.locator('.props summary').filter({ hasText: '输入别名' });
    if (!(await aliases.evaluate((e) => e.parentElement?.hasAttribute('open')))) await aliases.click();
    await expect(page.getByRole('textbox', { name: '输入别名 1', exact: true })).toHaveValue('left');
    await expect(page.getByRole('textbox', { name: '输入别名 2', exact: true })).toHaveValue('right');

    await configure(page);
    const addSource = sources.getByRole('button', { name: '添加数据源' });
    await expect(addSource).toBeVisible();
    await expect(addSource).toBeEnabled();
    await addSource.scrollIntoViewIfNeeded();
    await addSource.click();
    await expect(sources.getByRole('article')).toHaveCount(3);
    const removeSource = sources.getByRole('button', { name: '移除数据源 3' });
    await expect(removeSource).toBeVisible();
    await expect(removeSource).toBeEnabled();
    await removeSource.scrollIntoViewIfNeeded();
    await removeSource.click();
    await expect(sources.getByRole('article')).toHaveCount(2);

    await page.getByRole('button', { name: '编辑数据源 left' }).click();
    await page
      .getByRole('textbox', { name: '数据源内容 left' })
      .fill('[{"id":1,"value":4},{"id":2,"value":5}]');
    await page.getByRole('button', { name: '确认' }).click();
    await expect(page.getByLabel('数据 1 预览')).toContainText('[{"id":1,"value":4},{"id":2,"value":5}]');
    await finish(page);
    const save = page.getByRole('button', { name: '保存', exact: true });
    await expect(save).toBeVisible();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByRole('status')).toHaveText('指标已保存');

    const validate = page.getByRole('button', { name: '校验', exact: true });
    await expect(validate).toBeVisible();
    await expect(validate).toBeEnabled();
    await validate.click();
    await expect(page.getByText('计算图编译通过')).toBeVisible();

    const saved = await request.get(twoSourceProjectUrl);
    expect(saved.ok()).toBeTruthy();
    const document = await saved.json();
    expect(document.data_sources.map((source: { input: string }) => source.input)).toEqual([
      'left_source',
      'right_source',
    ]);

    await page.reload();
    await manage(page);
    await page.getByLabel('选择指标', { exact: true }).selectOption('two_source_e2e');
    await manage(page);
    await expect(page.getByLabel('选择指标', { exact: true })).toHaveValue('two_source_e2e');
    await closeProject(page);
    await expect.poll(() => panelWidth(page, '.labgrid > .side')).toBeCloseTo(toolboxWidth, 0);
    await expect.poll(() => panelWidth(page, '.inspector')).toBeCloseTo(inspectorWidth, 0);
    const storedLayout = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('calc-flow-studio:panel-layout:v1') ?? '{}'),
    );
    expect(storedLayout).toMatchObject({
      version: 1,
      toolbox: toolboxWidth,
      inspector: inspectorWidth,
    });

    await page.getByRole('button', { name: '校验', exact: true }).click();
    await expect(page.getByText('计算图编译通过')).toBeVisible();

    expect(await deleteTwoSourceProject(request)).toBe(204);
  });
});
