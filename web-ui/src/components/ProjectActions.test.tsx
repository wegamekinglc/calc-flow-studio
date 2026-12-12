import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ProjectActions } from './ProjectActions';

describe('ProjectActions', () => {
  it('dispatches lifecycle actions and passes the selected import file', () => {
    const onNew = vi.fn();
    const onDelete = vi.fn();
    const onExport = vi.fn();
    const onImport = vi.fn();
    const onLoadExample = vi.fn();
    render(
      <ProjectActions
        persisted
        busy={false}
        examplesReady
        onNew={onNew}
        onLoadExample={onLoadExample}
        onDelete={onDelete}
        onExport={onExport}
        onImport={onImport}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '新建指标' }));
    fireEvent.click(screen.getByRole('button', { name: '加载示例' }));
    expect(screen.getByRole('dialog', { name: '加载示例' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '加载示例' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加载示例' }));
    fireEvent.click(screen.getByRole('button', { name: '策略市值 · 流处理' }));
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON' }));
    fireEvent.click(screen.getByRole('button', { name: '导出 YAML' }));
    fireEvent.click(screen.getByRole('button', { name: '删除指标' }));
    const file = new File(['name: Imported\n'], 'project.yaml', {
      type: 'application/yaml',
    });
    fireEvent.change(screen.getByLabelText('导入项目'), {
      target: { files: [file] },
    });

    expect(onNew).toHaveBeenCalledOnce();
    expect(onLoadExample).toHaveBeenCalledExactlyOnceWith('stream');
    expect(onExport).toHaveBeenNthCalledWith(1, 'json');
    expect(onExport).toHaveBeenNthCalledWith(2, 'yaml');
    expect(onDelete).toHaveBeenCalledOnce();
    expect(onImport).toHaveBeenCalledWith(file);
  });

  it('disables persisted actions for an unsaved draft', () => {
    render(
      <ProjectActions
        persisted={false}
        busy={false}
        examplesReady={false}
        onNew={vi.fn()}
        onLoadExample={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        onImport={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '删除指标' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出 JSON' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出 YAML' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '加载示例' })).toBeDisabled();
  });

  it('replaces the file input after importing without mutating the event target', () => {
    const onImport = vi.fn();
    render(
      <ProjectActions
        persisted
        busy={false}
        examplesReady
        onNew={vi.fn()}
        onLoadExample={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        onImport={onImport}
      />,
    );
    const input = screen.getByLabelText('导入项目');
    const file = new File(['{}'], 'project.json', { type: 'application/json' });

    fireEvent.change(input, { target: { files: [file] } });

    expect(onImport).toHaveBeenCalledWith(file);
    expect(screen.getByLabelText('导入项目')).not.toBe(input);
  });
});
