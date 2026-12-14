import { isSqlOperator, type EditableProject, type NodeConfig, type PortConfig } from '../types';
import { externalInputs } from '../labs/model';
import { withProjectGraph } from '../portNamesModel';

export type SqlInputAliasEdit =
  | { type: 'add' }
  | { type: 'rename'; alias: string; nextAlias: string }
  | { type: 'remove'; alias: string };

export const nextInputAlias = (aliases: readonly string[]): string => {
  if (!aliases.includes('input')) return 'input';
  let index = 2;
  while (aliases.includes(`input_${index}`)) index += 1;
  return `input_${index}`;
};

export const validateInputAlias = (
  draft: string,
  current: string,
  aliases: readonly string[],
): string | null => {
  const alias = draft.trim();
  if (!alias) return '输入别名不能为空';
  if (alias !== current && aliases.includes(alias)) {
    return '输入别名不能重复';
  }
  return null;
};

const addExplicitPort = (
  ports: readonly PortConfig[],
  alias: string,
): PortConfig[] => ports.length === 0
  ? []
  : [
      ...ports,
      { name: alias, kind: 'table', required: true, schema: [] },
    ];

export const editSqlInputAliases = (
  project: EditableProject,
  nodeId: string,
  edit: SqlInputAliasEdit,
): EditableProject => {
  const current = project.graph.nodes.find((node) => node.id === nodeId);
  if (!current || !isSqlOperator(current.operator)) return project;

  const aliases = current.operator.aliases;
  let nextAliases: string[];
  let nextPorts: PortConfig[];

  if (edit.type === 'add') {
    const alias = nextInputAlias(aliases);
    nextAliases = [...aliases, alias];
    nextPorts = addExplicitPort(current.input_ports, alias);
  } else if (edit.type === 'rename') {
    const alias = edit.nextAlias.trim();
    if (
      !aliases.includes(edit.alias)
      || alias === edit.alias
      || validateInputAlias(alias, edit.alias, aliases) !== null
    ) return project;
    nextAliases = aliases.map((currentAlias) =>
      currentAlias === edit.alias ? alias : currentAlias,
    );
    nextPorts = current.input_ports.map((port) =>
      port.name === edit.alias ? { ...port, name: alias } : port,
    );
  } else {
    if (!aliases.includes(edit.alias)) return project;
    nextAliases = aliases.filter((alias) => alias !== edit.alias);
    nextPorts = current.input_ports.filter((port) => port.name !== edit.alias);
  }

  const node = {
    ...current,
    operator: { ...current.operator, aliases: nextAliases },
    input_ports: nextPorts,
  } satisfies NodeConfig;

  const edges = edit.type === 'remove'
    ? project.graph.edges.filter(
        (edge) => edge.target_node !== nodeId || edge.target_port !== edit.alias,
      )
    : edit.type === 'rename'
      ? project.graph.edges.map((edge) =>
          edge.target_node === nodeId && edge.target_port === edit.alias
            ? { ...edge, target_port: edit.nextAlias.trim() }
            : edge,
        )
      : project.graph.edges;

  const graph = {
    ...project.graph,
    nodes: project.graph.nodes.map((candidate) =>
      candidate.id === nodeId ? node : candidate,
    ),
    edges,
  };
  if (edit.type !== 'rename') return withProjectGraph(project, graph);

  // A rename can also qualify or unqualify the same port on another node.
  // Match by endpoint so custom bindings and internally connected inputs stay intact.
  const inputs = externalInputs(graph);
  const renamed = new Map<string, string>();
  for (const { id, port, binding } of externalInputs(project.graph)) {
    const name = id === nodeId && port === edit.alias ? edit.nextAlias.trim() : port;
    const next = inputs.find((input) => input.id === id && input.port === name);
    if (next && next.binding !== binding) renamed.set(binding, next.binding);
  }
  return {
    ...project,
    graph,
    sources: project.sources.map((source) => {
      const binding = renamed.get(source.binding);
      return binding === undefined ? source : { ...source, binding };
    }),
    data_sources: project.data_sources.map((source) => {
      const input = renamed.get(source.input);
      return input === undefined ? source : { ...source, input };
    }),
  };
};
