import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';
import type { CreditReportConnector } from '@/lib/credit-report-connectors/types';

const connectors: CreditReportConnector[] = [fileUploadConnector];

export function getConnector(id: string): CreditReportConnector | null {
  return connectors.find((connector) => connector.id === id) ?? null;
}

export function listConnectors(): Array<{
  id: string;
  label: string;
  capabilities: { upload: boolean; pull: boolean };
}> {
  return connectors.map(({ id, label, capabilities }) => ({ id, label, capabilities: { ...capabilities } }));
}
