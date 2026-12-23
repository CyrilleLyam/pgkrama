import type { Environment } from '../api/types';

const LABEL: Record<Exclude<Environment, 'local'>, string> = { production: 'Production', staging: 'Staging' };

export function EnvBadge({ environment }: { environment: Environment }) {
  if (environment === 'local') return null;
  return <span className={`env ${environment}`}>{LABEL[environment]}</span>;
}
