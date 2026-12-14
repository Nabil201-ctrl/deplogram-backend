export const INFRASTRUCTURE_EXECUTION_PORT = Symbol('INFRASTRUCTURE_EXECUTION_PORT');

export interface InfrastructureExecutionPort {
  createInstance(dto: {
    planId: string;
    image: string;
    hostname?: string;
    env?: Record<string, string>;
    managedServices?: string[];
  }): Promise<{ id: string; hostname: string; status: string; region: string | null }>;

  deleteInstance(instanceId: string): Promise<void>;

  startInstance(instanceId: string): Promise<void>;

  stopInstance(instanceId: string): Promise<void>;

  restartInstance(instanceId: string): Promise<void>;

  getInstance(instanceId: string): Promise<{
    id: string;
    hostname: string;
    status: string;
    region: string | null;
  }>;

  listInstances(): Promise<Array<{
    id: string;
    hostname: string;
    status: string;
    region: string | null;
  }>>;

  tailInstanceLogs(instanceId: string, after: number): Promise<{
    lines: Array<{ n: number; at: string; level: string; source: string; text: string }>;
    end: number;
  }>;
}
