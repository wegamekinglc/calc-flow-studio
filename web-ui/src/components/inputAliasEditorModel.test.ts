import { describe, expect, it } from 'vitest';

import { withProjectGraph } from '../portNamesModel';
import { at, blankProject, type EditableProject, type SqlOperator } from '../types';
import {
  editSqlInputAliases,
  nextInputAlias,
  validateInputAlias,
} from './inputAliasEditorModel';

const sqlProject = (kind: SqlOperator['kind'] = 'sql') => {
  const project = blankProject();
  return {
    ...project,
    graph: {
      ...project.graph,
      nodes: [
        {
          id: 'join',
          operator: {
            kind,
            query: 'SELECT * FROM left JOIN right USING (id)',
            aliases: ['left', 'right'],
            udfs: [],
          },
          input_ports: [
            { name: 'left', kind: 'table' as const, required: true, schema: [] },
            {
              name: 'right',
              kind: 'table' as const,
              required: true,
              schema: [{ name: 'id', data_type: 'int64', nullable: false }],
            },
          ],
          output_ports: [],
          position: { x: 0, y: 0 },
        },
      ],
      edges: [
        {
          source_node: 'a',
          source_port: 'output',
          target_node: 'join',
          target_port: 'left',
        },
        {
          source_node: 'b',
          source_port: 'output',
          target_node: 'join',
          target_port: 'right',
        },
      ],
    },
  };
};

describe('SQL input aliases', () => {
  it('generates the first available deterministic alias', () => {
    expect(nextInputAlias([])).toBe('input');
    expect(nextInputAlias(['input', 'input_2'])).toBe('input_3');
  });

  it('validates committed alias text without changing the saved value', () => {
    expect(validateInputAlias('', 'left', ['left', 'right']))
      .toBe('输入别名不能为空');
    expect(validateInputAlias(' right ', 'left', ['left', 'right']))
      .toBe('输入别名不能重复');
    expect(validateInputAlias(' lhs ', 'left', ['left', 'right'])).toBeNull();
  });

  it.each(['sql', 'snapshot_sql', 'aligned_snapshot_sql'] as const)('renames %s aliases, schema ports, and incoming edges', (kind) => {
    const project = sqlProject(kind);
    const updated = editSqlInputAliases(project, 'join', {
      type: 'rename',
      alias: 'right',
      nextAlias: 'rhs',
    });

    expect(at(updated.graph.nodes).operator).toMatchObject({
      kind,
      aliases: ['left', 'rhs'],
    });
    expect(at(at(updated.graph.nodes).input_ports, 1)).toEqual({
      name: 'rhs',
      kind: 'table',
      required: true,
      schema: [{ name: 'id', data_type: 'int64', nullable: false }],
    });
    expect(updated.graph.edges.map((edge) => edge.target_port))
      .toEqual(['left', 'rhs']);
    expect(at(at(project.graph.nodes).input_ports, 1).name).toBe('right');
    expect(at(project.graph.edges, 1).target_port).toBe('right');
  });

  it('removes only the selected alias, port, and incoming edge', () => {
    const project = sqlProject();
    const updated = editSqlInputAliases(project, 'join', {
      type: 'remove',
      alias: 'right',
    });

    expect(at(updated.graph.nodes).operator).toMatchObject({ aliases: ['left'] });
    expect(at(updated.graph.nodes).input_ports.map((port) => port.name))
      .toEqual(['left']);
    expect(updated.graph.edges.map((edge) => edge.target_port)).toEqual(['left']);
  });

  it('renames only the matching external batch input and preserves edited bindings', () => {
    const base = sqlProject();
    const source = at(base.data_sources);
    const project = {
      ...base,
      graph: { ...base.graph, edges: [] },
      data_sources: [{ ...source, input: 'right' }, { ...source, id: 'other', input: 'custom' }],
    };
    const updated = editSqlInputAliases(project, 'join', {
      type: 'rename', alias: 'right', nextAlias: ' prices ',
    });
    expect(updated.data_sources).toEqual([{ ...source, input: 'prices' }, at(project.data_sources, 1)]);
    expect(at(project.data_sources).input).toBe('right');
  });

  it('keeps bindings attached to their own nodes when external aliases become ambiguous', () => {
    const base = sqlProject();
    const other = at(blankProject().graph.nodes);
    const source = at(base.data_sources);
    const project = {
      ...base,
      graph: { ...base.graph, edges: [], nodes: [...base.graph.nodes, other] },
      data_sources: [{ ...source, input: 'right' }, { ...source, id: 'other' }],
    };
    const renamed = editSqlInputAliases(project, 'join', {
      type: 'rename', alias: 'right', nextAlias: 'input',
    });
    expect(renamed.data_sources.map((s) => s.input)).toEqual(['join.input', 'calculate.input']);
    const restored = editSqlInputAliases(renamed, 'join', {
      type: 'rename', alias: 'input', nextAlias: 'right',
    });
    expect(restored.data_sources).toEqual(project.data_sources);
  });

  it('keeps the original source when adding an alias on another node then renaming its own', () => {
    const base = sqlProject();
    const node = at(base.graph.nodes);
    const project = {
      ...base,
      graph: {
        ...base.graph,
        nodes: ['input', 'prices'].map((alias) => ({
          ...node, id: alias + '_node', input_ports: [],
          operator: { ...node.operator, aliases: [alias] },
        })),
        edges: [],
      },
    };
    const added = editSqlInputAliases(project, 'prices_node', { type: 'add' });
    expect(at(added.data_sources).input).toBe('input_node.input');
    const renamed = editSqlInputAliases(added, 'input_node', {
      type: 'rename', alias: 'input', nextAlias: 'orders',
    });
    expect(renamed.data_sources).toEqual([{ ...at(project.data_sources), input: 'orders' }]);
    expect(at(project.data_sources).input).toBe('input');
  });

  it('also tracks input ownership when a new SQL node introduces the duplicate', () => {
    const base = sqlProject();
    const node = at(base.graph.nodes);
    const original = { ...node, input_ports: [], operator: { ...node.operator, aliases: ['input'] } };
    const project = { ...base, graph: { ...base.graph, nodes: [original], edges: [] } };
    const added = withProjectGraph(project, {
      ...project.graph, nodes: [original, { ...original, id: 'new' }],
    });
    const renamed = editSqlInputAliases(added, original.id, {
      type: 'rename', alias: 'input', nextAlias: 'orders',
    });
    expect(at(renamed.data_sources).input).toBe('orders');
    expect(withProjectGraph(added, project.graph).data_sources).toEqual(project.data_sources);
  });

  it.each(['batch', 'stream'])('preserves %s sources when renaming before or after disconnect', (mode) => {
    const base = sqlProject(mode === 'batch' ? 'sql' : 'snapshot_sql');
    const aliases = ['left', 'right'];
    const graph = { ...base.graph, edges: [] };
    const project: EditableProject = mode === 'batch' ? {
      ...base, graph,
      data_sources: aliases.map((input, i) => ({
        id: input, input, format: 'inline_json', data: [{ value: i === 0 ? 11 : 22 }],
      })),
    } : {
      ...base, graph, data_sources: [],
      runtime: {
        mode: 'stream',
        options: { checkpoint_interval_ms: 1000, max_batch_bytes: 1048576, max_batch_rows: 1024 },
      },
      sources: aliases.map((binding) => ({
        binding, connector: { name: 'file', provider: 'calc-flow-connectors', version: '2.0.0' },
        options: { path: binding + '.json', format: 'json' },
        format: null, watermark: { policy: 'disabled' as const }, secrets: {}, schema: [],
      })),
    };
    const connected = withProjectGraph(project, base.graph);
    const disconnect = (p: EditableProject) => withProjectGraph(p, { ...p.graph, edges: [] });
    const rename = (p: EditableProject, alias: string, nextAlias: string) =>
      editSqlInputAliases(p, 'join', { type: 'rename', alias, nextAlias });
    const swap = (p: EditableProject) =>
      rename(rename(rename(p, 'left', 'tmp'), 'right', 'left'), 'tmp', 'right');

    const after = swap(disconnect(connected));
    expect(after.data_sources.map((s) => s.input)).toEqual(mode === 'batch' ? ['right', 'left'] : []);
    expect(after.sources.map((s) => s.binding)).toEqual(mode === 'stream' ? ['right', 'left'] : []);
    expect(disconnect(swap(connected))).toEqual(after);
    expect(disconnect(rename(connected, 'left', 'orders')))
      .toEqual(rename(disconnect(connected), 'left', 'orders'));
  });

  it('unqualifies surviving stream bindings and keeps removed endpoints distinct', () => {
    const base = sqlProject('aligned_snapshot_sql');
    const node = at(base.graph.nodes);
    const project = {
      ...base,
      runtime: {
        mode: 'stream' as const,
        options: { checkpoint_interval_ms: 1000, max_batch_bytes: 1048576, max_batch_rows: 1024 },
      },
      graph: {
        ...base.graph, edges: [], nodes: [node, { ...node, id: 'other' }],
      },
      data_sources: [],
      sources: ['join.left', 'other.left', 'custom'].map((binding) => ({
        binding,
        connector: { name: 'file', provider: 'calc-flow-connectors', version: '2.0.0' },
        options: { path: binding + '.json', format: 'json' },
        format: null, watermark: { policy: 'disabled' as const }, secrets: {}, schema: [],
      })),
    };
    const removed = editSqlInputAliases(project, 'join', { type: 'remove', alias: 'left' });
    expect(removed.sources.map((s) => s.binding)).toEqual(['join.left', 'left', 'custom']);
    expect(at(removed.sources, 1).options).toEqual(at(project.sources, 1).options);
  });

  it('leaves a custom stream binding alone when renaming an unbound alias', () => {
    const base = sqlProject('aligned_snapshot_sql');
    const project = {
      ...base,
      runtime: {
        mode: 'stream' as const,
        options: { checkpoint_interval_ms: 1000, max_batch_bytes: 1048576, max_batch_rows: 1024 },
      },
      graph: { ...base.graph, edges: [] },
      data_sources: [],
      sources: ['left', 'custom'].map((binding) => ({
        binding,
        connector: { name: 'file', provider: 'calc-flow-connectors', version: '2.0.0' },
        options: { path: binding + '.json', format: 'json' },
        format: null,
        watermark: { policy: 'disabled' as const },
        secrets: {},
        schema: [],
      })),
    };
    const updated = editSqlInputAliases(project, 'join', {
      type: 'rename', alias: 'right', nextAlias: 'prices',
    });
    expect(updated.sources).toEqual(project.sources);
    expect(at(updated.graph.nodes).operator).toMatchObject({ aliases: ['left', 'prices'] });
  });

  it('adds a derived alias without materializing explicit ports', () => {
    const project = sqlProject();
    const derived = {
      ...project,
      graph: {
        ...project.graph,
        nodes: project.graph.nodes.map((node) => ({ ...node, input_ports: [] })),
      },
    };
    const updated = editSqlInputAliases(derived, 'join', { type: 'add' });

    expect(at(updated.graph.nodes).operator).toMatchObject({
      aliases: ['left', 'right', 'input'],
    });
    expect(at(updated.graph.nodes).input_ports).toEqual([]);
  });

  it('rejects an invalid rename without cloning the project', () => {
    const project = sqlProject();

    expect(editSqlInputAliases(project, 'join', {
      type: 'rename',
      alias: 'right',
      nextAlias: 'left',
    })).toBe(project);
  });
});
